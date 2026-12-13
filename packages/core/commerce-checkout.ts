import type { CommercialVideoSlot } from "./commercial-video";
import type { PricingLineItem } from "./pricing-engine";
import { freezeCommercialPhotos } from "./commercial-photo";
import { z } from "zod";
import { transaction, type DB } from "../db";
import { currentTerms, requireCustomerActive } from "./auth";
import { audit, guard, hash, idempotent, isDemo, lock, one, orderCode, organization, paymentAwaitingResolution, Problem, unresolvedQuotePayment, uuid, type Actor } from "./common";
import {
  assertOrgCommerceActive,
  CART_SUPPORTED_LOCALES,
  cartAcknowledgementsSchema,
  loadOwnedCartBundle,
  assertCartBenchmarkCallable,
  matchingQuoteVersionSql,
  repriceCommerceCart,
  updateCommerceCart,
  type CartCommerceLocale,
} from "./commerce-cart";
import { validateCommerceVariants, type VariantAllocations } from "./commerce-variants";
import type { PurchasedMeasurement } from "./measurement-execution";
import type { PurchasedWeighing } from "./weighing-execution";
import type { PurchasedVisualInspection } from "./visual-inspection-execution";
import { assertSiteAcceptingOrders } from "./global-config-inventory";
import { stripeSettingsFromDb } from "./integrations";
import { listCustomerPaymentChannels } from "./payment-providers";
import { resolveMerchantStripeCredentials, resolvePrimaryActiveMerchant } from "./payment-merchants";
import { buildLockedOrderStoragePolicySnapshot } from "./ordinary-storage";
import { checkout, closeSupersededStripeAttempt } from "./payments";
import { requireProductionCommerce } from "./production-commerce";
import { newQuoteValidity } from "./quote-policy";
import { ensureOrderSendItemsInitialized } from "./send-items";

const localeEnum = z.enum(CART_SUPPORTED_LOCALES);

export const cartPayInputSchema = z
  .object({
    channel: z.enum(["stripe", "paypal_manual"]).default("stripe"),
    report_locale_set: z.array(localeEnum).min(1).max(2).optional(),
    primary_report_locale: localeEnum.optional(),
    terms_version_id: z.string().uuid().nullable().optional(),
    terms_version_ids: z.array(z.string().uuid()).max(10).optional(),
    acknowledgements: cartAcknowledgementsSchema,
    confirm_price_change: z.boolean().default(false),
    customer_notes: z.string().trim().max(500).optional(),
  })
  .strict();

export const renewCartOrderQuoteSchema = z
  .object({
    terms_version_id: z.string().uuid().nullable().optional(),
    terms_version_ids: z.array(z.string().uuid()).max(10).optional(),
    acknowledgements: cartAcknowledgementsSchema.optional(),
    confirm_price_change: z.boolean().default(false),
  })
  .strict();

export type ResolvedOfferTemplate = {
  offer_id: string;
  category_id: string;
  category_slug: string;
  template_version_id: string;
  service_type: string;
  business_days: number;
};

export type FrozenMerchantBinding = {
  merchantInstanceId: string | null;
  instanceCode: string | null;
  legalEntityId: string | null;
  legalEntityCode: string | null;
  legalName: string | null;
  publicTradeName: string | null;
  settlementAccountMasked: string | null;
  environment: string | null;
  source: string;
};

type FrozenAllocationPlanRow = {
  allocation_key: string;
  allocation_kind: "service_group" | "order_fixed_fee" | "minimum_topup";
  service_group_id: string | null;
  group_label: string;
  service_type: string;
  allocated_cents: number;
};

function buildAllocationPlan(summary: {
  order_fixed_fee_cents: number;
  minimum_topup_cents: number;
  groups: Array<{
    group_id: string;
    group_label: string;
    service_type: string;
    subtotal_cents: number | null;
  }>;
}): FrozenAllocationPlanRow[] {
  const plan: FrozenAllocationPlanRow[] = [];
  for (const g of summary.groups) {
    plan.push({
      allocation_key: `group:${g.group_id}`,
      allocation_kind: "service_group",
      service_group_id: g.group_id,
      group_label: g.group_label,
      service_type: g.service_type,
      allocated_cents: Math.max(0, Number(g.subtotal_cents ?? 0)),
    });
  }
  if (summary.order_fixed_fee_cents > 0) {
    plan.push({
      allocation_key: "order_fixed_fee",
      allocation_kind: "order_fixed_fee",
      service_group_id: null,
      group_label: "Order Preparation Fee",
      service_type: "fee",
      allocated_cents: Number(summary.order_fixed_fee_cents),
    });
  }
  if (summary.minimum_topup_cents > 0) {
    plan.push({
      allocation_key: "minimum_topup",
      allocation_kind: "minimum_topup",
      service_group_id: null,
      group_label: "Minimum Order Top-Up",
      service_type: "fee",
      allocated_cents: Number(summary.minimum_topup_cents),
    });
  }
  return plan;
}

function canonicalizeJson(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalizeJson);
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const k of Object.keys(value as Record<string, unknown>).sort()) {
      const v = (value as Record<string, unknown>)[k];
      if (v !== undefined) out[k] = canonicalizeJson(v);
    }
    return out;
  }
  return value;
}

function computeCommercialFingerprint(
  serviceGroups: Record<string, any>[],
  termsVersionIds: string[],
  customerNotes: string | null,
  groups: FrozenGroupQuote[],
): string {
  const normalizedGroups = serviceGroups
    .map((g) => ({
      id: String(g.id),
      service_type: String(g.service_type),
      catalog_product_type_id: String(g.catalog_product_type_id),
      group_label: String(g.group_label),
      reference_sample_id: g.reference_sample_id ? String(g.reference_sample_id) : null,
      active_measurement_spec_version_id: g.active_measurement_spec_version_id ? String(g.active_measurement_spec_version_id) : null,
      expected_inbound_qty: Number(g.expected_inbound_qty),
      purchased_base_inspection_qty: Number(g.purchased_base_inspection_qty),
      is_full_batch_inbound: Boolean(g.is_full_batch_inbound),
      optional_sku_ref: g.optional_sku_ref ?? null,
      optional_supplier_alias: g.optional_supplier_alias ?? null,
      optional_po_ref: g.optional_po_ref ?? null,
      sampling_strategy: String(g.sampling_strategy ?? "full"),
      sampling_plan: canonicalizeJson(g.sampling_plan ?? {}),
      structure_answers: canonicalizeJson(g.structure_answers ?? {}),
      optional_variant_matrix: canonicalizeJson(g.optional_variant_matrix ?? []),
      customer_authorized_destructive: Boolean(g.customer_authorized_destructive),
      archive_new_golden_samples: Number(g.archive_new_golden_samples ?? 0),
      locked_benchmark_version: g.locked_benchmark_version === null || g.locked_benchmark_version === undefined ? null : Number(g.locked_benchmark_version),
      quoted_total_cents: g.quoted_total_cents === null || g.quoted_total_cents === undefined ? null : Number(g.quoted_total_cents),
      module_coverages: (Array.isArray(g.module_coverages) ? g.module_coverages : [])
        .map((mc: Record<string, any>) => ({
          module_code: String(mc.module_code),
          coverage_qty: Number(mc.coverage_qty),
          overlap_mode: String(mc.overlap_mode),
          ...(mc.module_code === "M09" ? {
            option_code: mc.pricing_snapshot?.option_code,
            photo_requests: canonicalizeJson(mc.pricing_snapshot?.photo_requests ?? []),
          } : {}),
          ...(mc.pricing_snapshot?.variant_allocations ? {
            variant_allocations: canonicalizeJson(mc.pricing_snapshot.variant_allocations),
            option_code: mc.pricing_snapshot.option_code,
          } : {}),
        }))
        .sort((a, b) => a.module_code.localeCompare(b.module_code)),
    }))
    .sort((a, b) => a.id.localeCompare(b.id));
  return hash(
    JSON.stringify({
      terms_version_ids: [...termsVersionIds].sort(),
      customer_notes: customerNotes,
      groups: normalizedGroups,
      ...(groups.some(group => group.commercial_videos?.length) ? {
        commercial_videos: groups.filter(group => group.commercial_videos?.length)
          .map(group => ({ group_id: group.group_id, scope: group.commercial_videos })),
      } : {}),
      ...(groups.some(group => group.measurement_execution) ? {
        measurement_execution: groups.filter(group => group.measurement_execution)
          .map(group => ({ group_id: group.group_id, scope: group.measurement_execution })),
      } : {}),
      ...(groups.some(group => group.weighing_execution) ? {
        weighing_execution: groups.filter(group => group.weighing_execution)
          .map(group => ({ group_id: group.group_id, scope: group.weighing_execution })),
      } : {}),
      ...(groups.some(group => group.visual_inspections?.length) ? {
        visual_inspections: groups.filter(group => group.visual_inspections?.length)
          .map(group => ({ group_id: group.group_id, scope: group.visual_inspections })),
      } : {}),
    }),
  );
}

export async function resolveOfferTemplateForGroup(
  db: DB,
  productTypeId: string,
  serviceType: string,
): Promise<ResolvedOfferTemplate> {
  const pt = await one<{
    id: string;
    code: string;
    name_en: string;
    name_zh: string;
    category_id: string;
    category_slug: string;
  }>(
    db,
    `SELECT pt.id, pt.code, pt.name_en, pt.name_zh, pt.category_id, c.slug AS category_slug
     FROM catalog_product_types pt
     JOIN categories c ON c.id = pt.category_id
     WHERE pt.id = $1`,
    [productTypeId],
  );
  const subcategory = pt.code || null;
  const businessDays = 3;

  const existing = (
    await db.query<{
      offer_id: string;
      template_version_id: string;
    }>(
      `SELECT ot.offer_id, ot.template_version_id
       FROM offer_templates ot
       JOIN service_offers so ON so.id = ot.offer_id
       JOIN service_types st ON st.id = ot.service_type_id
       JOIN template_versions tv ON tv.id = ot.template_version_id
       WHERE ot.category_id = $1
         AND st.code = $2
         AND tv.state = 'PUBLISHED'
         AND EXISTS (SELECT 1 FROM template_capabilities tc WHERE tc.template_version_id = tv.id)
         AND NOT EXISTS (
           SELECT 1
           FROM template_capabilities tc
           JOIN capabilities cap ON cap.id = tc.capability_id
           WHERE tc.template_version_id = tv.id
             AND (cap.approved_by IS NULL OR cap.revoked_at IS NOT NULL)
         )
       ORDER BY
         (CASE WHEN $3::text IS NOT NULL AND tv.content->>'subcategory' = $3 THEN 0 ELSE 1 END),
         so.enabled DESC,
         tv.version DESC
       LIMIT 1`,
      [pt.category_id, serviceType, subcategory],
    )
  ).rows[0];

  if (existing) {
    return {
      offer_id: existing.offer_id,
      category_id: pt.category_id,
      category_slug: pt.category_slug,
      template_version_id: existing.template_version_id,
      service_type: serviceType,
      business_days: businessDays,
    };
  }

  // Fallback for new/shadow categories whose PUBLISHED capability-valid template lacks an offer_templates bridge row
  const tpl = (
    await db.query<{ id: string; service_type_id: string }>(
      `SELECT tv.id, tv.service_type_id
       FROM template_versions tv
       JOIN service_types st ON st.id = tv.service_type_id
       WHERE tv.category_id = $1
         AND st.code = $2
         AND tv.state = 'PUBLISHED'
         AND EXISTS (SELECT 1 FROM template_capabilities tc WHERE tc.template_version_id = tv.id)
         AND NOT EXISTS (
           SELECT 1
           FROM template_capabilities tc
           JOIN capabilities cap ON cap.id = tc.capability_id
           WHERE tc.template_version_id = tv.id
             AND (cap.approved_by IS NULL OR cap.revoked_at IS NOT NULL)
         )
       ORDER BY
         (CASE WHEN $3::text IS NOT NULL AND tv.content->>'subcategory' = $3 THEN 0 ELSE 1 END),
         tv.version DESC
       LIMIT 1`,
      [pt.category_id, serviceType, subcategory],
    )
  ).rows[0];
  guard(
    tpl,
    "TEMPLATE_NOT_APPROVED",
    `No published capability-approved template exists for category '${pt.category_slug}' (${serviceType}).`,
    422,
  );

  const bridgeSku = `cat-${pt.category_slug}-${serviceType}`;
  const offerRow = await one<{ id: string }>(
    db,
    `INSERT INTO service_offers (sku_code, service_type_id, title, enabled)
     VALUES ($1, $2, $3::jsonb, true)
     ON CONFLICT (sku_code) DO UPDATE SET title = EXCLUDED.title
     RETURNING id`,
    [bridgeSku, tpl.service_type_id, JSON.stringify({ en: `${pt.name_en} (${serviceType})`, zh: `${pt.name_zh} (${serviceType})` })],
  );
  await db.query(
    `INSERT INTO offer_templates (offer_id, category_id, service_type_id, template_version_id)
     VALUES ($1, $2, $3, $4)
     ON CONFLICT DO NOTHING`,
    [offerRow.id, pt.category_id, tpl.service_type_id, tpl.id],
  );

  return {
    offer_id: offerRow.id,
    category_id: pt.category_id,
    category_slug: pt.category_slug,
    template_version_id: tpl.id,
    service_type: serviceType,
    business_days: businessDays,
  };
}

async function lockAndVerifyCartBenchmarks(
  db: DB,
  orgId: string,
  serviceGroups: Record<string, any>[],
  priorLockedVersions?: Map<string, number | null>,
) {
  // Lock canonical benchmarks first, in deterministic order, as in compilation.
  // Then re-read and lock the reference mirrors, including on quote renewal.
  const refs = serviceGroups.filter(g => g.service_type === "reference_match" && g.reference_sample_id)
    .map(g => String(g.reference_sample_id));
  if (refs.length) await db.query(
    `SELECT id FROM golden_sample_benchmarks WHERE org_id=$1 AND reference_sample_id=ANY($2::uuid[])
     ORDER BY id FOR UPDATE`, [orgId, refs],
  );
  for (const grp of serviceGroups) {
    if (grp.service_type !== "reference_match") continue;
    const refId = grp.reference_sample_id ? String(grp.reference_sample_id) : "";
    guard(refId, "REFERENCE_SAMPLE_REQUIRED", "Golden Sample Matching requires a valid active benchmark.", 422);

    const row = (
      await db.query<{
        id: string;
        org_id: string;
        item_id: string;
        revision: number;
        state: string;
        benchmark_state: string | null;
        category_slug: string | null;
        linked_category_slug: string | null;
        snap_category_slug: string | null;
        qa_approved_by: string | null;
        custody_contract_id: string | null;
        custody_receivable_settled: boolean;
        frozen_reason: string | null;
        expires_at: string | Date | null;
        archived_measurement_spec_hash: string | null;
        authorization_snapshot: Record<string, unknown> | null;
        matching_version: number | null;
        parent_order_closed: boolean | null;
      }>(
        `SELECT r.id, r.org_id, r.item_id, r.revision, r.state, r.benchmark_state,
                r.category_slug, r.qa_approved_by, r.custody_contract_id,
                r.custody_receivable_settled, r.frozen_reason, r.expires_at,
                r.archived_measurement_spec_hash, r.authorization_snapshot,
                ${matchingQuoteVersionSql} AS matching_version,
                (SELECT c2.slug
                 FROM order_line_item_links a
                 JOIN order_lines l ON l.id = a.order_line_id
                 JOIN categories c2 ON c2.id = l.category_id
                 WHERE a.item_id = r.item_id
                 ORDER BY a.linked_at DESC LIMIT 1) AS linked_category_slug,
                (SELECT c3.slug
                 FROM categories c3
                 WHERE c3.id::text = r.authorization_snapshot->>'category_id'
                 LIMIT 1) AS snap_category_slug,
                (SELECT o.state = 'closed'
                 FROM order_line_item_links a
                 JOIN order_lines l ON l.id = a.order_line_id
                 JOIN orders o ON o.id = l.order_id
                 WHERE a.item_id = r.item_id
                 ORDER BY a.linked_at DESC LIMIT 1) AS parent_order_closed
         FROM reference_samples r
         WHERE r.id = $1
         FOR UPDATE OF r`,
        [refId],
      )
    ).rows[0];
    guard(row, "REFERENCE_SAMPLE_NOT_FOUND", "Referenced Golden Sample benchmark not found.", 404);
    const checked = assertCartBenchmarkCallable(row, orgId, String(grp.catalog_category_slug));
    const expectedLocked = priorLockedVersions?.has(String(grp.id))
      ? priorLockedVersions.get(String(grp.id))
      : grp.locked_benchmark_version;
    if (expectedLocked !== null && expectedLocked !== undefined) {
      guard(
        checked.lockedVersion === Number(expectedLocked),
        "BENCHMARK_VERSION_CHANGED",
        "Golden Sample benchmark revision changed since cart review; refresh your cart before paying.",
        409,
      );
    }
  }
}

async function loadPriorLockedBenchmarks(db: DB, cartId: string, orgId: string): Promise<Map<string, number | null>> {
  const rows = (
    await db.query<{ id: string; locked_benchmark_version: number | null }>(
      `SELECT id, locked_benchmark_version FROM commerce_service_groups WHERE cart_id = $1 AND org_id = $2`,
      [cartId, orgId],
    )
  ).rows;
  return new Map(
    rows
      .filter((r) => r.locked_benchmark_version !== null && r.locked_benchmark_version !== undefined)
      .map((r) => [String(r.id), Number(r.locked_benchmark_version)]),
  );
}

async function assertIdempotencyConflict(db: DB, scope: string, key: string, payload: unknown): Promise<void> {
  await lock(db, `${scope}:${key}`);
  const digest = hash(JSON.stringify(payload));
  const prev = (
    await db.query<{ request_hash: string }>(
      `SELECT request_hash FROM idempotency_keys WHERE scope = $1 AND key = $2`,
      [scope, key],
    )
  ).rows[0];
  if (prev) {
    guard(prev.request_hash === digest, "IDEMPOTENCY_CONFLICT", "This key was used for a different request.");
  }
}

async function findOpenStripeAttemptIdsForOrder(db: DB, orderId: string, orgId: string): Promise<string[]> {
  if (isDemo()) return [];
  return (
    await db.query<{ id: string }>(
      `SELECT p.id
       FROM payments p
       JOIN charge_items c ON c.id = p.charge_item_id
       JOIN inspection_quotes q ON q.id = c.inspection_quote_id
       WHERE q.order_id = $1 AND c.org_id = $2
         AND p.provider = 'stripe' AND p.state = 'requires_payment'
         AND (p.provider_ref IS NOT NULL OR p.provider_data ? 'checkout_params')`,
      [orderId, orgId],
    )
  ).rows.map((r) => String(r.id));
}

export async function resolveFrozenMerchantBinding(
  db: Pick<DB, "query">,
  channel: "stripe" | "paypal_manual",
): Promise<FrozenMerchantBinding> {
  if (channel === "stripe") {
    const globalCfg = await stripeSettingsFromDb(db);
    const creds = await resolveMerchantStripeCredentials(db, { forNewCheckout: true });
    if (creds.source === "unavailable") {
      return {
        merchantInstanceId: creds.merchantInstanceId,
        instanceCode: creds.instanceCode,
        legalEntityId: creds.legalEntityId,
        legalEntityCode: null,
        legalName: null,
        publicTradeName: null,
        settlementAccountMasked: null,
        environment: creds.environment ?? globalCfg.environment,
        source: creds.source,
      };
    }
    if (creds.merchantInstanceId) {
      const meta = (
        await db.query<{
          instance_code: string;
          legal_entity_id: string;
          entity_code: string;
          legal_name: string;
          public_trade_name: string;
          settlement_account_masked: string;
          environment: string;
        }>(
          `SELECT m.instance_code, m.legal_entity_id, le.entity_code, le.legal_name, le.public_trade_name,
                  m.settlement_account_masked, m.environment
           FROM merchant_instances m
           JOIN legal_entities le ON le.id = m.legal_entity_id
           WHERE m.id = $1`,
          [creds.merchantInstanceId],
        )
      ).rows[0];
      if (meta) {
        return {
          merchantInstanceId: creds.merchantInstanceId,
          instanceCode: meta.instance_code,
          legalEntityId: meta.legal_entity_id,
          legalEntityCode: meta.entity_code,
          legalName: meta.legal_name,
          publicTradeName: meta.public_trade_name,
          settlementAccountMasked: meta.settlement_account_masked,
          environment: meta.environment,
          source: creds.source,
        };
      }
    }
    const primary = await resolvePrimaryActiveMerchant(db, "stripe", creds.environment ?? globalCfg.environment);
    if (primary) {
      const le = (
        await db.query<{ entity_code: string; legal_name: string; public_trade_name: string }>(
          `SELECT entity_code, legal_name, public_trade_name FROM legal_entities WHERE id = $1`,
          [primary.legal_entity_id],
        )
      ).rows[0];
      return {
        merchantInstanceId: primary.id,
        instanceCode: primary.instance_code,
        legalEntityId: primary.legal_entity_id,
        legalEntityCode: le?.entity_code ?? null,
        legalName: le?.legal_name ?? null,
        publicTradeName: le?.public_trade_name ?? null,
        settlementAccountMasked: primary.settlement_account_masked,
        environment: primary.environment,
        source: creds.source,
      };
    }
    return {
      merchantInstanceId: null,
      instanceCode: "legacy_global",
      legalEntityId: null,
      legalEntityCode: null,
      legalName: null,
      publicTradeName: null,
      settlementAccountMasked: null,
      environment: creds.environment,
      source: creds.source,
    };
  }

  const pp = (
    await db.query<{
      id: string;
      instance_code: string;
      legal_entity_id: string;
      entity_code: string;
      legal_name: string;
      public_trade_name: string;
      settlement_account_masked: string;
      environment: string;
    }>(
      `SELECT m.id, m.instance_code, m.legal_entity_id, le.entity_code, le.legal_name, le.public_trade_name,
              m.settlement_account_masked, m.environment
       FROM merchant_instances m
       JOIN legal_entities le ON le.id = m.legal_entity_id
       WHERE m.provider = 'paypal_manual' AND m.status = 'accepting_new'
       ORDER BY m.is_primary_for_new_orders DESC, m.updated_at DESC
       LIMIT 1`,
    )
  ).rows[0];
  return {
    merchantInstanceId: pp?.id ?? null,
    instanceCode: pp?.instance_code ?? "paypal_manual_global",
    legalEntityId: pp?.legal_entity_id ?? null,
    legalEntityCode: pp?.entity_code ?? null,
    legalName: pp?.legal_name ?? null,
    publicTradeName: pp?.public_trade_name ?? null,
    settlementAccountMasked: pp?.settlement_account_masked ?? null,
    environment: pp?.environment ?? "sandbox",
    source: pp ? "merchant_instance" : "legacy_global",
  };
}

export async function validateAndResolveCheckoutTerms(
  db: DB,
  termsVersionId?: string | null,
  termsVersionIds?: string[],
): Promise<{ primaryTermsId: string | null; termsVersionIds: string[]; snapshot: Array<{ id: string; doc_type: string; version: string }> }> {
  const docs = await currentTerms(db, ["terms", "privacy", "restricted_items", "report_notice"]);
  const primary = docs.find((d) => d.kind === "terms") ?? null;
  guard(primary, "TERMS_UNAVAILABLE", "Published Terms of Service are unavailable.", 503);

  if (termsVersionId) {
    guard(
      primary.id === termsVersionId,
      "TERMS_VERSION_STALE",
      "Terms of Service version has changed or expired; review the latest Terms before paying.",
      409,
    );
  }
  const activeIds = docs.map((d) => String(d.id));
  if (termsVersionIds && termsVersionIds.length > 0) {
    const submitted = new Set(termsVersionIds);
    const allPresent = activeIds.every((id) => submitted.has(id));
    guard(
      allPresent,
      "TERMS_VERSION_STALE",
      "Legal terms versions have updated; accept the latest published terms before paying.",
      409,
    );
  }
  return {
    primaryTermsId: String(primary.id),
    termsVersionIds: activeIds,
    snapshot: docs.map((d) => ({
      id: String(d.id),
      doc_type: String(d.kind),
      version: String(d.version),
    })),
  };
}

type FrozenGroupQuote = {
  group_id: string;
  subtotal_cents: number | null;
  priced_structure?: unknown[];
  measurement_execution?: PurchasedMeasurement;
  commercial_videos?: CommercialVideoSlot[];
  weighing_execution?: PurchasedWeighing | null;
  visual_inspections?: PurchasedVisualInspection[];
  line_items?: PricingLineItem[];
  variant_module_coverages?: Array<{ module_code: string; option_code: string; allocations: VariantAllocations }>;
};

function buildOrderLinePayload(
  grp: Record<string, any>,
  tpl: ResolvedOfferTemplate,
  groupIndex: number,
  summaryGroup: Omit<FrozenGroupQuote, "group_id">,
  totalAmountCents: number,
) {
  const qty = Number(grp.purchased_base_inspection_qty);
  const variants = validateCommerceVariants(grp.optional_variant_matrix, qty);
  const expectedLines = variants.map(variant => ({
    id: variant.variant_id,
    declared_variant_id: variant.variant_id,
    product_name: String(grp.group_label),
    quantity: variant.inspection_qty,
    sku_code: variant.sku_code || undefined,
    color_declared: variant.color || undefined,
    size_label: variant.size || undefined,
    supplier_alias: variant.supplier_alias || grp.optional_supplier_alias || undefined,
    purchase_order_ref: variant.purchase_order_ref || grp.optional_po_ref || undefined,
  }));
  const declaredPositions = expectedLines.length
    ? expectedLines.flatMap(({ id, quantity, ...fields }) =>
      Array.from({ length: quantity }, () => ({ ...fields, expected_line_id: id })))
    : Array.from({ length: qty }, () => ({
      sku_code: grp.optional_sku_ref || undefined,
      supplier_alias: grp.optional_supplier_alias || undefined,
      purchase_order_ref: grp.optional_po_ref || undefined,
    }));
  const items = declaredPositions.map((fields, idx) => ({
    ...fields,
    position: idx + 1,
    sample_code: `G${groupIndex + 1}-P${String(idx + 1).padStart(2, "0")}`,
    service_group_id: String(grp.id),
    name: String(grp.group_label),
  }));
  const options = {
    service_group_id: String(grp.id),
    ...(grp.reference_sample_id ? { reference_id: String(grp.reference_sample_id) } : {}),
    ...(grp.active_measurement_spec_version_id
      ? { measurement_spec_version_id: String(grp.active_measurement_spec_version_id) }
      : {}),
  };
  const scopedCoverages = new Map(summaryGroup.variant_module_coverages?.map(coverage => [coverage.module_code, coverage]));
  const photoCoverage = (grp.module_coverages as any[]).find(mc => mc.module_code === "M09");
  const photoPrice = summaryGroup.line_items?.find(item => item.module_code === "M09");
  const commercialPhotos = photoCoverage
    ? freezeCommercialPhotos(photoPrice?.option_code, photoPrice?.billing_unit, Number(photoPrice?.quantity),
      photoCoverage.pricing_snapshot?.photo_requests)
    : [];

  const attributes = {
    service_group_id: String(grp.id),
    group_label: String(grp.group_label),
    expected_inbound_qty: Number(grp.expected_inbound_qty),
    purchased_base_inspection_qty: qty,
    is_full_batch_inbound: Boolean(grp.is_full_batch_inbound),
    sampling_strategy: String(grp.sampling_strategy ?? "full"),
    sampling_plan: grp.sampling_plan ?? {},
    ...(expectedLines.length ? { expected_lines: expectedLines } : {}),
    module_coverages: (grp.module_coverages as any[]).map((mc) => {
      const billingUnit = summaryGroup.visual_inspections?.find(scope => scope.module_code === mc.module_code)?.billing_unit;
      return {
        module_code: mc.module_code,
        coverage_qty: Number(mc.coverage_qty),
        overlap_mode: mc.overlap_mode,
        unit_cents: Number(mc.unit_cents ?? 0),
        subtotal_cents: Number(mc.subtotal_cents ?? 0),
        ...(typeof mc.pricing_snapshot?.option_code === "string" ? { option_code: mc.pricing_snapshot.option_code } : {}),
        ...(billingUnit === "per_test_group" || billingUnit === "per_carton" ? { billing_unit: billingUnit } : {}),
        ...(mc.module_code === "M09" && photoPrice ? { billing_unit: photoPrice.billing_unit } : {}),
        ...(mc.module_code === "M10" && summaryGroup.commercial_videos?.length ? { billing_unit: "per_video_duration_tier" } : {}),
        ...(mc.module_code === "M02" && typeof mc.pricing_snapshot?.extra_points === "number" ?
          { extra_points: mc.pricing_snapshot.extra_points } : {}),
        ...(scopedCoverages.has(mc.module_code) ? {
          option_code: scopedCoverages.get(mc.module_code)!.option_code,
          variant_allocations: scopedCoverages.get(mc.module_code)!.allocations,
        } : {}),
      };
    }),
    ...(grp.optional_sku_ref ? { optional_sku_ref: grp.optional_sku_ref } : {}),
    ...(grp.optional_supplier_alias ? { optional_supplier_alias: grp.optional_supplier_alias } : {}),
    ...(grp.optional_po_ref ? { optional_po_ref: grp.optional_po_ref } : {}),
    ...(summaryGroup.priced_structure?.length ? { priced_structure: summaryGroup.priced_structure } : {}),
    ...(summaryGroup.measurement_execution ? { measurement_execution: summaryGroup.measurement_execution } : {}),
    ...(summaryGroup.weighing_execution !== undefined ? { weighing_execution: summaryGroup.weighing_execution } : {}),
    ...(summaryGroup.visual_inspections?.length ? { visual_inspections: summaryGroup.visual_inspections } : {}),
    ...(commercialPhotos.length ? { commercial_photos: commercialPhotos } : {}),
    ...(summaryGroup.commercial_videos?.length ? { commercial_videos: summaryGroup.commercial_videos } : {}),
  };
  const snapshotLine = {
    category_id: tpl.category_id,
    offer_id: tpl.offer_id,
    template_version_id: tpl.template_version_id,
    quantity: qty,
    business_days: tpl.business_days,
    service_group_id: String(grp.id),
    amount_cents: groupIndex === 0 ? totalAmountCents : Math.max(0, Number(summaryGroup?.subtotal_cents ?? 0)),
  };
  return { items, options, attributes, snapshotLine };
}

async function insertFrozenOrderLines(
  db: DB,
  orderId: string,
  orgId: string,
  serviceGroups: Record<string, any>[],
  summary: { total_cents: number | null; groups: FrozenGroupQuote[] },
) {
  const quoteLines: Array<Record<string, any>> = [];
  for (let i = 0; i < serviceGroups.length; i++) {
    const grp = serviceGroups[i];
    const tpl = await resolveOfferTemplateForGroup(db, String(grp.catalog_product_type_id), String(grp.service_type));
    const sumGrp = summary.groups.find((g) => g.group_id === String(grp.id)) ?? {
      group_id: String(grp.id),
      subtotal_cents: Number(grp.quoted_total_cents ?? 0),
    };
    const payload = buildOrderLinePayload(grp, tpl, i, sumGrp, Number(summary.total_cents ?? 0));
    const insertedLine = await one<{ id: string }>(
      db,
      `INSERT INTO order_lines (
         order_id, org_id, offer_id, category_id, template_version_id,
         quantity, options, attributes, draft_items
       ) VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb, $8::jsonb, $9::jsonb)
       RETURNING id`,
      [
        orderId,
        orgId,
        tpl.offer_id,
        tpl.category_id,
        tpl.template_version_id,
        Number(grp.purchased_base_inspection_qty),
        JSON.stringify(payload.options),
        JSON.stringify(payload.attributes),
        JSON.stringify(payload.items),
      ],
    );
    quoteLines.push({ order_line_id: insertedLine.id, ...payload.snapshotLine });
  }
  return quoteLines;
}

export async function executeCartPayment(
  actor: Actor,
  cartId: string,
  rawInput: unknown,
  request: { scope: string; key: string },
) {
  const input = cartPayInputSchema.parse(rawInput);
  const orgId = organization(actor);
  const idempotencyPayload = {
    cart_id: cartId,
    channel: input.channel,
    report_locale_set: input.report_locale_set ?? null,
    primary_report_locale: input.primary_report_locale ?? null,
    terms_version_id: input.terms_version_id ?? null,
    terms_version_ids: input.terms_version_ids ?? null,
    acknowledgements: input.acknowledgements,
    confirm_price_change: input.confirm_price_change,
    customer_notes: input.customer_notes ?? null,
  };

  let prep!:
    | {
        alreadyPaid: true;
        orderId: string;
        publicNo: string;
        chargeId: string | null;
        merchantInstanceId: string | null;
        legalEntityId: string | null;
        commercialSnapshot: Record<string, any> | null;
      }
    | {
        alreadyPaid: false;
        reused: boolean;
        channel: "stripe" | "paypal_manual";
        orderId: string;
        publicNo: string;
        chargeId: string;
        quoteRevision: number;
        expiresAt: string;
        merchantInstanceId: string | null;
        legalEntityId: string | null;
        commercialSnapshot: Record<string, any>;
      };

  class NeedsStripeExpirySignal extends Error {
    constructor(readonly ids: string[]) {
      super("NEEDS_STRIPE_EXPIRY");
    }
  }

  for (let pass = 0; pass < 2; pass++) {
    let attemptResult: typeof prep;
    try {
      attemptResult = await transaction(async (db) => {
        await lock(db, `org:${orgId}`);
        await requireCustomerActive(db, actor);
        await assertOrgCommerceActive(db, orgId);
        await assertIdempotencyConflict(db, request.scope, request.key, idempotencyPayload);

        const cartRow = (
          await db.query<Record<string, any>>(
            `SELECT * FROM commerce_carts WHERE id = $1 AND org_id = $2 FOR UPDATE`,
            [cartId, orgId],
          )
        ).rows[0];
        guard(cartRow, "CART_NOT_FOUND", "Commerce cart not found.", 404);
        guard(
          !cartRow.source_manual_quote_id,
          "MANUAL_QUOTE_CART_IMMUTABLE",
          "Structured manual quote carts are settled through the converted order and cannot be repriced via cart checkout.",
          409,
        );
        guard(
          cartRow.status !== "expired" && cartRow.status !== "abandoned",
          "CART_EXPIRED",
          "This commerce cart has expired or was released; start or reactivate a draft first.",
          409,
        );
        if (!cartRow.converted_order_id) {
          await assertSiteAcceptingOrders(db);
        }

        if (cartRow.status === "converted" && cartRow.converted_order_id) {
          const existingOrder = await one<{
            id: string;
            public_no: string;
            state: string;
            paid_at: string | null;
            commercial_snapshot: Record<string, any> | null;
            merchant_instance_id: string | null;
            legal_entity_id: string | null;
          }>(
            db,
            `SELECT id, public_no, state, paid_at, commercial_snapshot, merchant_instance_id, legal_entity_id
             FROM orders WHERE id = $1 AND org_id = $2`,
            [cartRow.converted_order_id, orgId],
          );
          guard(
            Boolean(existingOrder.paid_at),
            "ORDER_NOT_PAYABLE",
            "Converted cart order has not recorded payment confirmation.",
            409,
          );
          await idempotent(db, request.scope, request.key, idempotencyPayload, async () => ({
            accepted: true,
          }));
          return {
            alreadyPaid: true as const,
            orderId: existingOrder.id,
            publicNo: existingOrder.public_no,
            chargeId: cartRow.active_charge_item_id ? String(cartRow.active_charge_item_id) : null,
            merchantInstanceId: existingOrder.merchant_instance_id,
            legalEntityId: existingOrder.legal_entity_id,
            commercialSnapshot: existingOrder.commercial_snapshot,
          };
        }

      // Capture locked_benchmark_version across draft AND quoted carts BEFORE repriceCommerceCart overwrites it
      const priorBenchmarks = await loadPriorLockedBenchmarks(db, cartId, orgId);

      const termsInfo = await validateAndResolveCheckoutTerms(db, input.terms_version_id, input.terms_version_ids);
      // Save customer's explicit report delivery language selection (decoupled from UI locale) & acknowledgements
      await updateCommerceCart(db, actor, cartId, {
        ...(input.report_locale_set ? { report_locale_set: input.report_locale_set } : {}),
        ...(input.primary_report_locale ? { primary_report_locale: input.primary_report_locale } : {}),
        ...(input.terms_version_id !== undefined ? { terms_version_id: input.terms_version_id } : {}),
        acknowledgements: input.acknowledgements,
      });
      const { summary, bundle } = await repriceCommerceCart(db, actor, cartId, {
        require_acks: true,
        confirm_price_change: input.confirm_price_change,
        terms_version_id: input.terms_version_id ?? null,
      });

      // Atomically lock & re-verify Golden Sample benchmarks with FOR UPDATE
      await lockAndVerifyCartBenchmarks(db, orgId, bundle.service_groups, priorBenchmarks);

      // Verify customer payment channel readiness & enforce R12 (PayPal disabled by default)
      const binding = await resolveFrozenMerchantBinding(db, input.channel);
      const productionRelease = binding.environment === "live" && !isDemo()
        ? await requireProductionCommerce(db, summary.book_version_id)
        : null;
      const channels = await listCustomerPaymentChannels(db);
      const chosenChannel = channels.find((c) => c.provider_key === input.channel);
      guard(
        chosenChannel && chosenChannel.available,
        "CHANNEL_DISABLED",
        chosenChannel?.unavailable_reason ?? `Payment channel '${input.channel}' is not available.`,
        409,
      );

      if (!isDemo() && input.channel === "stripe") {
        const creds = await resolveMerchantStripeCredentials(db, { forNewCheckout: true });
        guard(
          creds.source !== "unavailable" && creds.available && creds.key && creds.mode && binding.source !== "unavailable",
          "MERCHANT_NOT_CONFIGURED",
          creds.reason ?? "No active Stripe merchant credentials are available for checkout.",
          503,
        );
      }

      const validity = await newQuoteValidity(db, "inspection");
      const totalCents = Math.max(0, Number(summary.total_cents ?? 0));
      const allocationPlan = buildAllocationPlan(summary);
      const allocationSum = allocationPlan.reduce((acc, row) => acc + row.allocated_cents, 0);
      guard(
        allocationSum === totalCents,
        "ALLOCATION_MISMATCH",
        `Internal allocation sum (${allocationSum}) does not equal quote total (${totalCents}).`,
        500,
      );

      const lockedStoragePolicySnapshot = await buildLockedOrderStoragePolicySnapshot(
        db,
        summary.post_inspection_charges.storage,
      );

      const commercialSnapshot = {
        cart_id: cartId,
        frozen_at: new Date().toISOString(),
        quote_expires_at: validity.expires_at.toISOString(),
        quote_validity: validity.snapshot,
        book_id: summary.book_id,
        book_version_id: summary.book_version_id,
        book_version: summary.book_version,
        ...(productionRelease ? {
          production_publication_id: productionRelease.publication_id,
          sla_version_id: productionRelease.sla_version_id,
        } : {}),
        currency: "USD",
        total_cents: totalCents,
        groups_subtotal_cents: summary.groups_subtotal_cents,
        order_fixed_fee_cents: summary.order_fixed_fee_cents,
        minimum_topup_cents: summary.minimum_topup_cents,
        report_locale_set: bundle.cart.report_locale_set,
        primary_report_locale: bundle.cart.primary_report_locale,
        terms_version_id: termsInfo.primaryTermsId,
        terms_version_ids: termsInfo.termsVersionIds,
        terms_snapshot: termsInfo.snapshot,
        acknowledgements: bundle.cart.acknowledgements,
        storage_policy_snapshot: lockedStoragePolicySnapshot,
        merchant_binding: {
          channel: input.channel,
          merchant_instance_id: binding.merchantInstanceId,
          instance_code: binding.instanceCode,
          legal_entity_id: binding.legalEntityId,
          entity_code: binding.legalEntityCode,
          legal_name: binding.legalName,
          public_trade_name: binding.publicTradeName,
          settlement_account_masked: binding.settlementAccountMasked,
          environment: binding.environment,
          source: binding.source,
        },
        allocation_plan: allocationPlan,
        groups: summary.groups,
      };

      const existingConvertedOrderId = cartRow.converted_order_id ? String(cartRow.converted_order_id) : null;
      if (existingConvertedOrderId) {
        const existingOrder = await one<{
          id: string;
          public_no: string;
          state: string;
          paid_at: string | null;
          customer_notes: string | null;
          merchant_instance_id: string | null;
          legal_entity_id: string | null;
          commercial_snapshot: Record<string, any> | null;
        }>(
          db,
          `SELECT id, public_no, state, paid_at, customer_notes, merchant_instance_id, legal_entity_id, commercial_snapshot
           FROM orders WHERE id = $1 AND org_id = $2 FOR UPDATE`,
          [existingConvertedOrderId, orgId],
        );

        const awaitingCount = (
          await db.query(
            `SELECT 1 FROM payments p
             JOIN charge_items c ON c.id = p.charge_item_id
             JOIN inspection_quotes q ON q.id = c.inspection_quote_id
             WHERE q.order_id = $1 AND c.org_id = $2 AND c.voided_at IS NULL
               AND (${paymentAwaitingResolution})`,
            [existingOrder.id, orgId],
          )
        ).rowCount;
        guard(
          !awaitingCount,
          "PAYMENT_PROCESSING",
          "A payment attempt or manual verification is already awaiting resolution for this checkout.",
          409,
        );

        if (existingOrder.paid_at) {
          await idempotent(db, request.scope, request.key, idempotencyPayload, async () => ({
            accepted: true,
          }));
          return {
            alreadyPaid: true as const,
            orderId: existingOrder.id,
            publicNo: existingOrder.public_no,
            chargeId: cartRow.active_charge_item_id ? String(cartRow.active_charge_item_id) : null,
            merchantInstanceId: existingOrder.merchant_instance_id,
            legalEntityId: existingOrder.legal_entity_id,
            commercialSnapshot: existingOrder.commercial_snapshot ?? commercialSnapshot,
          };
        }

        guard(
          existingOrder.state === "awaiting_payment",
          existingOrder.state === "cancelled"
            ? "ORDER_CANCELLED"
            : existingOrder.state === "on_hold"
              ? "ORDER_ON_HOLD"
              : "ORDER_NOT_PAYABLE",
          existingOrder.state === "cancelled"
            ? "This unpaid order was cancelled and cannot be paid."
            : existingOrder.state === "on_hold"
              ? "This order is currently on hold and cannot accept payment until released."
              : `Order in state '${existingOrder.state}' is not awaiting payment.`,
          409,
        );

        // Check if an open non-expired matching charge item can be reused (anti-double-order, anti-double-charge!)
        const activeCharge = (
          await db.query<{
            id: string;
            amount_cents: number;
            merchant_instance_id: string | null;
            legal_entity_id: string | null;
            merchant_provider: string | null;
            merchant_status: string | null;
            snapshot: Record<string, any>;
            quote_revision: number;
            expires_at: string;
            valid: boolean;
          }>(
            `SELECT c.id, c.amount_cents, c.merchant_instance_id, c.legal_entity_id, c.snapshot,
                    m.provider AS merchant_provider, m.status AS merchant_status,
                    q.revision AS quote_revision, q.expires_at, q.expires_at > clock_timestamp() AS valid
             FROM charge_items c
             JOIN inspection_quotes q ON q.id = c.inspection_quote_id
             LEFT JOIN merchant_instances m ON m.id = c.merchant_instance_id
             WHERE q.order_id = $1 AND c.org_id = $2 AND c.voided_at IS NULL AND c.applied_payment_id IS NULL
             ORDER BY q.revision DESC
             LIMIT 1
             FOR UPDATE OF c, q`,
            [existingOrder.id, orgId],
          )
        ).rows[0];

        const effectiveCustomerNotes =
          input.customer_notes !== undefined ? (input.customer_notes ?? null) : (existingOrder.customer_notes ?? null);
        const commercialFingerprint = computeCommercialFingerprint(
          bundle.service_groups,
          termsInfo.termsVersionIds,
          effectiveCustomerNotes,
          summary.groups,
        );

        const activeChannelMatch = activeCharge
          ? (activeCharge.snapshot?.channel ? activeCharge.snapshot.channel === input.channel : input.channel === "stripe") &&
            (!activeCharge.merchant_instance_id ||
              (activeCharge.merchant_provider === input.channel &&
                ["accepting_new", "legacy_only"].includes(String(activeCharge.merchant_status ?? ""))))
          : false;

        if (
          activeCharge &&
          activeCharge.valid &&
          activeChannelMatch &&
          activeCharge.amount_cents === totalCents &&
          activeCharge.snapshot?.commercial_fingerprint === commercialFingerprint &&
          activeCharge.snapshot?.book_version_id === summary.book_version_id &&
          activeCharge.snapshot?.primary_report_locale === bundle.cart.primary_report_locale &&
          JSON.stringify(activeCharge.snapshot?.report_locale_set ?? []) === JSON.stringify(bundle.cart.report_locale_set)
        ) {
          await idempotent(db, request.scope, request.key, idempotencyPayload, async () => ({
            accepted: true,
          }));
          return {
            alreadyPaid: false as const,
            reused: true,
            channel: input.channel,
            orderId: existingOrder.id,
            publicNo: existingOrder.public_no,
            chargeId: activeCharge.id,
            quoteRevision: activeCharge.quote_revision,
            expiresAt: activeCharge.expires_at,
            merchantInstanceId: activeCharge.merchant_instance_id,
            legalEntityId: activeCharge.legal_entity_id,
            commercialSnapshot: existingOrder.commercial_snapshot ?? commercialSnapshot,
          };
        }

        // Before voiding an open quote/charge, ensure any open Stripe session is expired remotely outside TX first
        const openStripeIds = await findOpenStripeAttemptIdsForOrder(db, existingOrder.id, orgId);
        if (openStripeIds.length > 0 && pass === 0) {
          throw new NeedsStripeExpirySignal(openStripeIds);
        }
        guard(
          openStripeIds.length === 0,
          "PAYMENT_PROCESSING",
          "An open Stripe checkout session could not be closed before re-quoting.",
          409,
        );

        await idempotent(db, request.scope, request.key, idempotencyPayload, async () => ({
          accepted: true,
        }));

        // Re-quote existing unpaid order after expiry or confirmed price/locale change (excluding scope/instruction supplements)
        await db.query(
          `UPDATE charge_items c SET voided_at = now()
           FROM inspection_quotes q
           WHERE q.id = c.inspection_quote_id AND q.order_id = $1
             AND c.instruction_id IS NULL AND c.scope_revision_id IS NULL
             AND c.applied_payment_id IS NULL AND c.voided_at IS NULL`,
          [existingOrder.id],
        );
        await db.query(
          `UPDATE payments p SET state = 'canceled', updated_at = now()
           FROM charge_items c JOIN inspection_quotes q ON q.id = c.inspection_quote_id
           WHERE p.charge_item_id = c.id AND q.order_id = $1
             AND c.instruction_id IS NULL AND c.scope_revision_id IS NULL
             AND p.state = 'requires_payment'`,
          [existingOrder.id],
        );
        await db.query(
          `UPDATE commerce_quote_receivable_links SET status = 'superseded', updated_at = now()
           WHERE cart_id = $1 AND org_id = $2 AND status = 'linked'`,
          [cartId, orgId],
        );
        await db.query(`DELETE FROM order_lines WHERE order_id = $1 AND org_id = $2`, [existingOrder.id, orgId]);
        const quoteLines = await insertFrozenOrderLines(db, existingOrder.id, orgId, bundle.service_groups, summary);
        await db.query(
          `UPDATE commerce_service_groups SET converted_order_id = $2, updated_at = now()
           WHERE cart_id = $1 AND org_id = $3 AND (converted_order_id IS DISTINCT FROM $2)`,
          [cartId, existingOrder.id, orgId],
        );
        const prevRev = await one<{ n: number }>(
          db,
          `SELECT coalesce(max(revision), 0) AS n FROM inspection_quotes WHERE order_id = $1`,
          [existingOrder.id],
        );
        const nextQuote = await one<{ id: string; revision: number; expires_at: string }>(
          db,
          `INSERT INTO inspection_quotes (order_id, revision, line_snapshot, terms_snapshot, amount_cents, currency, expires_at, accepted_at)
           VALUES ($1, $2, $3::jsonb, $4::jsonb, $5, 'USD', $6, now())
           RETURNING id, revision, expires_at`,
          [
            existingOrder.id,
            prevRev.n + 1,
            JSON.stringify(quoteLines),
            JSON.stringify({
              terms: termsInfo.termsVersionIds,
              quote_validity: validity.snapshot,
              commerce_cart_id: cartId,
            }),
            totalCents,
            validity.expires_at,
          ],
        );
        await db.query(
          `INSERT INTO consents (id, order_id, user_id, terms_version_ids, acknowledgements)
           VALUES ($1, $2, $3, $4, $5::jsonb)`,
          [uuid(), existingOrder.id, actor.id, termsInfo.termsVersionIds, JSON.stringify(bundle.cart.acknowledgements ?? {})],
        );
        const nextCharge = await one<{ id: string }>(
          db,
          `INSERT INTO charge_items (
             org_id, purpose, inspection_quote_id, amount_cents, currency,
             legal_entity_id, merchant_instance_id, snapshot
           ) VALUES ($1, 'inspection', $2, $3, 'USD', $4, $5, $6::jsonb)
           RETURNING id`,
          [
            orgId,
            nextQuote.id,
            totalCents,
            binding.legalEntityId,
            binding.merchantInstanceId,
            JSON.stringify({
              channel: input.channel,
              commercial_fingerprint: commercialFingerprint,
              order_id: existingOrder.id,
              commerce_cart_id: cartId,
              quote_revision: nextQuote.revision,
              book_version_id: summary.book_version_id,
              report_locale_set: bundle.cart.report_locale_set,
              primary_report_locale: bundle.cart.primary_report_locale,
              merchant_instance_id: binding.merchantInstanceId,
              legal_entity_id: binding.legalEntityId,
              allocation_plan: allocationPlan,
            }),
          ],
        );
        if (binding.legalEntityId && binding.merchantInstanceId) {
          await db.query(
            `INSERT INTO commerce_quote_receivable_links (
               org_id, cart_id, order_id, charge_item_id, legal_entity_id, merchant_instance_id,
               report_locale_set, primary_report_locale, amount_cents, currency, frozen_snapshot,
               status, created_by
             ) VALUES ($1, $2, $3, $4, $5, $6, $7::text[], $8, $9, 'USD', $10::jsonb, 'linked', $11)`,
            [
              orgId,
              cartId,
              existingOrder.id,
              nextCharge.id,
              binding.legalEntityId,
              binding.merchantInstanceId,
              bundle.cart.report_locale_set,
              bundle.cart.primary_report_locale,
              totalCents,
              JSON.stringify(commercialSnapshot),
              actor.id,
            ],
          );
        }
        await db.query(
          `UPDATE orders
           SET price_cents = $2,
               legal_entity_id = $3,
               merchant_instance_id = $4,
               commercial_snapshot = $5::jsonb,
               submission_snapshot = $6::jsonb,
               customer_notes = COALESCE($7, customer_notes),
               revision = revision + 1,
               updated_at = now()
           WHERE id = $1`,
          [
            existingOrder.id,
            totalCents,
            binding.legalEntityId,
            binding.merchantInstanceId,
            JSON.stringify(commercialSnapshot),
            JSON.stringify({
              quote_id: nextQuote.id,
              lines: quoteLines,
              terms: termsInfo.termsVersionIds,
              report_locale_set: bundle.cart.report_locale_set,
              primary_report_locale: bundle.cart.primary_report_locale,
            }),
            input.customer_notes !== undefined ? (input.customer_notes ?? null) : null,
          ],
        );
        await db.query(
          `UPDATE commerce_carts
           SET status = 'quoted',
               active_charge_item_id = $3,
               selected_legal_entity_id = COALESCE($4, selected_legal_entity_id),
               selected_merchant_instance_id = COALESCE($5, selected_merchant_instance_id),
               terms_version_id = COALESCE($6, terms_version_id),
               storage_policy_snapshot = $7::jsonb,
               frozen_quote_snapshot = $8::jsonb,
               frozen_at = now(),
               expires_at = $9::timestamptz,
               revision = revision + 1,
               updated_at = now()
           WHERE id = $1 AND org_id = $2`,
          [
            cartId,
            orgId,
            nextCharge.id,
            binding.legalEntityId,
            binding.merchantInstanceId,
            termsInfo.primaryTermsId,
            JSON.stringify(lockedStoragePolicySnapshot),
            JSON.stringify(commercialSnapshot),
            validity.expires_at,
          ],
        );
        return {
          alreadyPaid: false as const,
          reused: false,
          channel: input.channel,
          orderId: existingOrder.id,
          publicNo: existingOrder.public_no,
          chargeId: nextCharge.id,
          quoteRevision: nextQuote.revision,
          expiresAt: nextQuote.expires_at,
          merchantInstanceId: binding.merchantInstanceId,
          legalEntityId: binding.legalEntityId,
          commercialSnapshot,
        };
      }

      // First-time conversion of cart into awaiting_payment order
      await idempotent(db, request.scope, request.key, idempotencyPayload, async () => ({
        accepted: true,
      }));
      let createdOrder: { id: string; public_no: string } | null = null;
      for (let attemptIdx = 0; attemptIdx < 10; attemptIdx++) {
        const ins = await db.query<{ id: string; public_no: string }>(
          `INSERT INTO orders (
             id, public_no, org_id, created_by, state, customer_notes, is_test,
             price_cents, currency, commerce_cart_id, legal_entity_id, merchant_instance_id, commercial_snapshot
           ) VALUES ($1, $2, $3, $4, 'awaiting_payment', $5, $6, $7, 'USD', $8, $9, $10, $11::jsonb)
           ON CONFLICT (public_no) DO NOTHING
           RETURNING id, public_no`,
          [
            uuid(),
            orderCode(attemptIdx >= 5 ? 1 : 0),
            orgId,
            actor.id,
            input.customer_notes ?? null,
            isDemo(),
            totalCents,
            cartId,
            binding.legalEntityId,
            binding.merchantInstanceId,
            JSON.stringify(commercialSnapshot),
          ],
        );
        if (ins.rows[0]) {
          createdOrder = ins.rows[0];
          break;
        }
      }
      guard(createdOrder, "ORDER_CODE_EXHAUSTED", "Could not allocate a unique order number. Try again.", 503);

      const quoteLines = await insertFrozenOrderLines(db, createdOrder.id, orgId, bundle.service_groups, summary);
      await db.query(
        `UPDATE commerce_service_groups SET converted_order_id = $2, updated_at = now()
         WHERE cart_id = $1 AND org_id = $3`,
        [cartId, createdOrder.id, orgId],
      );

      const quote = await one<{ id: string; revision: number; expires_at: string }>(
        db,
        `INSERT INTO inspection_quotes (order_id, revision, line_snapshot, terms_snapshot, amount_cents, currency, expires_at, accepted_at)
         VALUES ($1, 1, $2::jsonb, $3::jsonb, $4, 'USD', $5, now())
         RETURNING id, revision, expires_at`,
        [
          createdOrder.id,
          JSON.stringify(quoteLines),
          JSON.stringify({
            terms: termsInfo.termsVersionIds,
            quote_validity: validity.snapshot,
            commerce_cart_id: cartId,
          }),
          totalCents,
          validity.expires_at,
        ],
      );

      await db.query(
        `INSERT INTO consents (id, order_id, user_id, terms_version_ids, acknowledgements)
         VALUES ($1, $2, $3, $4, $5::jsonb)`,
        [uuid(), createdOrder.id, actor.id, termsInfo.termsVersionIds, JSON.stringify(bundle.cart.acknowledgements ?? {})],
      );

      const charge = await one<{ id: string }>(
        db,
        `INSERT INTO charge_items (
           org_id, purpose, inspection_quote_id, amount_cents, currency,
           legal_entity_id, merchant_instance_id, snapshot
         ) VALUES ($1, 'inspection', $2, $3, 'USD', $4, $5, $6::jsonb)
         RETURNING id`,
        [
          orgId,
          quote.id,
          totalCents,
          binding.legalEntityId,
          binding.merchantInstanceId,
          JSON.stringify({
            channel: input.channel,
            commercial_fingerprint: computeCommercialFingerprint(
              bundle.service_groups,
              termsInfo.termsVersionIds,
              input.customer_notes ?? null,
              summary.groups,
            ),
            order_id: createdOrder.id,
            commerce_cart_id: cartId,
            quote_revision: quote.revision,
            book_version_id: summary.book_version_id,
            report_locale_set: bundle.cart.report_locale_set,
            primary_report_locale: bundle.cart.primary_report_locale,
            merchant_instance_id: binding.merchantInstanceId,
            legal_entity_id: binding.legalEntityId,
            allocation_plan: allocationPlan,
          }),
        ],
      );

      await db.query(`UPDATE orders SET submission_snapshot = $2::jsonb WHERE id = $1`, [
        createdOrder.id,
        JSON.stringify({
          quote_id: quote.id,
          lines: quoteLines,
          terms: termsInfo.termsVersionIds,
          report_locale_set: bundle.cart.report_locale_set,
          primary_report_locale: bundle.cart.primary_report_locale,
        }),
      ]);

      if (binding.legalEntityId && binding.merchantInstanceId) {
        await db.query(
          `INSERT INTO commerce_quote_receivable_links (
             org_id, cart_id, order_id, charge_item_id, legal_entity_id, merchant_instance_id,
             report_locale_set, primary_report_locale, amount_cents, currency, frozen_snapshot,
             status, created_by
           ) VALUES ($1, $2, $3, $4, $5, $6, $7::text[], $8, $9, 'USD', $10::jsonb, 'linked', $11)`,
          [
            orgId,
            cartId,
            createdOrder.id,
            charge.id,
            binding.legalEntityId,
            binding.merchantInstanceId,
            bundle.cart.report_locale_set,
            bundle.cart.primary_report_locale,
            totalCents,
            JSON.stringify(commercialSnapshot),
            actor.id,
          ],
        );
      }

      await db.query(
        `UPDATE commerce_carts
         SET status = 'quoted',
             converted_order_id = $3,
             active_charge_item_id = $4,
             selected_legal_entity_id = COALESCE($5, selected_legal_entity_id),
             selected_merchant_instance_id = COALESCE($6, selected_merchant_instance_id),
             terms_version_id = COALESCE($7, terms_version_id),
             storage_policy_snapshot = $8::jsonb,
             frozen_quote_snapshot = $9::jsonb,
             frozen_at = now(),
             expires_at = $10::timestamptz,
             revision = revision + 1,
             updated_at = now()
         WHERE id = $1 AND org_id = $2`,
        [
          cartId,
          orgId,
          createdOrder.id,
          charge.id,
          binding.legalEntityId,
          binding.merchantInstanceId,
          termsInfo.primaryTermsId,
          JSON.stringify(lockedStoragePolicySnapshot),
          JSON.stringify(commercialSnapshot),
          validity.expires_at,
        ],
      );

      await audit(db, actor, "commerce_cart.review_and_pay_frozen", "commerce_cart", cartId, {
        order_id: createdOrder.id,
        charge_item_id: charge.id,
        merchant_instance_id: binding.merchantInstanceId,
        legal_entity_id: binding.legalEntityId,
        total_cents: totalCents,
      });

      return {
        alreadyPaid: false as const,
        reused: false,
        channel: input.channel,
        orderId: createdOrder.id,
        publicNo: createdOrder.public_no,
        chargeId: charge.id,
        quoteRevision: quote.revision,
        expiresAt: quote.expires_at,
        merchantInstanceId: binding.merchantInstanceId,
        legalEntityId: binding.legalEntityId,
        commercialSnapshot,
      };
      });
    } catch (e) {
      if (e instanceof NeedsStripeExpirySignal) {
        for (const pid of e.ids) {
          const st = await closeSupersededStripeAttempt(pid);
          guard(
            st !== "processing",
            "PAYMENT_PROCESSING",
            "An existing Stripe checkout session already completed or is actively processing.",
            409,
          );
        }
        continue;
      }
      throw e;
    }
    prep = attemptResult;
    break;
  }

  if (prep.alreadyPaid) {
    return {
      state: "paid" as const,
      already_converted: true,
      order_id: prep.orderId,
      order_public_no: prep.publicNo,
      charge_item_id: prep.chargeId,
      merchant_instance_id: prep.merchantInstanceId,
      legal_entity_id: prep.legalEntityId,
      commercial_snapshot: prep.commercialSnapshot,
      payment_page_path: `/orders/${prep.publicNo}/payment`,
    };
  }

  if (prep.channel === "stripe") {
    const ck = await checkout(actor, prep.chargeId, prep.quoteRevision, {
      scope: request.scope,
      key: `${request.key}:checkout`,
    });
    return {
      ...ck,
      already_converted: false,
      order_id: prep.orderId,
      order_public_no: prep.publicNo,
      charge_item_id: prep.chargeId,
      quote_revision: prep.quoteRevision,
      expires_at: prep.expiresAt,
      merchant_instance_id: prep.merchantInstanceId,
      legal_entity_id: prep.legalEntityId,
      commercial_snapshot: prep.commercialSnapshot,
      payment_page_path: `/orders/${prep.publicNo}/payment`,
    };
  }

  return {
    state: "requires_payment" as const,
    already_converted: false,
    order_id: prep.orderId,
    order_public_no: prep.publicNo,
    charge_item_id: prep.chargeId,
    quote_revision: prep.quoteRevision,
    expires_at: prep.expiresAt,
    merchant_instance_id: prep.merchantInstanceId,
    legal_entity_id: prep.legalEntityId,
    commercial_snapshot: prep.commercialSnapshot,
    payment_page_path: `/orders/${prep.publicNo}/payment`,
  };
}

/**
 * Called atomically inside `applyPayment` ONLY when payment confirmation falls within a valid quote window.
 * Never triggered by client return URLs or expired/voided late webhooks.
 */
export async function settleCommerceCartOnPaymentConfirmed(
  db: DB,
  params: {
    paymentId: string;
    chargeId: string;
    orgId: string;
    amountCents: number;
    currency: string;
    orderId: string | null;
    merchantInstanceId: string | null;
    legalEntityId: string | null;
    chargeSnapshot: Record<string, any> | null;
  },
): Promise<void> {
  const snap = params.chargeSnapshot ?? {};
  const plan = Array.isArray(snap.allocation_plan) ? (snap.allocation_plan as FrozenAllocationPlanRow[]) : [];
  const commerceCartId = typeof snap.commerce_cart_id === "string" ? snap.commerce_cart_id : null;
  const effMerchantId =
    params.merchantInstanceId ??
    (typeof snap.merchant_instance_id === "string" ? snap.merchant_instance_id : null);
  const effLegalId =
    params.legalEntityId ??
    (typeof snap.legal_entity_id === "string" ? snap.legal_entity_id : null);

  if (plan.length > 0 && plan.reduce((s, r) => s + Number(r.allocated_cents ?? 0), 0) === params.amountCents) {
    for (const item of plan) {
      await db.query(
        `INSERT INTO payment_allocations (
           org_id, payment_id, charge_item_id, order_id, commerce_cart_id, service_group_id,
           merchant_instance_id, legal_entity_id, allocation_key, allocation_kind,
           allocated_cents, currency, snapshot
         ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13::jsonb)
         ON CONFLICT (payment_id, allocation_key) DO NOTHING`,
        [
          params.orgId,
          params.paymentId,
          params.chargeId,
          params.orderId,
          commerceCartId,
          item.service_group_id ?? null,
          effMerchantId,
          effLegalId,
          item.allocation_key,
          item.allocation_kind,
          item.allocated_cents,
          params.currency.toUpperCase() === "USD" ? "USD" : "USD",
          JSON.stringify(item),
        ],
      );
    }
  } else {
    await db.query(
      `INSERT INTO payment_allocations (
         org_id, payment_id, charge_item_id, order_id, commerce_cart_id, service_group_id,
         merchant_instance_id, legal_entity_id, allocation_key, allocation_kind,
         allocated_cents, currency, snapshot
       ) VALUES ($1, $2, $3, $4, $5, NULL, $6, $7, $8, 'charge_item', $9, 'USD', $10::jsonb)
       ON CONFLICT (payment_id, allocation_key) DO NOTHING`,
      [
        params.orgId,
        params.paymentId,
        params.chargeId,
        params.orderId,
        commerceCartId,
        effMerchantId,
        effLegalId,
        `charge_item:${params.chargeId}`,
        params.amountCents,
        JSON.stringify({ charge_item_id: params.chargeId }),
      ],
    );
  }

  // Settle linked receivable & transition cart -> converted
  await db.query(
    `UPDATE commerce_quote_receivable_links
     SET status = 'paid', updated_at = now()
     WHERE charge_item_id = $1 AND org_id = $2 AND status = 'linked'`,
    [params.chargeId, params.orgId],
  );

  if (params.orderId) {
    await db.query(
      `UPDATE commerce_carts
       SET status = 'converted', updated_at = now()
       WHERE converted_order_id = $1 AND org_id = $2 AND status IN ('draft', 'quoted')`,
      [params.orderId, params.orgId],
    );

    // Auto-precipitate customer_product_history strictly AFTER real payment confirmation (never upfront!)
    const groups = (
      await db.query<{
        id: string;
        catalog_product_type_id: string;
        history_product_id: string | null;
        group_label: string;
        optional_sku_ref: string | null;
        optional_supplier_alias: string | null;
        structure_answers: Record<string, unknown>;
        created_by: string | null;
        mod_codes: string[] | null;
      }>(
        `SELECT g.id, g.catalog_product_type_id, g.history_product_id, g.group_label,
                g.optional_sku_ref, g.optional_supplier_alias, g.structure_answers, c.created_by,
                (SELECT array_agg(mc.module_code ORDER BY mc.module_code)
                 FROM commerce_group_module_coverages mc WHERE mc.service_group_id = g.id) AS mod_codes
         FROM commerce_service_groups g
         JOIN commerce_carts c ON c.id = g.cart_id
         WHERE g.converted_order_id = $1 AND g.org_id = $2`,
        [params.orderId, params.orgId],
      )
    ).rows;

    for (const grp of groups) {
      if (grp.history_product_id) continue;
      const existing = (
        await db.query<{ id: string }>(
          `SELECT id FROM customer_product_history
           WHERE org_id = $1
             AND source_order_id = $2
             AND catalog_product_type_id = $3
             AND coalesce(display_alias, '') = coalesce($4, '')
           LIMIT 1`,
          [params.orgId, params.orderId, grp.catalog_product_type_id, grp.group_label],
        )
      ).rows[0];
      const histId =
        existing?.id ??
        (
          await one<{ id: string }>(
            db,
            `INSERT INTO customer_product_history (
               org_id, catalog_product_type_id, display_alias, supplier_alias, external_sku_ref,
               spec_snapshot, default_module_codes, provenance, source_order_id, created_by
             ) VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7::text[], 'auto_precipitated', $8, $9)
             RETURNING id`,
            [
              params.orgId,
              grp.catalog_product_type_id,
              grp.group_label,
              grp.optional_supplier_alias,
              grp.optional_sku_ref,
              JSON.stringify(grp.structure_answers ?? {}),
              grp.mod_codes ?? ["M01"],
              params.orderId,
              grp.created_by,
            ],
          )
        ).id;
      if (!existing) {
        await db.query(
          `INSERT INTO customer_product_history_links (
             org_id, history_product_id, action, related_order_id, rationale, actor_user_id
           ) VALUES ($1, $2, 'auto_precipitated', $3, 'Auto-precipitated upon paid commerce order', $4)`,
          [params.orgId, histId, params.orderId, grp.created_by],
        );
      }
      await db.query(
        `UPDATE commerce_service_groups SET history_product_id = $2 WHERE id = $1 AND history_product_id IS NULL`,
        [grp.id, histId],
      );
    }
  }

  // Backfill optional purchase materials order_id & initialize post-payment Send Your Items config + group short codes
  if (params.orderId) {
    await db.query(
      `UPDATE optional_purchase_materials opm
       SET order_id = $1, updated_at = now()
       FROM commerce_service_groups csg
       WHERE opm.service_group_id = csg.id AND csg.converted_order_id = $1
         AND opm.org_id = $2 AND opm.order_id IS NULL`,
      [params.orderId, params.orgId],
    );
    const paidOrderRow = (
      await db.query<{ paid_at: string | null }>(
        `SELECT paid_at FROM orders WHERE id = $1 AND org_id = $2`,
        [params.orderId, params.orgId],
      )
    ).rows[0];
    const hasProfile = (
      await db.query(`SELECT 1 FROM customer_receiving_profiles WHERE org_id = $1 LIMIT 1`, [params.orgId])
    ).rowCount;
    if (paidOrderRow?.paid_at && hasProfile) {
      await ensureOrderSendItemsInitialized(db, params.orderId, params.orgId, null);
    }
    if (paidOrderRow?.paid_at) {
      const smqRow = (
        await db.query<{ structured_manual_quote_id: string | null; public_no: string }>(
          `SELECT structured_manual_quote_id, public_no FROM orders WHERE id = $1 AND org_id = $2`,
          [params.orderId, params.orgId],
        )
      ).rows[0];
      if (smqRow?.structured_manual_quote_id) {
        const claimUpdated = (
          await db.query<{ inquiry_id: string; ticket_id: string }>(
            `UPDATE structured_manual_quote_claims c
             SET payment_status = 'paid', paid_at = COALESCE(c.paid_at, now()), updated_at = now()
             FROM structured_manual_quotes q
             WHERE c.converted_order_id = $1 AND c.org_id = $2 AND c.quote_id = q.id
               AND c.payment_status <> 'paid'
             RETURNING c.inquiry_id, q.ticket_id`,
            [params.orderId, params.orgId],
          )
        ).rows[0];
        if (claimUpdated) {
          await db.query(
            `UPDATE inquiry_requests
             SET status = 'converted', revision = revision + 1, updated_at = now()
             WHERE id = $1 AND status IN ('accepted', 'quote_sent')`,
            [claimUpdated.inquiry_id],
          );
          await db.query(
            `INSERT INTO ticket_events (id, ticket_id, actor_type, actor_id, kind, body, media_ids, original_locale)
             VALUES ($1, $2, 'staff', null, 'internal_note', $3, '{}', 'en-US')`,
            [
              uuid(),
              claimUpdated.ticket_id,
              `Manual quote payment settled; order ${smqRow.public_no} activated and Send Your Items unlocked.`,
            ],
          );
        }
      }
    }
  }
}

export async function releaseExpiredCartCheckout(db: DB, actor: Actor, cartId: string) {
  const orgId = organization(actor);
  await lock(db, `org:${orgId}`);
  await requireCustomerActive(db, actor);
  await assertOrgCommerceActive(db, orgId);

  const cart = (
    await db.query<Record<string, any>>(
      `SELECT * FROM commerce_carts WHERE id = $1 AND org_id = $2 FOR UPDATE`,
      [cartId, orgId],
    )
  ).rows[0];
  guard(cart, "CART_NOT_FOUND", "Commerce cart not found.", 404);
  guard(
    !cart.source_manual_quote_id,
    "MANUAL_QUOTE_CART_IMMUTABLE",
    "Structured manual quote carts cannot be unlocked into draft editing via release-expired.",
    409,
  );
  guard(cart.status !== "converted", "ALREADY_PAID", "Paid converted carts cannot be released.", 409);

  if (cart.converted_order_id) {
    const order = (
      await db.query<{ id: string; state: string; paid_at: string | null }>(
        `SELECT id, state, paid_at FROM orders WHERE id = $1 AND org_id = $2 FOR UPDATE`,
        [cart.converted_order_id, orgId],
      )
    ).rows[0];
    if (order) {
      guard(!order.paid_at, "ALREADY_PAID", "Order has already been paid.", 409);
      guard(
        order.state === "awaiting_payment",
        order.state === "cancelled"
          ? "ORDER_CANCELLED"
          : order.state === "on_hold"
            ? "ORDER_ON_HOLD"
            : "ORDER_NOT_PAYABLE",
        order.state === "cancelled"
          ? "This unpaid order was cancelled and cannot be released."
          : order.state === "on_hold"
            ? "This order is currently on hold and cannot be released."
            : `Order in state '${order.state}' cannot release checkout.`,
        409,
      );
      const processing = (
        await db.query(
          `SELECT 1 FROM charge_items c
           JOIN inspection_quotes q ON q.id = c.inspection_quote_id
           WHERE q.order_id = $1 AND c.org_id = $2
             AND c.instruction_id IS NULL AND c.scope_revision_id IS NULL
             AND c.voided_at IS NULL
             AND (${unresolvedQuotePayment})`,
          [order.id, orgId],
        )
      ).rowCount;
      guard(!processing, "PAYMENT_PROCESSING", "A payment attempt is actively processing; wait for completion.", 409);

      await db.query(
        `UPDATE charge_items c SET voided_at = now()
         FROM inspection_quotes q
         WHERE q.id = c.inspection_quote_id AND q.order_id = $1
           AND c.instruction_id IS NULL AND c.scope_revision_id IS NULL
           AND c.applied_payment_id IS NULL AND c.voided_at IS NULL`,
        [order.id],
      );
      await db.query(
        `UPDATE payments p SET state = 'canceled', updated_at = now()
         FROM charge_items c
         JOIN inspection_quotes q ON q.id = c.inspection_quote_id
         WHERE p.charge_item_id = c.id AND q.order_id = $1
           AND c.instruction_id IS NULL AND c.scope_revision_id IS NULL
           AND p.state = 'requires_payment'`,
        [order.id],
      );
    }
  }

  await db.query(
    `UPDATE commerce_quote_receivable_links SET status = 'voided', updated_at = now()
     WHERE cart_id = $1 AND org_id = $2 AND status = 'linked'`,
    [cartId, orgId],
  );
  await db.query(
    `UPDATE commerce_carts
     SET status = 'draft',
         active_charge_item_id = NULL,
         revision = revision + 1,
         updated_at = now()
     WHERE id = $1 AND org_id = $2`,
    [cartId, orgId],
  );
  await audit(db, actor, "commerce_cart.checkout_released", "commerce_cart", cartId, {
    released_from_status: cart.status,
  });

  return { released: true, cart: (await loadOwnedCartBundle(db, orgId, cartId)).cart };
}

export async function executeRenewCartOrderQuote(
  actor: Actor,
  orderId: string,
  rawInput: unknown,
  request: { scope: string; key: string },
) {
  const input = renewCartOrderQuoteSchema.parse(rawInput ?? {});
  const orgId = organization(actor);
  const idempotencyPayload = {
    order_id: orderId,
    terms_version_id: input.terms_version_id ?? null,
    terms_version_ids: input.terms_version_ids ?? null,
    acknowledgements: input.acknowledgements ?? null,
    confirm_price_change: input.confirm_price_change,
  };

  class NeedsStripeExpirySignal extends Error {
    constructor(readonly ids: string[]) {
      super("NEEDS_STRIPE_EXPIRY");
    }
  }

  for (let pass = 0; pass < 2; pass++) {
    try {
      const res = await transaction(async (db) => {
      await lock(db, `org:${orgId}`);
      await requireCustomerActive(db, actor);
      await assertOrgCommerceActive(db, orgId);
      await assertIdempotencyConflict(db, request.scope, request.key, idempotencyPayload);

      const order = (
        await db.query<{
          id: string;
          public_no: string;
          state: string;
          paid_at: string | null;
          customer_notes: string | null;
          commerce_cart_id: string | null;
          structured_manual_quote_id: string | null;
        }>(
          `SELECT id, public_no, state, paid_at, customer_notes, commerce_cart_id, structured_manual_quote_id
           FROM orders WHERE id = $1 AND org_id = $2 FOR UPDATE`,
          [orderId, orgId],
        )
      ).rows[0];
      guard(order, "NOT_FOUND", "Order not found.", 404);
      guard(
        !order.structured_manual_quote_id,
        "MANUAL_QUOTE_RENEWAL_REQUIRED",
        "Expired structured manual quotes must be renewed or re-quoted by support rather than auto-repriced.",
        409,
      );
      guard(order.commerce_cart_id, "NOT_CART_ORDER", "This endpoint renews quotes only for cart-originated orders.", 400);
      guard(!order.paid_at, "ALREADY_PAID", "Paid orders do not require quote renewal.", 409);
      guard(
        order.state === "awaiting_payment",
        order.state === "cancelled"
          ? "ORDER_CANCELLED"
          : order.state === "on_hold"
            ? "ORDER_ON_HOLD"
            : "ORDER_NOT_PAYABLE",
        order.state === "cancelled"
          ? "This unpaid order was cancelled and cannot renew its quote."
          : order.state === "on_hold"
            ? "This order is currently on hold and cannot renew its quote."
            : `Order in state '${order.state}' is not awaiting payment.`,
        409,
      );

      const awaitingCount = (
        await db.query(
          `SELECT 1 FROM payments p
           JOIN charge_items c ON c.id = p.charge_item_id
           JOIN inspection_quotes q ON q.id = c.inspection_quote_id
           WHERE q.order_id = $1 AND c.org_id = $2 AND c.voided_at IS NULL
             AND (${paymentAwaitingResolution})`,
          [order.id, orgId],
        )
      ).rowCount;
      guard(
        !awaitingCount,
        "PAYMENT_PROCESSING",
        "A payment attempt or manual verification is actively awaiting resolution for this order.",
        409,
      );

      const openStripeIds = await findOpenStripeAttemptIdsForOrder(db, order.id, orgId);
      if (openStripeIds.length > 0 && pass === 0) {
        throw new NeedsStripeExpirySignal(openStripeIds);
      }
      guard(
        openStripeIds.length === 0,
        "PAYMENT_PROCESSING",
        "An open Stripe checkout session could not be closed before renewing the quote.",
        409,
      );

      const cart = await one<Record<string, any>>(
        db,
        `SELECT * FROM commerce_carts WHERE id = $1 AND org_id = $2 FOR UPDATE`,
        [order.commerce_cart_id, orgId],
      );
      const priorBenchmarks = await loadPriorLockedBenchmarks(db, cart.id, orgId);
      const termsInfo = await validateAndResolveCheckoutTerms(db, input.terms_version_id, input.terms_version_ids);
      if (input.acknowledgements) {
        await updateCommerceCart(db, actor, cart.id, {
          acknowledgements: input.acknowledgements,
          ...(input.terms_version_id !== undefined ? { terms_version_id: input.terms_version_id } : {}),
        });
      }
      const { summary, bundle } = await repriceCommerceCart(db, actor, cart.id, {
        require_acks: true,
        confirm_price_change: input.confirm_price_change,
        terms_version_id: input.terms_version_id ?? null,
      });
      await lockAndVerifyCartBenchmarks(db, orgId, bundle.service_groups, priorBenchmarks);

      const binding = await resolveFrozenMerchantBinding(db, "stripe");
      const productionRelease = binding.environment === "live" && !isDemo()
        ? await requireProductionCommerce(db, summary.book_version_id)
        : null;
      const channels = await listCustomerPaymentChannels(db);
      const stripeCh = channels.find((c) => c.provider_key === "stripe");
      guard(stripeCh && stripeCh.available, "CHANNEL_DISABLED", stripeCh?.unavailable_reason ?? "Stripe channel is unavailable.", 409);

      if (!isDemo()) {
        guard(
          binding.source !== "unavailable",
          "MERCHANT_NOT_CONFIGURED",
          "No active Stripe merchant credentials are available for quote renewal.",
          503,
        );
      }

      const validity = await newQuoteValidity(db, "inspection");
      const totalCents = Math.max(0, Number(summary.total_cents ?? 0));
      const allocationPlan = buildAllocationPlan(summary);
      const lockedStoragePolicySnapshot = await buildLockedOrderStoragePolicySnapshot(
        db,
        summary.post_inspection_charges.storage,
      );
      const commercialSnapshot = {
        cart_id: cart.id,
        frozen_at: new Date().toISOString(),
        quote_expires_at: validity.expires_at.toISOString(),
        quote_validity: validity.snapshot,
        book_id: summary.book_id,
        book_version_id: summary.book_version_id,
        book_version: summary.book_version,
        ...(productionRelease ? {
          production_publication_id: productionRelease.publication_id,
          sla_version_id: productionRelease.sla_version_id,
        } : {}),
        currency: "USD",
        total_cents: totalCents,
        groups_subtotal_cents: summary.groups_subtotal_cents,
        order_fixed_fee_cents: summary.order_fixed_fee_cents,
        minimum_topup_cents: summary.minimum_topup_cents,
        report_locale_set: bundle.cart.report_locale_set,
        primary_report_locale: bundle.cart.primary_report_locale,
        terms_version_id: termsInfo.primaryTermsId,
        terms_version_ids: termsInfo.termsVersionIds,
        terms_snapshot: termsInfo.snapshot,
        acknowledgements: bundle.cart.acknowledgements,
        storage_policy_snapshot: lockedStoragePolicySnapshot,
        merchant_binding: {
          channel: "stripe",
          merchant_instance_id: binding.merchantInstanceId,
          instance_code: binding.instanceCode,
          legal_entity_id: binding.legalEntityId,
          entity_code: binding.legalEntityCode,
          legal_name: binding.legalName,
          public_trade_name: binding.publicTradeName,
          settlement_account_masked: binding.settlementAccountMasked,
          environment: binding.environment,
          source: binding.source,
        },
        allocation_plan: allocationPlan,
        groups: summary.groups,
      };

      return idempotent(db, request.scope, request.key, idempotencyPayload, async () => {
        await db.query(
          `UPDATE charge_items c SET voided_at = now()
           FROM inspection_quotes q
           WHERE q.id = c.inspection_quote_id AND q.order_id = $1
             AND c.instruction_id IS NULL AND c.scope_revision_id IS NULL
             AND c.applied_payment_id IS NULL AND c.voided_at IS NULL`,
          [order.id],
        );
        await db.query(
          `UPDATE payments p SET state = 'canceled', updated_at = now()
           FROM charge_items c JOIN inspection_quotes q ON q.id = c.inspection_quote_id
           WHERE p.charge_item_id = c.id AND q.order_id = $1
             AND c.instruction_id IS NULL AND c.scope_revision_id IS NULL
             AND p.state = 'requires_payment'`,
          [order.id],
        );
        await db.query(
          `UPDATE commerce_quote_receivable_links SET status = 'superseded', updated_at = now()
           WHERE cart_id = $1 AND org_id = $2 AND status = 'linked'`,
          [cart.id, orgId],
        );
        await db.query(`DELETE FROM order_lines WHERE order_id = $1 AND org_id = $2`, [order.id, orgId]);

        const quoteLines = await insertFrozenOrderLines(db, order.id, orgId, bundle.service_groups, summary);
        await db.query(
          `UPDATE commerce_service_groups SET converted_order_id = $2, updated_at = now()
           WHERE cart_id = $1 AND org_id = $3 AND (converted_order_id IS DISTINCT FROM $2)`,
          [cart.id, order.id, orgId],
        );
        const prevRev = await one<{ n: number }>(db, `SELECT coalesce(max(revision), 0) AS n FROM inspection_quotes WHERE order_id = $1`, [order.id]);
        const quote = await one<{ id: string; revision: number; expires_at: string }>(
          db,
          `INSERT INTO inspection_quotes (order_id, revision, line_snapshot, terms_snapshot, amount_cents, currency, expires_at, accepted_at)
           VALUES ($1, $2, $3::jsonb, $4::jsonb, $5, 'USD', $6, now())
           RETURNING id, revision, expires_at`,
          [
            order.id,
            prevRev.n + 1,
            JSON.stringify(quoteLines),
            JSON.stringify({ terms: termsInfo.termsVersionIds, quote_validity: validity.snapshot, commerce_cart_id: cart.id }),
            totalCents,
            validity.expires_at,
          ],
        );
        await db.query(
          `INSERT INTO consents (id, order_id, user_id, terms_version_ids, acknowledgements)
           VALUES ($1, $2, $3, $4, $5::jsonb)`,
          [uuid(), order.id, actor.id, termsInfo.termsVersionIds, JSON.stringify(bundle.cart.acknowledgements ?? {})],
        );
        const charge = await one<{ id: string }>(
          db,
          `INSERT INTO charge_items (
             org_id, purpose, inspection_quote_id, amount_cents, currency,
             legal_entity_id, merchant_instance_id, snapshot
           ) VALUES ($1, 'inspection', $2, $3, 'USD', $4, $5, $6::jsonb)
           RETURNING id`,
          [
            orgId,
            quote.id,
            totalCents,
            binding.legalEntityId,
            binding.merchantInstanceId,
            JSON.stringify({
              channel: "stripe",
              commercial_fingerprint: computeCommercialFingerprint(
                bundle.service_groups,
                termsInfo.termsVersionIds,
                order.customer_notes ?? null,
                summary.groups,
              ),
              order_id: order.id,
              commerce_cart_id: cart.id,
              quote_revision: quote.revision,
              book_version_id: summary.book_version_id,
              report_locale_set: bundle.cart.report_locale_set,
              primary_report_locale: bundle.cart.primary_report_locale,
              merchant_instance_id: binding.merchantInstanceId,
              legal_entity_id: binding.legalEntityId,
              allocation_plan: allocationPlan,
            }),
          ],
        );
        if (binding.legalEntityId && binding.merchantInstanceId) {
          await db.query(
            `INSERT INTO commerce_quote_receivable_links (
               org_id, cart_id, order_id, charge_item_id, legal_entity_id, merchant_instance_id,
               report_locale_set, primary_report_locale, amount_cents, currency, frozen_snapshot,
               status, created_by
             ) VALUES ($1, $2, $3, $4, $5, $6, $7::text[], $8, $9, 'USD', $10::jsonb, 'linked', $11)`,
            [
              orgId,
              cart.id,
              order.id,
              charge.id,
              binding.legalEntityId,
              binding.merchantInstanceId,
              bundle.cart.report_locale_set,
              bundle.cart.primary_report_locale,
              totalCents,
              JSON.stringify(commercialSnapshot),
              actor.id,
            ],
          );
        }
        await db.query(
          `UPDATE orders
           SET price_cents = $2, legal_entity_id = $3, merchant_instance_id = $4,
               commercial_snapshot = $5::jsonb, submission_snapshot = $6::jsonb,
               revision = revision + 1, updated_at = now()
           WHERE id = $1`,
          [
            order.id,
            totalCents,
            binding.legalEntityId,
            binding.merchantInstanceId,
            JSON.stringify(commercialSnapshot),
            JSON.stringify({
              quote_id: quote.id,
              lines: quoteLines,
              terms: termsInfo.termsVersionIds,
              report_locale_set: bundle.cart.report_locale_set,
              primary_report_locale: bundle.cart.primary_report_locale,
            }),
          ],
        );
        await db.query(
          `UPDATE commerce_carts
           SET status = 'quoted', active_charge_item_id = $3,
               selected_legal_entity_id = COALESCE($4, selected_legal_entity_id),
               selected_merchant_instance_id = COALESCE($5, selected_merchant_instance_id),
               terms_version_id = COALESCE($6, terms_version_id),
               storage_policy_snapshot = $7::jsonb, frozen_quote_snapshot = $8::jsonb,
               frozen_at = now(), expires_at = $9::timestamptz, revision = revision + 1, updated_at = now()
           WHERE id = $1 AND org_id = $2`,
          [
            cart.id,
            orgId,
            charge.id,
            binding.legalEntityId,
            binding.merchantInstanceId,
            termsInfo.primaryTermsId,
            JSON.stringify(lockedStoragePolicySnapshot),
            JSON.stringify(commercialSnapshot),
            validity.expires_at,
          ],
        );
        await audit(db, actor, "commerce_order.quote_renewed", "orders", order.id, {
          cart_id: cart.id,
          charge_item_id: charge.id,
          quote_revision: quote.revision,
          total_cents: totalCents,
        });
        return {
          id: quote.id,
          revision: quote.revision,
          amount_cents: totalCents,
          currency: "USD",
          expires_at: quote.expires_at,
          charge_item_id: charge.id,
          merchant_instance_id: binding.merchantInstanceId,
          legal_entity_id: binding.legalEntityId,
          commercial_snapshot: commercialSnapshot,
        };
      });
      });
      return res;
    } catch (e) {
      if (e instanceof NeedsStripeExpirySignal) {
        for (const pid of e.ids) {
          const st = await closeSupersededStripeAttempt(pid);
          guard(
            st !== "processing",
            "PAYMENT_PROCESSING",
            "An existing Stripe checkout session already completed or is actively processing.",
            409,
          );
        }
        continue;
      }
      throw e;
    }
  }
  throw new Problem("PAYMENT_PROCESSING", "Could not renew cart order quote; retry after pending session settles.", 409);
}

export async function getOrderPaymentContext(db: DB, actor: Actor, orderId: string) {
  const orgId = organization(actor);
  const order = (
    await db.query<{
      id: string;
      public_no: string;
      state: string;
      paid_at: string | null;
      price_cents: number | null;
      commerce_cart_id: string | null;
      merchant_instance_id: string | null;
      legal_entity_id: string | null;
      commercial_snapshot: Record<string, any> | null;
      submission_snapshot: Record<string, any> | null;
      instance_code: string | null;
      settlement_account_masked: string | null;
      entity_code: string | null;
      legal_name: string | null;
      public_trade_name: string | null;
    }>(
      `SELECT o.id, o.public_no, o.state, o.paid_at, o.price_cents,
              o.commerce_cart_id, o.merchant_instance_id, o.legal_entity_id,
              o.commercial_snapshot, o.submission_snapshot,
              m.instance_code, m.settlement_account_masked,
              le.entity_code, le.legal_name, le.public_trade_name
       FROM orders o
       LEFT JOIN merchant_instances m ON m.id = o.merchant_instance_id
       LEFT JOIN legal_entities le ON le.id = o.legal_entity_id
       WHERE o.id = $1 AND o.org_id = $2`,
      [orderId, orgId],
    )
  ).rows[0];
  guard(order, "NOT_FOUND", "Order not found.", 404);

  const charges = (
    await db.query<{
      id: string;
      purpose: string;
      amount_cents: number;
      currency: string;
      applied_payment_id: string | null;
      voided_at: string | null;
      merchant_instance_id: string | null;
      legal_entity_id: string | null;
      quote_revision: number | null;
      expires_at: string | null;
      snapshot: Record<string, any>;
    }>(
      `SELECT c.id, c.purpose, c.amount_cents, c.currency, c.applied_payment_id, c.voided_at,
              c.merchant_instance_id, c.legal_entity_id, q.revision AS quote_revision, q.expires_at, c.snapshot
       FROM charge_items c
       JOIN inspection_quotes q ON q.id = c.inspection_quote_id
       WHERE q.order_id = $1 AND c.org_id = $2
       ORDER BY q.revision DESC, c.id DESC`,
      [orderId, orgId],
    )
  ).rows;

  const attempts = (
    await db.query<{
      id: string;
      charge_item_id: string;
      provider: string;
      provider_ref: string | null;
      amount_cents: number;
      state: string;
      environment: string;
      merchant_instance_id: string | null;
      instance_code: string | null;
      legal_entity_id: string | null;
      payment_intent: string | null;
      created_at: string;
    }>(
      `SELECT p.id, p.charge_item_id, p.provider, p.provider_ref, p.amount_cents, p.state, p.environment,
              p.merchant_instance_id, m.instance_code, p.legal_entity_id,
              p.provider_data->>'payment_intent' AS payment_intent, p.created_at
       FROM payments p
       JOIN charge_items c ON c.id = p.charge_item_id
       JOIN inspection_quotes q ON q.id = c.inspection_quote_id
       LEFT JOIN merchant_instances m ON m.id = p.merchant_instance_id
       WHERE q.order_id = $1 AND c.org_id = $2
       ORDER BY p.created_at DESC`,
      [orderId, orgId],
    )
  ).rows;

  const allocations = (
    await db.query<Record<string, any>>(
      `SELECT pa.id, pa.payment_id, pa.charge_item_id, pa.service_group_id, pa.merchant_instance_id,
              pa.legal_entity_id, pa.allocation_key, pa.allocation_kind, pa.allocated_cents,
              pa.currency, pa.snapshot, pa.created_at
       FROM payment_allocations pa
       WHERE pa.order_id = $1 AND pa.org_id = $2
       ORDER BY pa.created_at ASC, pa.allocation_key ASC`,
      [orderId, orgId],
    )
  ).rows;

  const receivableLinks = (
    await db.query<Record<string, any>>(
      `SELECT id, cart_id, charge_item_id, legal_entity_id, merchant_instance_id,
              report_locale_set, primary_report_locale, amount_cents, currency, status, created_at
       FROM commerce_quote_receivable_links
       WHERE order_id = $1 AND org_id = $2
       ORDER BY created_at DESC`,
      [orderId, orgId],
    )
  ).rows;

  const channels = await listCustomerPaymentChannels(db);

  const fallbackReportSet = Array.isArray(order.submission_snapshot?.report_locale_set)
    ? order.submission_snapshot?.report_locale_set
    : ["en-US"];
  const fallbackPrimaryLocale =
    typeof order.submission_snapshot?.primary_report_locale === "string"
      ? order.submission_snapshot.primary_report_locale
      : "en-US";

  return {
    order: {
      id: order.id,
      public_no: order.public_no,
      state: order.state,
      paid_at: order.paid_at,
      price_cents: order.price_cents,
      commerce_cart_id: order.commerce_cart_id,
      send_items_unlocked: Boolean(order.paid_at && order.state !== "awaiting_payment"),
    },
    merchant_binding: {
      merchant_instance_id: order.merchant_instance_id,
      instance_code: order.instance_code,
      legal_entity_id: order.legal_entity_id,
      entity_code: order.entity_code,
      legal_name: order.legal_name,
      public_trade_name: order.public_trade_name,
      settlement_account_masked: order.settlement_account_masked,
    },
    report_delivery: {
      report_locale_set: order.commercial_snapshot?.report_locale_set ?? fallbackReportSet,
      primary_report_locale: order.commercial_snapshot?.primary_report_locale ?? fallbackPrimaryLocale,
    },
    storage_policy_snapshot: order.commercial_snapshot?.storage_policy_snapshot ?? null,
    commercial_snapshot: order.commercial_snapshot,
    charges,
    attempts: attempts.map((a) => ({
      id: a.id,
      charge_item_id: a.charge_item_id,
      provider: a.provider,
      provider_ref: a.provider_ref,
      amount_cents: a.amount_cents,
      state: a.state,
      environment: a.environment,
      merchant_instance_id: a.merchant_instance_id,
      instance_code: a.instance_code,
      legal_entity_id: a.legal_entity_id,
      receipt_available:
        a.provider === "stripe" &&
        ["succeeded", "partially_refunded", "refunded"].includes(a.state) &&
        Boolean(a.payment_intent && a.payment_intent.startsWith("pi_") && !isDemo()),
      created_at: a.created_at,
    })),
    allocations,
    receivable_links: receivableLinks,
    channels,
  };
}
