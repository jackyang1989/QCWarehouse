import { isDeepStrictEqual } from "node:util";
import { commercialVideoSpecSchema, freezeCommercialVideos, qualifyVideoRoute, resolveVideoReceivingRoute, verifiedVideoStations, type CommercialVideoSlot } from "./commercial-video";
import { freezeCommercialPhotos } from "./commercial-photo";
import { z } from "zod";
import type { DB } from "../db";
import { currentTerms } from "./auth";
import { audit, guard, organization, Problem, type Actor } from "./common";
import { stripeSettingsFromDb } from "./integrations";
import { requireProductionCommerce } from "./production-commerce";
import { resolvePrimaryActiveMerchant } from "./payment-merchants";
import {
  assertBenchmarkCallableForMatching,
  GOLDEN_BENCHMARK_STATES,
  type GoldenBenchmarkContract,
  type GoldenBenchmarkState,
} from "./golden-sample-contract";
import {
  assessStructureQuote,
  calculateUnifiedQuote,
  getPublicPublishedPricingProjection,
  getStandardInspectionPreset,
  loadCatalogPricingContext,
  quoteRequestSchema,
  resolveCurrentEffectiveVersion,
  type PricingLineItem,
  type StructureQuoteStatus,
} from "./pricing-engine";

import { validateCommerceVariants, validateVariantAllocations, type CommerceVariant, type VariantAllocations } from "./commerce-variants";
import type { MeasurementPoint } from "./measurement-templates";
import { eligibleMeasurementPoints, freezeMeasurementReference, isFixedMeasurementOption, parseMeasurementSelection, resolvePurchasedMeasurement, type PurchasedMeasurement } from "./measurement-execution";
import { resolvePurchasedWeighing, type PurchasedWeighing } from "./weighing-execution";
import { isVisualModule, resolvePurchasedVisualInspection, type PurchasedVisualInspection } from "./visual-inspection-execution";

export const CART_SUPPORTED_LOCALES = ["en-US", "zh-CN"] as const;
export type CartCommerceLocale = (typeof CART_SUPPORTED_LOCALES)[number];

export const CART_SERVICE_TYPES = ["inspection", "compare", "reference_match"] as const;
export type CartServiceType = (typeof CART_SERVICE_TYPES)[number];

export const CART_PRESETS = ["basic", "standard", "custom"] as const;
export type CartPreset = (typeof CART_PRESETS)[number];

export const CART_SAMPLING_STRATEGIES = [
  "full",
  "per_sku",
  "percentage",
  "designated_samples",
  "random_seeded",
] as const;

export const CART_OVERLAP_MODES = ["allow_overlap", "dedicated_sample"] as const;

const localeEnum = z.enum(CART_SUPPORTED_LOCALES);

export const cartAcknowledgementsSchema = z
  .object({
    terms_accepted: z.boolean().default(false),
    scope_limitations_accepted: z.boolean().default(false),
    storage_policy_accepted: z.boolean().default(false),
    no_aql_certification_accepted: z.boolean().default(false),
  })
  .strict();

export const updateCommerceCartSchema = z
  .object({
    report_locale_set: z.array(localeEnum).min(1).max(2).optional(),
    primary_report_locale: localeEnum.optional(),
    selected_warehouse_id: z.string().uuid().nullable().optional(),
    terms_version_id: z.string().uuid().nullable().optional(),
    acknowledgements: cartAcknowledgementsSchema.optional(),
  })
  .strict();

export const cartModuleCoverageInputSchema = z
  .object({
    module_code: z.string().trim().min(1).max(80),
    coverage_qty: z.number().int().min(1).max(100000),
    overlap_mode: z.enum(CART_OVERLAP_MODES).default("allow_overlap"),
    unit_cents: z.number().int().min(0).default(0),
    subtotal_cents: z.number().int().min(0).default(0),
    pricing_snapshot: z.record(z.string(), z.unknown()).optional(),
  })
  .strict();

export const updateCartServiceGroupSchema = z
  .object({
    service_type: z.enum(CART_SERVICE_TYPES).optional(),
    preset: z.enum(CART_PRESETS).optional(),
    group_label: z.string().trim().min(1).max(160).optional(),
    reference_sample_id: z.string().uuid().nullable().optional(),
    optional_sku_ref: z.string().trim().max(120).nullable().optional(),
    optional_supplier_alias: z.string().trim().max(160).nullable().optional(),
    optional_po_ref: z.string().trim().max(120).nullable().optional(),
    optional_variant_matrix: z.array(z.record(z.string(), z.unknown())).max(200).optional(),
    structure_answers: z.record(z.string(), z.unknown()).optional(),
    expected_inbound_qty: z.number().int().min(1).max(100000).optional(),
    purchased_base_inspection_qty: z.number().int().min(1).max(100000).optional(),
    is_full_batch_inbound: z.boolean().optional(),
    uninspected_custody_policy: z.record(z.string(), z.unknown()).optional(),
    sampling_strategy: z.enum(CART_SAMPLING_STRATEGIES).optional(),
    sampling_plan: z.record(z.string(), z.unknown()).optional(),
    customer_authorized_destructive: z.boolean().optional(),
    archive_new_golden_samples: z.number().int().min(0).max(20).optional(),
    module_coverages: z.array(cartModuleCoverageInputSchema).max(50).optional(),
  })
  .strict();

export const applyModulesBatchSchema = z
  .object({
    source_group_id: z.string().uuid().optional(),
    target_group_ids: z.array(z.string().uuid()).min(1).max(50),
    modules: z.array(cartModuleCoverageInputSchema).min(1).max(30),
    dry_run: z.boolean().default(false),
  })
  .strict();

export const repriceCartSchema = z
  .object({
    require_acks: z.boolean().default(false),
    confirm_price_change: z.boolean().default(false),
    terms_version_id: z.string().uuid().nullable().optional(),
  })
  .strict();

export const addCartFromHistorySchema = z
  .object({
    history_product_id: z.string().uuid(),
    cart_id: z.string().uuid().optional(),
    service_type: z.enum(CART_SERVICE_TYPES).default("inspection"),
    expected_inbound_qty: z.number().int().min(1).max(100000).default(1),
    purchased_base_inspection_qty: z.number().int().min(1).max(100000).optional(),
    is_full_batch_inbound: z.boolean().optional(),
    reuse_modules: z.boolean().default(true),
    reuse_spec_snapshot: z.boolean().default(true),
    reference_sample_id: z.string().uuid().nullable().optional(),
  })
  .strict();

export const cartCheckoutSchema = z
  .object({
    cart_id: z.string().uuid(),
    terms_version_id: z.string().uuid().nullable().optional(),
    report_locale_set: z.array(localeEnum).min(1).max(2).optional(),
    primary_report_locale: localeEnum.optional(),
    acknowledgements: cartAcknowledgementsSchema,
    confirm_price_change: z.boolean().default(false),
  })
  .strict();

export type NormalizedModuleCoverage = {
  module_code: string;
  coverage_qty: number;
  overlap_mode: "allow_overlap" | "dedicated_sample";
  unit_cents: number;
  subtotal_cents: number;
  pricing_snapshot: Record<string, unknown>;
};

export type EligibilityValidationInput = {
  cart_id?: string;
  service_type: CartServiceType;
  catalog_product_type_id: string;
  reference_sample_id?: string | null;
  expected_inbound_qty: number;
  purchased_base_inspection_qty: number;
  is_full_batch_inbound?: boolean;
  optional_variant_matrix?: Array<Record<string, unknown>>;
  structure_answers?: Record<string, unknown>;
  preset?: CartPreset;
  customer_authorized_destructive?: boolean;
  archive_new_golden_samples?: number;
  module_coverages?: Array<z.infer<typeof cartModuleCoverageInputSchema>>;
  pricing_quote_id?: string | null;
  quoted_total_cents?: number | null;
};

export type ValidatedServiceGroupResult = {
  catalog: {
    id: string;
    code: string;
    category_id: string;
    category_slug: string;
    group_code: string;
    name_en: string;
    name_zh: string;
    applicable_module_codes: string[];
  };
  resolved_book_version_id: string;
  resolved_total_cents: number | null;
  manual_quote_required: boolean;
  manual_quote_reasons: string[];
  structure_quote_status: StructureQuoteStatus | null;
  priced_structure?: Array<{ key: string; label_zh: string; label_en: string; answer: boolean }>;
  variants?: CommerceVariant[];
  measurement_execution?: PurchasedMeasurement;
  commercial_videos?: CommercialVideoSlot[];
  weighing_execution?: PurchasedWeighing | null;
  visual_inspections?: PurchasedVisualInspection[];
  variant_module_coverages?: Array<{ module_code: string; option_code: string; allocations: VariantAllocations }>;
  locked_benchmark_version: number | null;
  line_items: PricingLineItem[];
  resolved_coverages: NormalizedModuleCoverage[];
};

function firstRow<T>(res: { rows: T[] }): T | null {
  return res.rows[0] ?? null;
}

export async function assertOrgCommerceActive(db: DB, orgId: string): Promise<void> {
  const row = firstRow(
    await db.query<{ service_restriction_status: string; service_restriction_reason: string | null }>(
      `SELECT service_restriction_status, service_restriction_reason
       FROM customer_b2b_profiles
       WHERE org_id = $1`,
      [orgId],
    ),
  );
  if (row && row.service_restriction_status !== "active") {
    throw new Problem(
      "ACCOUNT_SERVICE_RESTRICTED",
      `Organization commerce access is '${row.service_restriction_status}'${row.service_restriction_reason ? `: ${row.service_restriction_reason}` : "."}`,
      403,
    );
  }
}

export function normalizeReportLocaleSet(
  setInput?: readonly CartCommerceLocale[],
  primaryInput?: CartCommerceLocale,
): { localeSet: CartCommerceLocale[]; primary: CartCommerceLocale } {
  const deduped = Array.from(new Set(setInput && setInput.length > 0 ? setInput : ["en-US"])) as CartCommerceLocale[];
  const primary = primaryInput ?? deduped[0];
  guard(
    deduped.includes(primary),
    "INVALID_REPORT_LOCALE_SET",
    "Primary report locale must be included in report_locale_set.",
    422,
  );
  return { localeSet: deduped, primary };
}

// reference_samples.revision counts references for ONE physical item. The
// independently approved Golden version continues across replacements. Do not
// choose the latest row or promote an orphaned mirror on the strength of JSON.
export const matchingQuoteVersionSql = `(
  SELECT CASE
    WHEN count(*)=1 AND bool_and(
      b.org_id=r.org_id AND b.item_id=r.item_id AND b.category_slug=r.category_slug
      AND r.authorization_snapshot->>'source'='golden_sample_benchmarks'
      AND r.authorization_snapshot->>'benchmark_id'=b.id::text
      AND r.authorization_snapshot->'version'=to_jsonb(b.version)
      AND b.measurement_snapshot->>'item_id'=b.item_id::text
      AND b.measurement_snapshot->>'category_slug'=b.category_slug
      AND b.archived_measurement_spec_hash=r.archived_measurement_spec_hash
      AND b.archived_measurement_spec_hash ~ '^[0-9a-f]{64}$'
      AND b.qa_approved_by=r.qa_approved_by AND b.qa_approved_at IS NOT NULL
      AND b.sealed_at IS NOT NULL AND b.seal_photo_media_id IS NOT NULL
      AND b.state=r.benchmark_state AND (b.state<>'active' OR (
        r.state='active' AND b.custody_contract_id=r.custody_contract_id::text
        AND b.custody_receivable_settled AND b.frozen_reason IS NULL AND b.expires_at>now()))
    ) THEN min(b.version)
    -- Pre-mirror references may have a bare measurement archive. That archive
    -- has no independent custody contract or version lineage to sell.
    WHEN r.archived_measurement_spec_hash IS NULL
      AND r.authorization_snapshot->>'source' IS DISTINCT FROM 'golden_sample_benchmarks'
      AND NOT (r.authorization_snapshot ?| ARRAY['benchmark_id','benchmark_code','version'])
      AND (count(*)=0 OR (count(*)=1 AND bool_and(
        b.org_id=r.org_id AND b.item_id=r.item_id AND b.category_slug=r.category_slug
        AND b.custody_contract_id IS NULL AND b.supersedes_benchmark_id IS NULL
        AND b.state='active' AND b.custody_receivable_settled AND b.frozen_reason IS NULL
        AND b.qa_approved_by IS NOT NULL AND b.qa_approved_by<>b.proposed_by AND b.qa_approved_at IS NOT NULL
        AND b.sealed_by IS NOT NULL AND b.sealed_at>=b.qa_approved_at AND NULLIF(b.seal_code,'') IS NOT NULL
        AND b.archived_measurement_spec_hash ~ '^[0-9a-f]{64}$'
        AND jsonb_typeof(b.measurement_snapshot)='object' AND b.measurement_snapshot<>'{}'::jsonb
        AND (b.expires_at IS NULL OR b.expires_at>now())
        AND NOT (b.measurement_snapshot ? 'item_id')))) THEN r.revision
  END FROM golden_sample_benchmarks b WHERE b.reference_sample_id=r.id
)`;

export function mapReferenceSampleToContract(r: {
  matching_version?: number | null;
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
  parent_order_closed: boolean | null;
}): GoldenBenchmarkContract {
  const snap = r.authorization_snapshot ?? {};
  const resolvedCategorySlug =
    r.category_slug ||
    r.linked_category_slug ||
    r.snap_category_slug ||
    (typeof snap.category_slug === "string" ? snap.category_slug : "") ||
    "";

  // Legacy dispatch/storage flows update reference_samples.state directly without touching benchmark_state;
  // check released/retired/frozen/expired overrides BEFORE benchmark_state so retrieval/expiry always fail closed!
  let mappedState: GoldenBenchmarkState = "sealed";
  if (r.state === "released" || r.benchmark_state === "retrieved") {
    mappedState = "retrieved";
  } else if (r.state === "retired" || r.benchmark_state === "retired") {
    mappedState = "retired";
  } else if (r.state === "frozen" || r.benchmark_state === "frozen") {
    mappedState = "frozen";
  } else if (r.state === "expired" || r.benchmark_state === "expired") {
    mappedState = "expired";
  } else if (r.benchmark_state && (GOLDEN_BENCHMARK_STATES as readonly string[]).includes(r.benchmark_state)) {
    mappedState = r.benchmark_state as GoldenBenchmarkState;
  } else if (r.state === "active") {
    mappedState = "active";
  } else if (r.state === "pending_safe_storage") {
    mappedState = "sealed";
  } else if ((GOLDEN_BENCHMARK_STATES as readonly string[]).includes(r.state)) {
    mappedState = r.state as GoldenBenchmarkState;
  }

  return {
    benchmarkId: r.id,
    version: Number(r.matching_version ?? r.revision),
    orgId: r.org_id,
    itemId: r.item_id,
    categorySlug: resolvedCategorySlug,
    proposedBy: typeof snap.proposed_by === "string" ? snap.proposed_by : r.org_id,
    qaApprovedBy: r.qa_approved_by ?? (typeof snap.qa_approved_by === "string" ? snap.qa_approved_by : null),
    state: mappedState,
    custodyContractId: r.custody_contract_id ?? null,
    // Fail-closed: sealed/archived NEVER implies custody receivable settled!
    custodyReceivableSettled: Boolean(r.custody_receivable_settled),
    expiresAt: r.expires_at ? new Date(r.expires_at).toISOString() : null,
    frozenReason: r.frozen_reason ?? null,
    reservedCallsCount: 0,
    archivedMeasurementSpecHash:
      r.archived_measurement_spec_hash ??
      (typeof snap.spec_hash === "string" ? snap.spec_hash : `legacy-rev-${r.revision ?? 1}`),
    parentOrderClosed: Boolean(r.parent_order_closed),
  };
}

// Preserve the existing ownership, availability and payment error precedence.
// A fallback local revision is for the ineligible list only, never a quote.
export function assertCartBenchmarkCallable(
  row: Parameters<typeof mapReferenceSampleToContract>[0] & { matching_version: number | null },
  orgId: string, category: string, now?: Date,
) {
  const checked = assertBenchmarkCallableForMatching(mapReferenceSampleToContract(row), orgId, category, now);
  guard(row.matching_version !== null && checked.lockedVersion === row.matching_version && checked.lockedVersion > 0,
    "BENCHMARK_VERSION_CHANGED", "Verify the approved Golden Sample version before matching.", 409);
  return checked;
}

function assertCompareSizeMismatchConfirmed(
  serviceType: CartServiceType,
  variantMatrix?: Array<Record<string, unknown>>,
  structureAnswers?: Record<string, unknown>,
) {
  if (serviceType !== "compare" || !Array.isArray(variantMatrix) || variantMatrix.length === 0) return;
  const distinctSizes = new Set<string>();
  for (const row of variantMatrix) {
    const raw = String(row.size ?? row.size_label ?? "").trim().toLowerCase();
    if (raw) distinctSizes.add(raw);
  }
  if (distinctSizes.size > 1 && structureAnswers?.size_mismatch_confirmed !== true) {
    throw new Problem(
      "COMPARE_SIZE_MISMATCH_UNCONFIRMED",
      "Comparing samples of differing sizes requires explicit comparability confirmation.",
      422,
    );
  }
}

async function assertCategoryServiceTemplateAndCapabilitiesReady(
  db: DB,
  categoryId: string,
  categorySlug: string,
  serviceType: CartServiceType,
) {
  const tplRows = (
    await db.query<{
      id: string;
      has_caps: boolean;
      all_caps_valid: boolean;
    }>(
      `SELECT tv.id,
              EXISTS(SELECT 1 FROM template_capabilities tc WHERE tc.template_version_id = tv.id) AS has_caps,
              NOT EXISTS(
                SELECT 1
                FROM template_capabilities tc
                JOIN capabilities cap ON cap.id = tc.capability_id
                WHERE tc.template_version_id = tv.id
                  AND (cap.approved_by IS NULL OR cap.revoked_at IS NOT NULL)
              ) AS all_caps_valid
       FROM template_versions tv
       JOIN service_types st ON st.id = tv.service_type_id
       WHERE tv.category_id = $1 AND st.code = $2 AND tv.state = 'PUBLISHED'`,
      [categoryId, serviceType],
    )
  ).rows;

  guard(
    tplRows.length > 0,
    "TEMPLATE_NOT_APPROVED",
    `No approved & published template exists for category '${categorySlug}' and service '${serviceType}'.`,
    422,
  );
  guard(
    tplRows.some((r) => r.has_caps && r.all_caps_valid),
    "CAPABILITY_NOT_READY",
    `Required capability for category '${categorySlug}' (${serviceType}) is unapproved or revoked.`,
    422,
  );
}

/**
 * Single authoritative gatekeeper (Gates 1-5 + TASK-228A Golden Sample contract)
 * shared across cart creation, editing, duplication, batch apply, repricing, history reuse & freezing.
 */
export async function validateServiceGroupEligibility(
  db: DB,
  orgId: string,
  input: EligibilityValidationInput,
): Promise<ValidatedServiceGroupResult> {
  await assertOrgCommerceActive(db, orgId);

  guard(
    input.purchased_base_inspection_qty <= input.expected_inbound_qty,
    "INVALID_COVERAGE_QUANTITY",
    "purchased_base_inspection_qty cannot exceed expected_inbound_qty.",
    422,
  );
  const isFullBatchInbound =
    input.is_full_batch_inbound ?? input.expected_inbound_qty > input.purchased_base_inspection_qty;
  if (input.expected_inbound_qty > input.purchased_base_inspection_qty) {
    guard(
      isFullBatchInbound,
      "FULL_BATCH_DECLARATION_REQUIRED",
      "When expected_inbound_qty exceeds purchased_base_inspection_qty, is_full_batch_inbound must be true.",
      422,
    );
  }

  // Gate 1: Category & standard catalog product type
  const ptRow = firstRow(
    await db.query<{
      id: string;
      code: string;
      category_id: string;
      category_slug: string;
      category_status: string;
      group_code: string;
      name_en: string;
      name_zh: string;
      status: string;
      public_sellable: boolean;
      capability_status: string;
      applicable_module_codes: string[];
    }>(
      `SELECT pt.id, pt.code, c.id AS category_id, c.slug AS category_slug, c.status AS category_status,
              pt.group_code, pt.name_en, pt.name_zh, pt.status, pt.public_sellable,
              pt.capability_status, pt.applicable_module_codes
       FROM catalog_product_types pt
       JOIN categories c ON c.slug = pt.category_slug
       WHERE pt.id = $1`,
      [input.catalog_product_type_id],
    ),
  );
  guard(ptRow, "CATALOG_PRODUCT_NOT_FOUND", "Standard catalog product type not found.", 404);
  guard(
    ptRow.category_status.toUpperCase() === "ACTIVE" &&
      ptRow.status === "published" &&
      ptRow.public_sellable === true,
    "CATEGORY_NOT_ACTIVE",
    `Category '${ptRow.category_slug}' / product type '${ptRow.code}' is not active or published for purchase.`,
    422,
  );
  guard(
    ptRow.capability_status === "ready",
    "CAPABILITY_NOT_READY",
    `Warehouse capability status for '${ptRow.code}' is '${ptRow.capability_status}' (must be 'ready').`,
    422,
  );

  // Gate 2: Published Category + Service Template & Approved/Non-Revoked Capabilities
  await assertCategoryServiceTemplateAndCapabilitiesReady(
    db,
    ptRow.category_id,
    ptRow.category_slug,
    input.service_type,
  );

  // Gate 3: Approved Modules, Module Capabilities & Measurement Template (T02 / AT-22)
  const rawCoverages = input.module_coverages ?? [];
  for (const cov of rawCoverages) {
    guard(
      cov.subtotal_cents === cov.coverage_qty * cov.unit_cents,
      "INVALID_COVERAGE_SUBTOTAL",
      `Module ${cov.module_code} subtotal_cents must equal coverage_qty * unit_cents.`,
      422,
    );
  }

  const requestedNonBase = rawCoverages.filter((c) => c.module_code !== "M01");
  const allRequestedCodes = Array.from(new Set(["M01", ...requestedNonBase.map((c) => c.module_code)]));
  const modRows = (
    await db.query<{
      code: string;
      status: string;
      requires_capability_codes: string[];
    }>(
      `SELECT code, status, requires_capability_codes
       FROM inspection_modules
       WHERE code = ANY($1::text[])`,
      [allRequestedCodes],
    )
  ).rows;
  const modMap = new Map(modRows.map((m) => [m.code, m]));

  for (const code of allRequestedCodes) {
    const mod = modMap.get(code);
    guard(
      mod && mod.status === "published",
      "MODULE_NOT_APPROVED",
      `Inspection module '${code}' is missing or not approved for public ordering.`,
      422,
    );
    const reqCaps = Array.isArray(mod.requires_capability_codes) ? mod.requires_capability_codes : [];
    if (reqCaps.length > 0) {
      const capRows = (
        await db.query<{ code: string; approved_by: string | null; revoked_at: string | null }>(
          `SELECT code, approved_by, revoked_at
           FROM capabilities
           WHERE code = ANY($1::text[])`,
          [reqCaps],
        )
      ).rows;
      const capMap = new Map(capRows.map((c) => [c.code, c]));
      for (const reqCap of reqCaps) {
        const cap = capMap.get(reqCap);
        guard(
          cap && Boolean(cap.approved_by) && !cap.revoked_at,
          "CAPABILITY_NOT_READY",
          `Required capability '${reqCap}' for module '${code}' is unapproved, missing, or revoked.`,
          422,
        );
      }
    }
  }

  if (requestedNonBase.some((c) => c.module_code === "M02")) {
    const mtRow = firstRow(
      await db.query<{ id: string }>(
        `SELECT id
         FROM measurement_templates
         WHERE status = 'published'
           AND latest_published_version_id IS NOT NULL
           AND ($1 = ANY(applicable_product_type_codes) OR $2 = ANY(applicable_group_codes))
         LIMIT 1`,
        [ptRow.code, ptRow.group_code],
      ),
    );
    guard(
      mtRow,
      "TEMPLATE_NOT_APPROVED",
      `Measurement module (M02) requires an approved & published measurement template for '${ptRow.code}'.`,
      422,
    );
  }

  // Gate 4: TASK-228A Golden Sample Validity Contract (fails closed for unpaid/sealed/frozen/expired/cross-tenant)
  let lockedBenchmarkVersion: number | null = null;
  if (input.reference_sample_id && input.service_type !== "reference_match") {
    const ownedRef = firstRow(
      await db.query<{ id: string }>(`SELECT id FROM reference_samples WHERE id = $1 AND org_id = $2`, [
        input.reference_sample_id,
        orgId,
      ]),
    );
    guard(
      ownedRef,
      "CROSS_TENANT_FORBIDDEN",
      "Referenced Golden Sample does not belong to this customer organization.",
      403,
    );
  }
  if (input.service_type === "reference_match") {
    guard(
      Boolean(input.reference_sample_id),
      "REFERENCE_SAMPLE_REQUIRED",
      "Golden Sample Matching requires selecting an active, paid, non-expired Golden Sample benchmark.",
      422,
    );
    const refRow = firstRow(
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
         WHERE r.id = $1`,
        [input.reference_sample_id],
      ),
    );
    guard(refRow, "REFERENCE_SAMPLE_NOT_FOUND", "Referenced Golden Sample benchmark not found.", 404);
    const check = assertCartBenchmarkCallable(refRow, orgId, ptRow.category_slug);
    lockedBenchmarkVersion = check.lockedVersion;
  }

  // T05: Differing sizes in compare service require explicit confirmation without mandating size matrix
  const variants = validateCommerceVariants(input.optional_variant_matrix, input.purchased_base_inspection_qty);
  assertCompareSizeMismatchConfirmed(input.service_type, input.optional_variant_matrix, input.structure_answers);

  // Gate 5: Effective Published Pricing Book & Authoritative Quote Calculation (Zero L1-L5 leakage!)
  const effectiveVer = await resolveCurrentEffectiveVersion(db);
  guard(
    effectiveVer,
    "PRICING_UNAVAILABLE",
    "No approved pricing book version is currently effective for self-serve checkout.",
    422,
  );
  const catalogCtx = await loadCatalogPricingContext(db, ptRow.code);
  const rawSnap = (effectiveVer.effective_snapshot ?? {}) as Record<string, any>;
  const structural = assessStructureQuote(rawSnap, {
    code: catalogCtx.product_type_code, quote_mode: catalogCtx.quote_mode, structural_options: catalogCtx.structural_options,
  }, input.structure_answers);
  const structureAnswers = Object.fromEntries(structural.questions.flatMap(({ key }) => {
    const answer = input.structure_answers?.[key];
    return typeof answer === "boolean" ? [[key, answer]] : [];
  }));
  // Per-group subtotal uses order_fixed_fee_cents=0 & minimum_order_cents=0 so fixed/min fees apply ONCE at checkout!
  const perGroupBook: Record<string, any> = {
    ...rawSnap,
    order_fixed_fee_cents: 0,
    minimum_order_cents: 0,
    discount_rules: [],
  };
  const modDefs = (perGroupBook.module_rates ?? {}) as Record<
    string,
    { default_option?: string; billing_unit?: string; options?: Record<string, { billing_unit?: string; functional_test_minimum_cycles?: number; video_spec?: unknown }> }
  >;

  let commercialVideos: CommercialVideoSlot[] | undefined;
  const video = rawCoverages.find(coverage => coverage.module_code === "M10");
  if (video) {
    const videoOption = String(video.pricing_snapshot?.option_code ?? modDefs.M10?.default_option ?? "");
    const spec = commercialVideoSpecSchema.safeParse(modDefs.M10?.options?.[videoOption]?.video_spec);
    const receiving = spec.success && input.cart_id && input.service_type === "inspection" && !input.pricing_quote_id
      ? await resolveVideoReceivingRoute(db, input.cart_id, orgId) : null;
    const route = receiving && spec.success ? qualifyVideoRoute(receiving, ptRow.group_code, spec.data,
      await verifiedVideoStations(db, ptRow.group_code, receiving.warehouse_id)) : null;
    if (spec.success && route) {
      guard(video.overlap_mode === "allow_overlap" && video.pricing_snapshot?.coverage_mode !== "percentage" &&
        video.pricing_snapshot?.variant_allocations === undefined, "COMMERCIAL_VIDEO_SCOPE_INVALID",
      "Buy video by clip count for a standard inspection.", 422);
      commercialVideos = freezeCommercialVideos(spec.data, video.coverage_qty, video.pricing_snapshot?.video_requests, route);
    }
  }

  const scopedCoverages: NonNullable<ValidatedServiceGroupResult["variant_module_coverages"]> = [];
  const dedicatedByVariant = new Map<string, number>();
  let dedicatedCount = 0;
  let measurementExecution: PurchasedMeasurement | undefined;
  for (const cov of rawCoverages) {
    const modDef = modDefs[cov.module_code];
    const reqOpt = typeof cov.pricing_snapshot?.option_code === "string" ? cov.pricing_snapshot.option_code : modDef?.default_option;
    const optUnit = reqOpt ? modDef?.options?.[reqOpt]?.billing_unit : undefined;
    const effUnit = optUnit ?? modDef?.billing_unit ?? "per_piece";
    const perUnit = effUnit === "per_piece" || effUnit === "per_set";
    if (cov.module_code === "M06" && effUnit === "per_test_group") {
      guard(cov.pricing_snapshot?.coverage_mode !== "percentage" && cov.overlap_mode === "allow_overlap",
        "INVALID_COVERAGE", "Functional test groups use an exact group count and may share an inspected item.", 422);
    }
    if (cov.module_code === "M08" && effUnit === "per_carton") {
      guard(cov.pricing_snapshot?.coverage_mode !== "percentage" && cov.overlap_mode === "allow_overlap",
        "INVALID_COVERAGE", "Outer cartons use an exact carton count without product sample allocation.", 422);
    }
    if (cov.module_code === "M09") {
      guard(input.service_type === "inspection" && cov.pricing_snapshot?.coverage_mode !== "percentage" &&
        cov.overlap_mode === "allow_overlap" && cov.pricing_snapshot?.variant_allocations === undefined,
        "COMMERCIAL_PHOTO_SCOPE_INVALID", "Purchase photography by exact pack or photo count for a standard inspection.", 422);
    }
    if (cov.pricing_snapshot?.variant_allocations !== undefined) {
      const allocations = validateVariantAllocations(cov.pricing_snapshot.variant_allocations, variants, cov.coverage_qty,
        Boolean(perUnit && reqOpt && cov.module_code !== "M01" && input.service_type === "inspection" &&
          cov.pricing_snapshot.coverage_mode !== "percentage" && !input.pricing_quote_id));
      scopedCoverages.push({ module_code: cov.module_code, option_code: reqOpt!, allocations });
      if (cov.overlap_mode === "dedicated_sample") {
        for (const [id, qty] of Object.entries(allocations)) {
          dedicatedByVariant.set(id, (dedicatedByVariant.get(id) ?? 0) + qty);
        }
      }
    }
    if (cov.module_code === "M01") continue;
    if (perUnit) {
      guard(
        cov.coverage_qty <= input.expected_inbound_qty,
        "MODULE_COVERAGE_EXCEEDS_INBOUND",
        `Module ${cov.module_code} coverage_qty (${cov.coverage_qty}) cannot exceed expected_inbound_qty (${input.expected_inbound_qty}).`,
        422,
      );
      if (cov.overlap_mode === "dedicated_sample") dedicatedCount += cov.coverage_qty;
    }
  }
  if (scopedCoverages.length) {
    guard(dedicatedCount <= input.purchased_base_inspection_qty &&
      variants.every(variant => (dedicatedByVariant.get(variant.variant_id) ?? 0) <= variant.inspection_qty),
    "INVALID_VARIANT_ALLOCATION", "There are too few distinct units for the dedicated add-ons.", 422);
  }

  let resolvedBookVersionId = effectiveVer.version_id;
  let resolvedTotalCents: number | null = null;
  let manualQuoteRequired = false;
  let manualQuoteReasons: string[] = [];
  let lineItems: PricingLineItem[] = [];
  const resolvedCoverages: NormalizedModuleCoverage[] = [];

  if (input.pricing_quote_id) {
    guard(!structural.status || structural.status === "eligible", "MANUAL_QUOTE_REQUIRED",
      "The product construction must qualify for online pricing.", 422);
    const pqRow = firstRow(
      await db.query<{
        id: string;
        org_id: string | null;
        book_version_id: string;
        quote_kind: string;
        service_type: string;
        status: string;
        manual_quote_required: boolean;
        request_payload: Record<string, unknown>;
        line_items: Array<Record<string, any>>;
        total_cents: number;
        expires_at: string | null;
      }>(
        `SELECT id, org_id, book_version_id, quote_kind, service_type, status,
                manual_quote_required, request_payload, line_items, total_cents, expires_at
         FROM pricing_quotes
         WHERE id = $1`,
        [input.pricing_quote_id],
      ),
    );
    guard(
      pqRow && pqRow.org_id === orgId,
      "CROSS_TENANT_FORBIDDEN",
      "Referenced pricing quote does not belong to this customer organization.",
      403,
    );
    guard(
      pqRow.quote_kind !== "simulation",
      "INVALID_QUOTE_KIND",
      "Simulation pricing quotes cannot be attached to a commerce service group.",
      422,
    );
    guard(
      pqRow.status === "open" || pqRow.status === "locked",
      "QUOTE_STATUS_INVALID",
      `Referenced pricing quote status '${pqRow.status}' cannot be used.`,
      409,
    );
    guard(
      !pqRow.expires_at || new Date(pqRow.expires_at).getTime() > Date.now(),
      "QUOTE_EXPIRED",
      "Referenced pricing quote has expired.",
      409,
    );
    guard(
      !pqRow.manual_quote_required,
      "MANUAL_QUOTE_REQUIRED",
      "A quote requiring manual staff pricing review cannot be auto-attached as a self-serve price.",
      422,
    );
    const rp = (pqRow.request_payload ?? {}) as Record<string, unknown>;
    const quotedStructure = rp.structure_answers as Record<string, unknown> | undefined;
    guard(
      pqRow.service_type === input.service_type &&
        rp.product_type_code === ptRow.code &&
        Number(rp.base_qty) === input.purchased_base_inspection_qty &&
        Number(rp.archive_new_golden_samples ?? 0) === Number(input.archive_new_golden_samples ?? 0) &&
        Boolean(rp.customer_authorized_destructive ?? false) === Boolean(input.customer_authorized_destructive ?? false) &&
        structural.questions.every(({ key }) => quotedStructure?.[key] === structureAnswers[key]),
      "QUOTE_SCOPE_MISMATCH",
      "Referenced pricing quote scope, quantity, archival count, or destructive authorization does not match this service group.",
      409,
    );
    if (input.service_type === "reference_match") {
      const qRefs = Array.isArray(rp.golden_sample_ids) ? rp.golden_sample_ids.map(String) : [];
      guard(
        Boolean(input.reference_sample_id) && qRefs.includes(String(input.reference_sample_id)),
        "QUOTE_SCOPE_MISMATCH",
        "Referenced pricing quote golden sample ID does not match this service group.",
        409,
      );
    }
    const quoteLines = Array.isArray(pqRow.line_items) ? (pqRow.line_items as PricingLineItem[]) : [];
    const quoteModMap = new Map<string, number>();
    const rawMods = Array.isArray(rp.modules) ? (rp.modules as Array<Record<string, unknown>>) : [];
    const quotedPoints = parseMeasurementSelection(rawMods.find(mod => mod.module_code === "M02")?.measurement_selection);
    const requestedPoints = parseMeasurementSelection(rawCoverages.find(mod => mod.module_code === "M02")?.pricing_snapshot?.measurement_selection);
    guard(JSON.stringify(quotedPoints) === JSON.stringify(requestedPoints), "QUOTE_SCOPE_MISMATCH",
      "The selected measurement points or version differ from the original quote.", 409);
    for (const rm of rawMods) {
      const code = String(rm.module_code ?? "");
      if (!code || code === "M01") continue;
      const opt = String(rm.option_code ?? modDefs[code]?.default_option ?? "standard");
      const extraPts = Number(rm.extra_points ?? 0);
      const matchedLine = quoteLines.find((li) => li.module_code === code && li.option_code === opt);
      const qty = Number(matchedLine?.quantity ?? rm.coverage_qty ?? 0);
      const k = `${code}:${opt}:${extraPts}`;
      quoteModMap.set(k, (quoteModMap.get(k) ?? 0) + qty);
    }
    const reqModMap = new Map<string, number>();
    for (const cov of rawCoverages) {
      if (cov.module_code === "M01") continue;
      const snap = cov.pricing_snapshot ?? {};
      const opt = typeof snap.option_code === "string" ? snap.option_code : (modDefs[cov.module_code]?.default_option ?? "standard");
      const extraPts = typeof snap.extra_points === "number" ? snap.extra_points : 0;
      const k = `${cov.module_code}:${opt}:${extraPts}`;
      reqModMap.set(k, (reqModMap.get(k) ?? 0) + cov.coverage_qty);
    }
    const modMismatch =
      quoteModMap.size !== reqModMap.size ||
      Array.from(reqModMap.entries()).some(([k, qty]) => quoteModMap.get(k) !== qty);
    guard(
      !modMismatch,
      "QUOTE_SCOPE_MISMATCH",
      "Referenced pricing quote module options or coverages do not match this service group.",
      409,
    );
    if (input.quoted_total_cents !== undefined && input.quoted_total_cents !== null) {
      guard(
        input.quoted_total_cents === Number(pqRow.total_cents),
        "AMOUNT_MISMATCH",
        "Client quoted_total_cents does not match authoritative pricing quote.",
        409,
      );
    }
    resolvedBookVersionId = pqRow.book_version_id;
    resolvedTotalCents = Number(pqRow.total_cents);
    lineItems = quoteLines;
    for (const cov of rawCoverages) {
      const reqOpt = typeof cov.pricing_snapshot?.option_code === "string" ? cov.pricing_snapshot.option_code : null;
      const li = quoteLines.find(
        (item) =>
          item.module_code === cov.module_code &&
          (reqOpt ? item.option_code === reqOpt : item.option_code !== "extra_point"),
      );
      const unitCents = li
        ? Number(li.quantity) === cov.coverage_qty
          ? Number(li.unit_cents)
          : Math.floor(Number(li.amount_cents) / cov.coverage_qty)
        : 0;
      resolvedCoverages.push({
        module_code: cov.module_code,
        coverage_qty: cov.coverage_qty,
        overlap_mode: cov.overlap_mode,
        unit_cents: unitCents,
        subtotal_cents: unitCents * cov.coverage_qty,
        pricing_snapshot: {
          ...(cov.pricing_snapshot ?? {}),
          pricing_quote_id: pqRow.id,
          book_version_id: pqRow.book_version_id,
          ...(li ? { option_code: li.option_code, source_rule: li.source_rule, server_amount_cents: li.amount_cents } : {}),
        },
      });
    }
  } else {
    const calcModules = requestedNonBase.map((cov) => {
      const snap = cov.pricing_snapshot ?? {};
      const requestedOpt = typeof snap.option_code === "string" ? snap.option_code : undefined;
      const optionCode = requestedOpt ?? modDefs[cov.module_code]?.default_option;
      const covMode = snap.coverage_mode === "percentage" ? ("percentage" as const) : ("exact_count" as const);
      const covPct = typeof snap.coverage_pct === "number" ? snap.coverage_pct : undefined;
      const extraPoints = typeof snap.extra_points === "number" ? snap.extra_points : undefined;
      return {
        module_code: cov.module_code,
        ...(optionCode ? { option_code: optionCode } : {}),
        coverage_mode: covMode,
        ...(covMode === "percentage" ? { coverage_pct: covPct } : { coverage_qty: cov.coverage_qty }),
        ...(extraPoints ? { extra_points: extraPoints } : {}),
        ...(snap.measurement_selection !== undefined ? { measurement_selection: parseMeasurementSelection(snap.measurement_selection) } : {}),
      };
    });

    const calc = calculateUnifiedQuote(
      perGroupBook,
      catalogCtx,
      quoteRequestSchema.parse({
        service_type: input.service_type,
        product_type_code: ptRow.code,
        base_qty: input.purchased_base_inspection_qty,
        structure_answers: structureAnswers,
        org_id: orgId,
        modules: calcModules,
        golden_sample_ids: input.reference_sample_id ? [input.reference_sample_id] : [],
        archive_new_golden_samples: input.archive_new_golden_samples ?? 0,
        customer_authorized_destructive: input.customer_authorized_destructive ?? false,
        quote_kind: "formal",
        allow_unpublished_catalog_in_sim: false,
        promo_codes: [],
      }),
      { callerIsStaff: false, commercialVideoReady: Boolean(commercialVideos) },
    );

    lineItems = calc.line_items;
    manualQuoteRequired = calc.manual_quote_required;
    manualQuoteReasons = calc.manual_quote_reasons;

    if (!calc.manual_quote_required) {
      if (input.quoted_total_cents !== undefined && input.quoted_total_cents !== null) {
        guard(
          input.quoted_total_cents === calc.total_cents,
          "AMOUNT_MISMATCH",
          "Client quoted_total_cents does not match server pricing calculation.",
          409,
        );
      }
      resolvedTotalCents = calc.total_cents;
    }

    for (const cov of rawCoverages) {
      const reqOpt = typeof cov.pricing_snapshot?.option_code === "string" ? cov.pricing_snapshot.option_code : null;
      const li = calc.line_items.find(
        (item) =>
          item.module_code === cov.module_code &&
          (reqOpt ? item.option_code === reqOpt : item.option_code !== "extra_point"),
      );
      if (li) {
        const finalQty =
          cov.pricing_snapshot?.coverage_mode === "percentage"
            ? Math.min(input.purchased_base_inspection_qty, Math.max(1, li.quantity))
            : cov.coverage_qty;
        const unitCents = li.quantity === finalQty ? li.unit_cents : Math.floor(li.amount_cents / finalQty);
        resolvedCoverages.push({
          module_code: cov.module_code,
          coverage_qty: finalQty,
          overlap_mode: cov.overlap_mode,
          unit_cents: unitCents,
          subtotal_cents: unitCents * finalQty,
          pricing_snapshot: {
            ...(cov.pricing_snapshot ?? {}),
            book_version_id: effectiveVer.version_id,
            option_code: li.option_code,
            source_rule: li.source_rule,
            server_amount_cents: li.amount_cents,
          },
        });
      } else {
        resolvedCoverages.push({
          module_code: cov.module_code,
          coverage_qty: cov.coverage_qty,
          overlap_mode: cov.overlap_mode,
          unit_cents: 0,
          subtotal_cents: 0,
          pricing_snapshot: { ...(cov.pricing_snapshot ?? {}), book_version_id: effectiveVer.version_id },
        });
      }
    }
  }

  guard(!video || commercialVideos || manualQuoteRequired, "COMMERCIAL_VIDEO_STATION_REQUIRED",
    "The requested video tier requires a verified camera in the receiving warehouse.", 422);
  if (commercialVideos && !manualQuoteRequired && resolvedTotalCents !== null) {
    const videoPrice = lineItems.find(item => item.module_code === "M10");
    const coverage = resolvedCoverages.find(item => item.module_code === "M10");
    guard(videoPrice?.billing_unit === "per_video_duration_tier" && videoPrice.quantity === commercialVideos.length && coverage,
      "COMMERCIAL_VIDEO_SCOPE_INVALID", "The priced clip count does not match the approved capture scope.", 422);
    coverage.pricing_snapshot.commercial_video_spec = commercialVideos.map(({ demonstration: _, ...spec }) => spec);
  }

  const measured = resolvedCoverages.find(coverage => coverage.module_code === "M02");
  if (measured && !manualQuoteRequired && resolvedTotalCents !== null) {
    const option = measured.pricing_snapshot.option_code;
    const extra = measured.pricing_snapshot.extra_points ?? 0;
    guard(isFixedMeasurementOption(option) && typeof extra === "number", "MEASUREMENT_SCOPE_UNAVAILABLE",
      "Choose an executable fixed measurement tier and specify any extra points on that tier.", 422);
    const priced = lineItems.find(item => item.module_code === "M02" && item.option_code === option);
    const additional = lineItems.find(item => item.module_code === "M02" && item.option_code === "extra_point");
    guard(priced?.quantity === measured.coverage_qty &&
      (additional?.quantity ?? 0) === extra * measured.coverage_qty, "MEASUREMENT_SCOPE_UNAVAILABLE",
      "The priced item count and extra measurement points must match the inspection scope.", 422);
    guard(input.service_type === "inspection" || measured.coverage_qty === input.purchased_base_inspection_qty,
      "MEASUREMENT_SCOPE_UNAVAILABLE", "Use the same measurement points for every new item in the comparison or reference match.", 422);
    measurementExecution = await resolvePurchasedMeasurement(db, ptRow.code, option, extra, measured.pricing_snapshot.measurement_selection);
    measured.pricing_snapshot.measurement_template_version_id = measurementExecution.template_version_id;
    // Unit and subtotal are per physical item. Preserve both official price lines, without losing extra-point charges.
    if (additional) {
      measured.unit_cents = priced.unit_cents + extra * additional.unit_cents;
      measured.subtotal_cents = priced.amount_cents + additional.amount_cents;
      measured.pricing_snapshot.server_amount_cents = measured.subtotal_cents;
    }
    if (input.service_type === "reference_match" && input.reference_sample_id) {
      measurementExecution.reference = await freezeMeasurementReference(db,orgId,input.reference_sample_id,measurementExecution);
      measured.pricing_snapshot.measurement_reference_id = measurementExecution.reference.benchmark_id;
    }
  }

  const photoCoverage = resolvedCoverages.find(coverage => coverage.module_code === "M09");
  if (photoCoverage?.pricing_snapshot.photo_requests !== undefined) {
    const price = lineItems.find(item => item.module_code === "M09");
    if (price) freezeCommercialPhotos(price.option_code, price.billing_unit, price.quantity, photoCoverage.pricing_snapshot.photo_requests);
  }

  let weighingExecution: PurchasedWeighing | null | undefined;
  const visualInspections: PurchasedVisualInspection[] = [];
  if (input.service_type === "inspection") weighingExecution = null;
  if (!manualQuoteRequired && resolvedTotalCents !== null) {
    const purchased = resolvedCoverages.find(coverage => coverage.module_code === "M05");
    if (purchased) {
      weighingExecution = await resolvePurchasedWeighing(db, String(purchased.pricing_snapshot.option_code ?? ""),
        ptRow.group_code, input.customer_authorized_destructive === true);
      purchased.pricing_snapshot.weighing_check_version = weighingExecution.knowledge_check_version;
    }
    for (const coverage of resolvedCoverages) {
      if (!isVisualModule(coverage.module_code)) continue;
      const option = coverage.pricing_snapshot.option_code;
      const priced = lineItems.find(item => item.module_code === coverage.module_code && item.option_code === option);
      guard(priced, "VISUAL_SCOPE_UNAVAILABLE", "The purchased procedure has no corresponding approved pricing line.", 422);
      guard(input.service_type === "inspection" || !["per_test_group","per_carton"].includes(priced.billing_unit),
        "MANUAL_QUOTE_REQUIRED", "Group or carton counts require a separate inspection scope for comparison and sample matching.",422);
      const procedure = await resolvePurchasedVisualInspection(db, coverage.module_code, option, ptRow.group_code, {
        unit: priced.billing_unit, quantity: priced.quantity,
        minimumCycles: modDefs[coverage.module_code]?.options?.[String(option)]?.functional_test_minimum_cycles,
      });
      visualInspections.push(procedure);
      coverage.pricing_snapshot.visual_check_versions = procedure.checks.flatMap(check =>
        check.additional_method ? [check.knowledge_check_version, check.additional_method.knowledge_check_version] : [check.knowledge_check_version]);
      if (procedure.studio_light_description) coverage.pricing_snapshot.studio_light_description = procedure.studio_light_description;
      if (procedure.billing_unit) coverage.pricing_snapshot.procedure_billing_unit = procedure.billing_unit;
      if (procedure.billing_unit === "per_test_group") coverage.pricing_snapshot.functional_test_minimum_cycles = procedure.checks[0]?.minimum_cycles;
    }
  }

  return {
    catalog: {
      id: ptRow.id,
      code: ptRow.code,
      category_id: ptRow.category_id,
      category_slug: ptRow.category_slug,
      group_code: ptRow.group_code,
      name_en: ptRow.name_en,
      name_zh: ptRow.name_zh,
      applicable_module_codes: Array.isArray(ptRow.applicable_module_codes) ? ptRow.applicable_module_codes : [],
    },
    resolved_book_version_id: resolvedBookVersionId,
    resolved_total_cents: resolvedTotalCents,
    manual_quote_required: manualQuoteRequired,
    manual_quote_reasons: manualQuoteReasons,
    structure_quote_status: structural.status,
    ...(variants.length ? { variants } : {}),
    ...(measurementExecution ? { measurement_execution: measurementExecution } : {}),
    ...(commercialVideos ? { commercial_videos: commercialVideos } : {}),
    ...(weighingExecution !== undefined ? { weighing_execution: weighingExecution } : {}),
    ...(visualInspections.length ? { visual_inspections: visualInspections } : {}),
    ...(scopedCoverages.length ? { variant_module_coverages: scopedCoverages } : {}),
    ...(structural.status === "eligible" ? {
      priced_structure: structural.questions.map(({ key, label_zh, label_en }) =>
        ({ key, label_zh, label_en, answer: structureAnswers[key] })),
    } : {}),
    locked_benchmark_version: lockedBenchmarkVersion,
    line_items: lineItems,
    resolved_coverages: resolvedCoverages,
  };
}

// ============================================================================
// Customer Commerce Catalog & Eligible Golden Samples Projections (PAGE-C24)
// ============================================================================

export async function getCustomerCommerceCatalog(db: DB, actor: Actor) {
  organization(actor);
  const pricingProjection = await getPublicPublishedPricingProjection(db);
  const effectiveVer = await resolveCurrentEffectiveVersion(db);
  const rawSnap = (effectiveVer?.effective_snapshot ?? {}) as Record<string, any>;

  const categories = (
    await db.query<{ id: string; slug: string; labels: Record<string, string>; status: string }>(
      `SELECT id, slug, labels, status FROM categories ORDER BY slug ASC`,
    )
  ).rows;

  const tplRows = (
    await db.query<{
      category_id: string;
      service_type: string;
      has_caps: boolean;
      all_caps_valid: boolean;
    }>(
      `SELECT tv.category_id,
              st.code AS service_type,
              EXISTS(SELECT 1 FROM template_capabilities tc WHERE tc.template_version_id = tv.id) AS has_caps,
              NOT EXISTS(
                SELECT 1
                FROM template_capabilities tc
                JOIN capabilities cap ON cap.id = tc.capability_id
                WHERE tc.template_version_id = tv.id
                  AND (cap.approved_by IS NULL OR cap.revoked_at IS NOT NULL)
              ) AS all_caps_valid
       FROM template_versions tv
       JOIN service_types st ON st.id = tv.service_type_id
       WHERE tv.state = 'PUBLISHED'`,
    )
  ).rows;

  const approvedServicesByCategory = new Map<string, Set<CartServiceType>>();
  for (const r of tplRows) {
    if (r.has_caps && r.all_caps_valid && (CART_SERVICE_TYPES as readonly string[]).includes(r.service_type)) {
      const set = approvedServicesByCategory.get(r.category_id) ?? new Set<CartServiceType>();
      set.add(r.service_type as CartServiceType);
      approvedServicesByCategory.set(r.category_id, set);
    }
  }

  const validCapabilities = new Set(
    (
      await db.query<{ code: string }>(
        `SELECT code FROM capabilities WHERE approved_by IS NOT NULL AND revoked_at IS NULL`,
      )
    ).rows.map((r) => r.code),
  );

  const publishedMt = (
    await db.query<{ template_version_id: string; product_codes: string[]; points: MeasurementPoint[] }>(
      `SELECT v.id AS template_version_id, v.effective_snapshot->'applicable_product_type_codes' AS product_codes,
              v.effective_snapshot->'points' AS points
         FROM measurement_templates t JOIN measurement_template_versions v ON v.id=t.latest_published_version_id
        WHERE t.status='published' AND v.state='PUBLISHED'
        ORDER BY (t.parent_template_id IS NOT NULL) DESC, v.published_at DESC, t.code ASC`,
    )
  ).rows;

  const moduleRows = (
    await db.query<{
      code: string;
      name_zh: string;
      name_en: string;
      description_zh: string;
      description_en: string;
      module_tier: string;
      billing_unit: string;
      depends_on_codes: string[];
      conflicts_with_codes: string[];
      requires_capability_codes: string[];
      is_destructive_possible: boolean;
      requires_customer_authorization: boolean;
      status: string;
      sort_order: number;
    }>(
      `SELECT code, name_zh, name_en, description_zh, description_en, module_tier, billing_unit,
              depends_on_codes, conflicts_with_codes, requires_capability_codes,
              is_destructive_possible, requires_customer_authorization, status, sort_order
       FROM inspection_modules
       WHERE status = 'published'
       ORDER BY sort_order ASC`,
    )
  ).rows;

  const pricingModMap = new Map((pricingProjection?.modules ?? []).map((m) => [m.code, m]));
  const eligibleModules = moduleRows
    .map((m) => {
      const reqCaps = Array.isArray(m.requires_capability_codes) ? m.requires_capability_codes : [];
      const capsReady = reqCaps.every((c) => validCapabilities.has(c));
      const rateDef = pricingModMap.get(m.code);
      return {
        code: m.code,
        name_zh: m.name_zh,
        name_en: m.name_en,
        description_zh: m.description_zh,
        description_en: m.description_en,
        module_tier: m.module_tier,
        billing_unit: rateDef?.billing_unit ?? m.billing_unit,
        depends_on_codes: m.depends_on_codes ?? [],
        conflicts_with_codes: m.conflicts_with_codes ?? [],
        is_destructive_possible: m.is_destructive_possible,
        requires_customer_authorization: m.requires_customer_authorization,
        default_option: rateDef?.default_option ?? "standard",
        options: rateDef?.options ?? {},
        capability_ready: capsReady,
        blocked_reason: !capsReady ? "CAPABILITY_NOT_READY" : null,
      };
    })
    .filter((m) => m.capability_ready);
  const eligibleModSet = new Set(eligibleModules.map((m) => m.code));

  const ptRows = (
    await db.query<{
      id: string;
      code: string;
      category_id: string;
      category_slug: string;
      category_status: string;
      group_code: string;
      group_name_zh: string;
      group_name_en: string;
      name_zh: string;
      name_en: string;
      aliases: string[];
      billing_unit: string;
      included_components: string[];
      applicable_module_codes: string[];
      structural_options: unknown[];
      quote_mode: string;
      capability_status: string;
      public_sellable: boolean;
      status: string;
      sort_order: number;
    }>(
      `SELECT pt.id, pt.code, c.id AS category_id, c.slug AS category_slug, c.status AS category_status,
              pt.group_code, pt.group_name_zh, pt.group_name_en,
              pt.name_zh, pt.name_en, pt.aliases, pt.billing_unit, pt.included_components,
              pt.applicable_module_codes, pt.structural_options, pt.quote_mode,
              pt.capability_status, pt.public_sellable, pt.status, pt.sort_order
       FROM catalog_product_types pt
       JOIN categories c ON c.slug = pt.category_slug
       ORDER BY pt.sort_order ASC, pt.code ASC`,
    )
  ).rows;

  const productTypes = [];
  const videoReadinessByGroup = new Map<string,string[]>();
  const videoOptions = Object.entries(pricingModMap.get("M10")?.options ?? {}).flatMap(([code, option]) => {
    if (!option || typeof option !== "object" || !("video_spec" in option) || ("manual_quote" in option && option.manual_quote)) return [];
    const spec = commercialVideoSpecSchema.safeParse(option.video_spec);
    return spec.success ? [{code, spec:spec.data}] : [];
  });
  const videoReceiving = videoOptions.length && eligibleModSet.has("M10") ? await resolveVideoReceivingRoute(db) : null;
  for (const pt of ptRows) {
    const services = approvedServicesByCategory.get(pt.category_id) ?? new Set<CartServiceType>();
    const activeSellable =
      pt.category_status.toUpperCase() === "ACTIVE" &&
      pt.status === "published" &&
      pt.public_sellable &&
      pt.capability_status === "ready" &&
      services.size > 0 &&
      Boolean(effectiveVer);
    if (!activeSellable) continue;

    const structural = assessStructureQuote(rawSnap, pt);
    // Derive unit base price cleanly WITHOUT exposing internal L1-L5 tier codes!
    let unitBaseCents: number | null = null;
    let manualQuoteRequired = pt.quote_mode === "manual_quote" || structural.status === "manual";
    if (!structural.status && effectiveVer && services.has("inspection")) {
      try {
        const ctx = await loadCatalogPricingContext(db, pt.code);
        const q = calculateUnifiedQuote(
          rawSnap,
          ctx,
          quoteRequestSchema.parse({
            service_type: "inspection",
            product_type_code: pt.code,
            base_qty: 1,
            modules: [],
            quote_kind: "simulation",
          }),
          { callerIsStaff: false },
        );
        const baseLi = q.line_items.find((li) => li.module_code === "M01");
        unitBaseCents = baseLi ? baseLi.unit_cents : null;
        manualQuoteRequired = q.manual_quote_required;
      } catch {
        unitBaseCents = null;
      }
    }

    // Match the exact published product mapping used by the task compiler, not a broad garment family.
    const measurementTemplate = publishedMt.find(mt => mt.product_codes?.includes(pt.code));
    const measurementPoints = eligibleMeasurementPoints(measurementTemplate?.points ?? []);
    const hasMeasurementTemplate = measurementPoints.length >= 3;
    if (videoReceiving && pt.applicable_module_codes?.includes("M10") && services.has("inspection") && !videoReadinessByGroup.has(pt.group_code)) {
      const proofs = await verifiedVideoStations(db,pt.group_code,videoReceiving.warehouse_id);
      videoReadinessByGroup.set(pt.group_code,videoOptions.filter(({spec}) =>
        qualifyVideoRoute(videoReceiving, pt.group_code, spec, proofs)).map(({code}) => code));
    }
    const videoTiers = services.has("inspection") ? videoReadinessByGroup.get(pt.group_code) ?? [] : [];
    const filteredModules = (pt.applicable_module_codes ?? []).filter(
      (code) => eligibleModSet.has(code) && (code !== "M02" || hasMeasurementTemplate) &&
        (code !== "M10" || videoTiers.length > 0),
    );

    productTypes.push({
      id: pt.id,
      code: pt.code,
      category_slug: pt.category_slug,
      group_code: pt.group_code,
      group_name_zh: pt.group_name_zh,
      group_name_en: pt.group_name_en,
      name_zh: pt.name_zh,
      name_en: pt.name_en,
      aliases: pt.aliases ?? [],
      billing_unit: pt.billing_unit,
      included_components: pt.included_components ?? [],
      structural_options: pt.structural_options ?? [],
      conditional_questions: structural.questions,
      quote_mode: pt.quote_mode,
      unit_base_cents: unitBaseCents,
      manual_quote_required: manualQuoteRequired,
      applicable_module_codes: filteredModules,
      standard_preset: getStandardInspectionPreset(rawSnap, pt.category_slug, filteredModules),
      measurement_template_ready: hasMeasurementTemplate,
      ...(filteredModules.includes("M10") ? { video_option_codes: videoTiers } : {}),
      ...(measurementTemplate && filteredModules.includes("M02") ? {
        measurement_template_version_id: measurementTemplate.template_version_id,
        measurement_point_options: measurementPoints.map(({ point_id, name_zh, name_en, method_zh, method_en, marker_code, unit }) => ({
          point_id, name_zh, name_en, method_zh, method_en, marker_code, unit,
        })),
      } : {}),
      available_services: Array.from(services),
      reference_match_available: services.has("reference_match"),
    });
  }

  const groupsMap = new Map<string, { group_code: string; group_name_zh: string; group_name_en: string; count: number }>();
  for (const pt of productTypes) {
    const existing = groupsMap.get(pt.group_code);
    if (existing) existing.count += 1;
    else {
      groupsMap.set(pt.group_code, {
        group_code: pt.group_code,
        group_name_zh: pt.group_name_zh,
        group_name_en: pt.group_name_en,
        count: 1,
      });
    }
  }

  const terms = await currentTerms(db, ["terms", "privacy", "restricted_items", "report_notice"]);

  return {
    pricing_available: Boolean(pricingProjection),
    pricing_book: pricingProjection,
    sampling_threshold: rawSnap.service_rules?.checkout_sampling_threshold ?? 20,
    categories: categories.map((c) => {
      const catServices = approvedServicesByCategory.get(c.id) ?? new Set<CartServiceType>();
      return {
        slug: c.slug,
        labels: c.labels,
        status: c.status,
        sellable: c.status.toUpperCase() === "ACTIVE" && catServices.size > 0 && Boolean(effectiveVer),
        available_services: Array.from(catServices),
      };
    }),
    groups: Array.from(groupsMap.values()),
    product_types: productTypes,
    modules: eligibleModules,
    terms,
    storage_policy: {
      free_days_after_report: Number(pricingProjection?.service_rules?.free_storage_days_default ?? 15),
    },
  };
}

export async function listCustomerCallableGoldenSamples(
  db: DB,
  actor: Actor,
  categorySlug?: string,
) {
  const orgId = organization(actor);
  const now = new Date();

  const catCapabilityCache = new Map<string, { ready: boolean; blockedReason: string | null }>();
  async function checkCategoryRefReady(slug: string): Promise<{ ready: boolean; blockedReason: string | null }> {
    const cached = catCapabilityCache.get(slug);
    if (cached) return cached;
    const cat = firstRow(
      await db.query<{ id: string; status: string }>(`SELECT id, status FROM categories WHERE slug = $1`, [slug]),
    );
    let result: { ready: boolean; blockedReason: string | null };
    if (!cat || cat.status.toUpperCase() !== "ACTIVE") {
      result = { ready: false, blockedReason: "CATEGORY_NOT_ACTIVE" };
    } else {
      try {
        await assertCategoryServiceTemplateAndCapabilitiesReady(db, cat.id, slug, "reference_match");
        result = { ready: true, blockedReason: null };
      } catch (err) {
        result = { ready: false, blockedReason: err instanceof Problem ? err.code : "CAPABILITY_NOT_READY" };
      }
    }
    catCapabilityCache.set(slug, result);
    return result;
  }

  let defaultReadyCheck: { ready: boolean; blockedReason: string | null } = { ready: true, blockedReason: null };
  if (categorySlug) {
    defaultReadyCheck = await checkCategoryRefReady(categorySlug);
  } else {
    // Check whether ANY active category currently has approved & non-revoked reference_match capability
    const activeSlugs = (await db.query<{ slug: string }>(`SELECT slug FROM categories WHERE status = 'ACTIVE'`)).rows;
    if (activeSlugs.length === 0) {
      defaultReadyCheck = { ready: false, blockedReason: "CATEGORY_NOT_ACTIVE" };
    } else {
      let anyReady = false;
      let lastReason: string | null = null;
      for (const row of activeSlugs) {
        const res = await checkCategoryRefReady(row.slug);
        if (res.ready) {
          anyReady = true;
        } else {
          lastReason = res.blockedReason;
        }
      }
      if (!anyReady) {
        defaultReadyCheck = { ready: false, blockedReason: lastReason ?? "CAPABILITY_NOT_READY" };
      }
    }
  }

  const rows = (
    await db.query<{
      id: string;
      org_id: string;
      item_id: string;
      item_code: string;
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
      `SELECT r.id, r.org_id, r.item_id, w.code AS item_code, r.revision, r.state, r.benchmark_state,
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
       JOIN warehouse_items w ON w.id = r.item_id AND w.org_id = r.org_id
       WHERE r.org_id = $1
       ORDER BY r.expires_at DESC NULLS LAST, r.revision DESC`,
      [orgId],
    )
  ).rows;

  const callable_samples: Array<{
    reference_sample_id: string;
    item_id: string;
    item_code: string;
    version: number;
    category_slug: string;
    seal_code: string | null;
    expires_at: string | null;
    custody_contract_id: string | null;
  }> = [];
  const ineligible_samples: Array<{
    reference_sample_id: string;
    item_id: string;
    item_code: string;
    version: number;
    state: GoldenBenchmarkState;
    category_slug: string;
    expires_at: string | null;
    ineligible_code: string;
    ineligible_reason: string;
  }> = [];

  for (const r of rows) {
    const contract = mapReferenceSampleToContract(r);
    const targetCat = categorySlug ?? (contract.categorySlug || "apparel");
    const catReady = categorySlug ? defaultReadyCheck : await checkCategoryRefReady(targetCat);
    if (!catReady.ready) {
      ineligible_samples.push({
        reference_sample_id: r.id,
        item_id: r.item_id,
        item_code: r.item_code,
        version: contract.version,
        state: contract.state,
        category_slug: contract.categorySlug,
        expires_at: contract.expiresAt,
        ineligible_code: catReady.blockedReason ?? "CAPABILITY_NOT_READY",
        ineligible_reason: "Golden Sample Matching capability or approved template is not ready.",
      });
      continue;
    }
    try {
      assertCartBenchmarkCallable(r, orgId, targetCat, now);
      callable_samples.push({
        reference_sample_id: r.id,
        item_id: r.item_id,
        item_code: r.item_code,
        version: contract.version,
        category_slug: contract.categorySlug,
        seal_code:
          typeof r.authorization_snapshot?.seal_code === "string"
            ? r.authorization_snapshot.seal_code
            : null,
        expires_at: contract.expiresAt,
        custody_contract_id: contract.custodyContractId,
      });
    } catch (err) {
      ineligible_samples.push({
        reference_sample_id: r.id,
        item_id: r.item_id,
        item_code: r.item_code,
        version: contract.version,
        state: contract.state,
        category_slug: contract.categorySlug,
        expires_at: contract.expiresAt,
        ineligible_code: err instanceof Problem ? err.code : "BENCHMARK_NOT_ACTIVE",
        ineligible_reason: err instanceof Error ? err.message : "Benchmark not callable.",
      });
    }
  }

  return {
    reference_match_capability_ready: defaultReadyCheck.ready,
    capability_blocked_reason: defaultReadyCheck.blockedReason,
    callable_samples,
    ineligible_samples,
  };
}

// ============================================================================
// Cart Editing, Duplication, Batch Modules, Reprice, History Reuse & Checkout
// ============================================================================

export async function loadOwnedCartBundle(db: DB, orgId: string, cartId: string) {
  const cart = firstRow(
    await db.query<Record<string, any>>(`SELECT * FROM commerce_carts WHERE id = $1 AND org_id = $2`, [
      cartId,
      orgId,
    ]),
  );
  guard(cart, "CART_NOT_FOUND", "Commerce cart not found.", 404);

  const groups = (
    await db.query<Record<string, any>>(
      `SELECT g.*,
              c.code AS catalog_code,
              c.name_en AS catalog_name_en,
              c.name_zh AS catalog_name_zh,
              c.category_slug AS catalog_category_slug,
              c.group_code AS catalog_group_code,
              sp.spec_code AS active_spec_code,
              sp.version_no AS active_spec_version_no,
              sp.title AS active_spec_title,
              sp.status AS active_spec_status,
              sp.unit AS active_spec_unit,
              sp.measurement_basis AS active_spec_basis,
              sp.evaluation_mode AS active_spec_evaluation_mode,
              sp.spec_sha256 AS active_spec_sha256,
              (SELECT count(*)::int FROM optional_purchase_materials opm WHERE opm.service_group_id = g.id AND opm.org_id = g.org_id) AS purchase_materials_count
       FROM commerce_service_groups g
       JOIN catalog_product_types c ON c.id = g.catalog_product_type_id
       LEFT JOIN measurement_spec_versions sp ON sp.id = g.active_measurement_spec_version_id AND sp.org_id = g.org_id
       WHERE g.cart_id = $1 AND g.org_id = $2
       ORDER BY g.created_at ASC`,
      [cartId, orgId],
    )
  ).rows;

  const coverages = (
    await db.query<Record<string, any>>(
      `SELECT mc.*
       FROM commerce_group_module_coverages mc
       JOIN commerce_service_groups g ON g.id = mc.service_group_id AND g.org_id = mc.org_id
       WHERE g.cart_id = $1 AND mc.org_id = $2
       ORDER BY mc.created_at ASC`,
      [cartId, orgId],
    )
  ).rows;

  const receivableLinks = (
    await db.query<Record<string, any>>(
      `SELECT * FROM commerce_quote_receivable_links WHERE cart_id = $1 AND org_id = $2 ORDER BY created_at DESC`,
      [cartId, orgId],
    )
  ).rows;

  const coveragesByGroup = new Map<string, Record<string, any>[]>();
  for (const cov of coverages) {
    const gid = String(cov.service_group_id);
    const arr = coveragesByGroup.get(gid) ?? [];
    arr.push(cov);
    coveragesByGroup.set(gid, arr);
  }

  return {
    cart,
    service_groups: groups.map((g): Record<string, any> => ({
      ...g,
      measurement_spec_mode: g.measurement_spec_mode ?? "record_actual_only",
      active_measurement_spec: g.active_measurement_spec_version_id
        ? {
            id: g.active_measurement_spec_version_id,
            spec_code: g.active_spec_code,
            version_no: g.active_spec_version_no,
            title: g.active_spec_title,
            status: g.active_spec_status,
            unit: g.active_spec_unit,
            measurement_basis: g.active_spec_basis,
            evaluation_mode: g.active_spec_evaluation_mode,
            spec_sha256: g.active_spec_sha256,
          }
        : null,
      purchase_materials_count: Number(g.purchase_materials_count ?? 0),
      module_coverages: coveragesByGroup.get(String(g.id)) ?? [],
    })),
    receivable_links: receivableLinks,
  };
}

export async function listCustomerCommerceCarts(db: DB, actor: Actor) {
  const orgId = organization(actor);
  const carts = (
    await db.query<Record<string, any>>(
      `SELECT c.*,
              (SELECT count(*)::int FROM commerce_service_groups g WHERE g.cart_id = c.id AND g.org_id = c.org_id) AS group_count
       FROM commerce_carts c
       WHERE c.org_id = $1
         AND c.source_manual_quote_id IS NULL
       ORDER BY c.updated_at DESC
       LIMIT 30`,
      [orgId],
    )
  ).rows;
  return { carts };
}

export async function getActiveCustomerCart(db: DB, actor: Actor, requestedCartId?: string) {
  const orgId = organization(actor);
  if (requestedCartId) {
    const requested = firstRow(
      await db.query<{ id: string }>(
        `SELECT id FROM commerce_carts
         WHERE id = $1 AND org_id = $2 AND status IN ('draft', 'quoted') AND source_manual_quote_id IS NULL`,
        [requestedCartId, orgId],
      ),
    );
    guard(requested, "CART_NOT_FOUND", "Commerce cart not found or no longer active.", 404);
    return loadOwnedCartBundle(db, orgId, requested.id);
  }
  const existing = firstRow(
    await db.query<{ id: string }>(
      `SELECT id FROM commerce_carts
       WHERE org_id = $1 AND status IN ('draft', 'quoted') AND source_manual_quote_id IS NULL
       ORDER BY updated_at DESC
       LIMIT 1`,
      [orgId],
    ),
  );
  if (existing) {
    return loadOwnedCartBundle(db, orgId, existing.id);
  }
  return {
    cart: null as Record<string, any> | null,
    service_groups: [] as Record<string, any>[],
    receivable_links: [] as Record<string, any>[],
  };
}

async function ensureActiveCustomerCart(db: DB, actor: Actor) {
  const active = await getActiveCustomerCart(db, actor);
  if (active.cart) return active;
  const orgId = organization(actor);
  await assertOrgCommerceActive(db, orgId);
  const created = firstRow(
    await db.query<{ id: string }>(
      `INSERT INTO commerce_carts (org_id, created_by, ui_locale_at_creation, report_locale_set, primary_report_locale)
       VALUES ($1, $2, 'en-US', ARRAY['en-US']::text[], 'en-US')
       RETURNING id`,
      [orgId, actor.id],
    ),
  )!;
  return loadOwnedCartBundle(db, orgId, created.id);
}

export async function updateCommerceCart(
  db: DB,
  actor: Actor,
  cartId: string,
  rawInput: z.infer<typeof updateCommerceCartSchema>,
) {
  const input = updateCommerceCartSchema.parse(rawInput);
  const orgId = organization(actor);
  await assertOrgCommerceActive(db, orgId);

  const cur = firstRow(
    await db.query<Record<string, any>>(`SELECT * FROM commerce_carts WHERE id = $1 AND org_id = $2 FOR UPDATE`, [
      cartId,
      orgId,
    ]),
  );
  guard(cur, "CART_NOT_FOUND", "Commerce cart not found.", 404);
  guard(
    !cur.source_manual_quote_id,
    "MANUAL_QUOTE_CART_IMMUTABLE",
    "Manual-quote carts are bound to the accepted quote version and cannot be updated.",
    409,
  );
  guard(
    cur.status === "draft" || cur.status === "quoted",
    "CART_NOT_EDITABLE",
    "Only draft or quoted carts can be updated.",
    409,
  );

  let nextLocaleSet = cur.report_locale_set as CartCommerceLocale[];
  let nextPrimaryLocale = String(cur.primary_report_locale) as CartCommerceLocale;
  if (input.report_locale_set || input.primary_report_locale) {
    const normalized = normalizeReportLocaleSet(
      input.report_locale_set ?? nextLocaleSet,
      input.primary_report_locale ?? (input.report_locale_set ? input.report_locale_set[0] : nextPrimaryLocale),
    );
    nextLocaleSet = normalized.localeSet;
    nextPrimaryLocale = normalized.primary;
  }

  const nextAcks = input.acknowledgements
    ? { ...input.acknowledgements, updated_at: new Date().toISOString() }
    : cur.acknowledgements ?? {};

  await db.query(
    `UPDATE commerce_carts
     SET report_locale_set = $3::text[],
         primary_report_locale = $4,
         selected_warehouse_id = CASE WHEN $5::boolean THEN $6 ELSE selected_warehouse_id END,
         terms_version_id = CASE WHEN $7::boolean THEN $8 ELSE terms_version_id END,
         acknowledgements = $9::jsonb,
         revision = revision + 1,
         updated_at = now()
     WHERE id = $1 AND org_id = $2`,
    [
      cartId,
      orgId,
      nextLocaleSet,
      nextPrimaryLocale,
      input.selected_warehouse_id !== undefined,
      input.selected_warehouse_id ?? null,
      input.terms_version_id !== undefined,
      input.terms_version_id ?? null,
      JSON.stringify(nextAcks),
    ],
  );

  return loadOwnedCartBundle(db, orgId, cartId);
}

export async function assertCartEditableForGroupMutation(
  db: DB,
  cartId: string,
  orgId: string,
): Promise<{ id: string; status: string; converted_order_id: string | null }> {
  const cart = firstRow(
    await db.query<{
      id: string;
      status: string;
      converted_order_id: string | null;
      source_manual_quote_id: string | null;
    }>(
      `SELECT id, status, converted_order_id, source_manual_quote_id FROM commerce_carts WHERE id = $1 AND org_id = $2 FOR UPDATE`,
      [cartId, orgId],
    ),
  );
  guard(cart, "CART_NOT_FOUND", "Commerce cart not found.", 404);
  guard(
    !cart.source_manual_quote_id,
    "MANUAL_QUOTE_CART_IMMUTABLE",
    "Manual-quote carts are frozen to the accepted quote version and cannot edit service groups.",
    409,
  );
  guard(
    cart.status === "draft" || cart.status === "quoted",
    "CART_NOT_EDITABLE",
    "Only draft or quoted carts can modify service groups.",
    409,
  );
  if (cart.converted_order_id) {
    const hasOpenCharge = (
      await db.query(
        `SELECT 1
         FROM charge_items c
         JOIN inspection_quotes q ON q.id = c.inspection_quote_id
         WHERE q.order_id = $1 AND c.org_id = $2 AND c.voided_at IS NULL
         LIMIT 1`,
        [cart.converted_order_id, orgId],
      )
    ).rowCount;
    guard(
      !hasOpenCharge,
      "CART_NOT_EDITABLE",
      "Release or void the active order quote before modifying cart service groups.",
      409,
    );
  }
  return cart;
}

export async function updateCartServiceGroup(
  db: DB,
  actor: Actor,
  cartId: string,
  groupId: string,
  rawInput: z.infer<typeof updateCartServiceGroupSchema>,
) {
  const input = updateCartServiceGroupSchema.parse(rawInput);
  const orgId = organization(actor);
  await assertOrgCommerceActive(db, orgId);
  await assertCartEditableForGroupMutation(db, cartId, orgId);

  const bundle = await loadOwnedCartBundle(db, orgId, cartId);
  const existing = bundle.service_groups.find((g) => String(g.id) === groupId);
  guard(existing, "SERVICE_GROUP_NOT_FOUND", "Service group not found in this cart.", 404);

  const serviceType = (input.service_type ?? existing.service_type) as CartServiceType;
  const expectedInboundQty = input.expected_inbound_qty ?? Number(existing.expected_inbound_qty);
  const purchasedBaseQty = input.purchased_base_inspection_qty ?? Number(existing.purchased_base_inspection_qty);
  const isFullBatchInbound =
    input.is_full_batch_inbound ?? expectedInboundQty > purchasedBaseQty;
  const refSampleId =
    input.reference_sample_id !== undefined
      ? input.reference_sample_id
      : (existing.reference_sample_id as string | null);
  const variantMatrix =
    input.optional_variant_matrix !== undefined
      ? input.optional_variant_matrix
      : (existing.optional_variant_matrix as Array<Record<string, unknown>>);
  const structureAnswers =
    input.structure_answers !== undefined
      ? input.structure_answers
      : (existing.structure_answers as Record<string, unknown>);
  const preset = (input.preset ?? existing.preset ?? "custom") as CartPreset;
  const destructiveAuth =
    input.customer_authorized_destructive ?? Boolean(existing.customer_authorized_destructive);
  const archiveNew = input.archive_new_golden_samples ?? Number(existing.archive_new_golden_samples ?? 0);

  const existingCovs = (existing.module_coverages as Array<Record<string, any>>).map((mc) => {
    const clampedQty = Math.min(purchasedBaseQty, Math.max(1, Number(mc.coverage_qty)));
    return {
      module_code: String(mc.module_code),
      coverage_qty: clampedQty,
      overlap_mode: (mc.overlap_mode === "dedicated_sample" ? "dedicated_sample" : "allow_overlap") as
        | "allow_overlap"
        | "dedicated_sample",
      unit_cents: Number(mc.unit_cents ?? 0),
      subtotal_cents: clampedQty * Number(mc.unit_cents ?? 0),
      pricing_snapshot: (mc.pricing_snapshot ?? {}) as Record<string, unknown>,
    };
  });
  const targetCovs = input.module_coverages ?? existingCovs;

  const validated = await validateServiceGroupEligibility(db, orgId, {
    cart_id: cartId,
    service_type: serviceType,
    catalog_product_type_id: String(existing.catalog_product_type_id),
    reference_sample_id: refSampleId,
    expected_inbound_qty: expectedInboundQty,
    purchased_base_inspection_qty: purchasedBaseQty,
    is_full_batch_inbound: isFullBatchInbound,
    optional_variant_matrix: variantMatrix,
    structure_answers: structureAnswers,
    preset,
    customer_authorized_destructive: destructiveAuth,
    archive_new_golden_samples: archiveNew,
    module_coverages: targetCovs,
  });

  await db.query(
    `UPDATE commerce_service_groups
     SET service_type = $3,
         group_label = COALESCE($4, group_label),
         reference_sample_id = $5,
         optional_sku_ref = CASE WHEN $6::boolean THEN $7 ELSE optional_sku_ref END,
         optional_supplier_alias = CASE WHEN $8::boolean THEN $9 ELSE optional_supplier_alias END,
         optional_po_ref = CASE WHEN $10::boolean THEN $11 ELSE optional_po_ref END,
         optional_variant_matrix = $12::jsonb,
         structure_answers = $13::jsonb,
         expected_inbound_qty = $14,
         purchased_base_inspection_qty = $15,
         is_full_batch_inbound = $16,
         uninspected_custody_policy = $17::jsonb,
         sampling_strategy = $18,
         sampling_plan = $19::jsonb,
         preset = $20,
         customer_authorized_destructive = $21,
         archive_new_golden_samples = $22,
         locked_benchmark_version = $23,
         manual_quote_required = $24,
         manual_quote_reasons = $25::jsonb,
         pricing_book_version_id = $26,
         pricing_quote_id = NULL,
         quoted_total_cents = $27,
         updated_at = now()
     WHERE id = $1 AND cart_id = $2 AND org_id = $28`,
    [
      groupId,
      cartId,
      serviceType,
      input.group_label ?? null,
      refSampleId ?? null,
      input.optional_sku_ref !== undefined,
      input.optional_sku_ref ?? null,
      input.optional_supplier_alias !== undefined,
      input.optional_supplier_alias ?? null,
      input.optional_po_ref !== undefined,
      input.optional_po_ref ?? null,
      JSON.stringify(variantMatrix ?? []),
      JSON.stringify(structureAnswers ?? {}),
      expectedInboundQty,
      purchasedBaseQty,
      isFullBatchInbound,
      JSON.stringify(input.uninspected_custody_policy ?? existing.uninspected_custody_policy ?? {}),
      input.sampling_strategy ?? existing.sampling_strategy ?? "full",
      JSON.stringify(input.sampling_plan ?? existing.sampling_plan ?? {}),
      preset,
      destructiveAuth,
      archiveNew,
      validated.locked_benchmark_version,
      validated.manual_quote_required,
      JSON.stringify(validated.manual_quote_reasons),
      validated.resolved_book_version_id,
      validated.resolved_total_cents,
      orgId,
    ],
  );

  await db.query(`DELETE FROM commerce_group_module_coverages WHERE service_group_id = $1 AND org_id = $2`, [
    groupId,
    orgId,
  ]);
  for (const cov of validated.resolved_coverages) {
    await db.query(
      `INSERT INTO commerce_group_module_coverages (
         service_group_id, org_id, module_code, coverage_qty, overlap_mode,
         unit_cents, subtotal_cents, pricing_snapshot
       ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8::jsonb)`,
      [
        groupId,
        orgId,
        cov.module_code,
        cov.coverage_qty,
        cov.overlap_mode,
        cov.unit_cents,
        cov.subtotal_cents,
        JSON.stringify(cov.pricing_snapshot),
      ],
    );
  }

  await db.query(
    `UPDATE commerce_carts SET status = 'draft', revision = revision + 1, updated_at = now() WHERE id = $1 AND org_id = $2`,
    [cartId, orgId],
  );

  return loadOwnedCartBundle(db, orgId, cartId);
}

export async function deleteCartServiceGroup(db: DB, actor: Actor, cartId: string, groupId: string) {
  const orgId = organization(actor);
  await assertOrgCommerceActive(db, orgId);
  await assertCartEditableForGroupMutation(db, cartId, orgId);

  const hasAllocations = (
    await db.query(
      `SELECT 1 FROM payment_allocations WHERE service_group_id = $1 AND org_id = $2 LIMIT 1`,
      [groupId, orgId],
    )
  ).rowCount;
  guard(
    !hasAllocations,
    "CART_NOT_EDITABLE",
    "This service group is referenced by recorded payment allocations and cannot be deleted.",
    409,
  );

  const res = await db.query(
    `DELETE FROM commerce_service_groups WHERE id = $1 AND cart_id = $2 AND org_id = $3 RETURNING id`,
    [groupId, cartId, orgId],
  );
  guard(res.rowCount && res.rowCount > 0, "SERVICE_GROUP_NOT_FOUND", "Service group not found in this cart.", 404);

  await db.query(
    `UPDATE commerce_carts SET status = 'draft', revision = revision + 1, updated_at = now() WHERE id = $1 AND org_id = $2`,
    [cartId, orgId],
  );
  return loadOwnedCartBundle(db, orgId, cartId);
}

export async function abandonCustomerCommerceCart(db: DB, actor: Actor, cartId: string) {
  const orgId = organization(actor);
  await assertOrgCommerceActive(db, orgId);

  const row = firstRow(
    await db.query<{
      id: string;
      status: string;
      source_manual_quote_id: string | null;
      group_count: number;
    }>(
      `SELECT c.id,
              c.status,
              c.source_manual_quote_id,
              (SELECT count(*)::int FROM commerce_service_groups g WHERE g.cart_id = c.id AND g.org_id = c.org_id) AS group_count
       FROM commerce_carts c
       WHERE c.id = $1 AND c.org_id = $2
       FOR UPDATE`,
      [cartId, orgId],
    ),
  );
  guard(row, "CART_NOT_FOUND", "Commerce cart not found.", 404);
  guard(row.source_manual_quote_id === null, "MANUAL_QUOTE_CART_PROTECTED", "Manual quote carts cannot be deleted.", 409);
  guard(["draft", "quoted"].includes(row.status), "CART_NOT_DELETABLE", "Only draft carts can be deleted.", 409);
  guard(Number(row.group_count) === 0, "CART_NOT_EMPTY", "Empty all items from this draft cart before deleting it.", 409);

  await db.query(
    `UPDATE commerce_carts
     SET status = 'abandoned',
         revision = revision + 1,
         updated_at = now()
     WHERE id = $1 AND org_id = $2`,
    [cartId, orgId],
  );
  await audit(db, actor, "cart_abandon", "commerce_carts", cartId, {
    previous_status: row.status,
  });
  return { deleted: true, cart_id: cartId };
}

export async function duplicateCartServiceGroup(db: DB, actor: Actor, cartId: string, groupId: string) {
  const orgId = organization(actor);
  await assertOrgCommerceActive(db, orgId);
  await assertCartEditableForGroupMutation(db, cartId, orgId);

  const bundle = await loadOwnedCartBundle(db, orgId, cartId);
  const src = bundle.service_groups.find((g) => String(g.id) === groupId);
  guard(src, "SERVICE_GROUP_NOT_FOUND", "Service group not found in this cart.", 404);

  const srcCovs = (src.module_coverages as Array<Record<string, any>>).map((mc) => ({
    module_code: String(mc.module_code),
    coverage_qty: Number(mc.coverage_qty),
    overlap_mode: (mc.overlap_mode === "dedicated_sample" ? "dedicated_sample" : "allow_overlap") as
      | "allow_overlap"
      | "dedicated_sample",
    unit_cents: Number(mc.unit_cents ?? 0),
    subtotal_cents: Number(mc.subtotal_cents ?? 0),
    pricing_snapshot: (mc.pricing_snapshot ?? {}) as Record<string, unknown>,
  }));

  const validated = await validateServiceGroupEligibility(db, orgId, {
    cart_id: cartId,
    service_type: src.service_type as CartServiceType,
    catalog_product_type_id: String(src.catalog_product_type_id),
    reference_sample_id: src.reference_sample_id ? String(src.reference_sample_id) : null,
    expected_inbound_qty: Number(src.expected_inbound_qty),
    purchased_base_inspection_qty: Number(src.purchased_base_inspection_qty),
    is_full_batch_inbound: Boolean(src.is_full_batch_inbound),
    optional_variant_matrix: src.optional_variant_matrix as Array<Record<string, unknown>>,
    structure_answers: src.structure_answers as Record<string, unknown>,
    preset: (src.preset ?? "custom") as CartPreset,
    customer_authorized_destructive: Boolean(src.customer_authorized_destructive),
    archive_new_golden_samples: Number(src.archive_new_golden_samples ?? 0),
    module_coverages: srcCovs,
  });

  const nextNum = bundle.service_groups.length + 1;
  const baseName = String(src.catalog_name_en ?? src.group_label ?? "Inspection");
  const nextLabel = `${baseName} Group ${nextNum}`;

  const inserted = firstRow(
    await db.query<Record<string, any>>(
      `INSERT INTO commerce_service_groups (
         cart_id, org_id, service_type, group_label, catalog_product_type_id,
         history_product_id, reference_sample_id, optional_sku_ref, optional_supplier_alias,
         optional_po_ref, optional_variant_matrix, structure_answers,
         expected_inbound_qty, purchased_base_inspection_qty, is_full_batch_inbound,
         uninspected_custody_policy, sampling_strategy, sampling_plan,
         preset, customer_authorized_destructive, archive_new_golden_samples,
         locked_benchmark_version, manual_quote_required, manual_quote_reasons,
         pricing_book_version_id, quoted_total_cents
       ) VALUES (
         $1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11::jsonb, $12::jsonb,
         $13, $14, $15, $16::jsonb, $17, $18::jsonb, $19, $20, $21, $22, $23, $24::jsonb, $25, $26
       )
       RETURNING *`,
      [
        cartId,
        orgId,
        src.service_type,
        nextLabel,
        src.catalog_product_type_id,
        src.history_product_id ?? null,
        src.reference_sample_id ?? null,
        src.optional_sku_ref ?? null,
        src.optional_supplier_alias ?? null,
        src.optional_po_ref ?? null,
        JSON.stringify(src.optional_variant_matrix ?? []),
        JSON.stringify(src.structure_answers ?? {}),
        src.expected_inbound_qty,
        src.purchased_base_inspection_qty,
        src.is_full_batch_inbound,
        JSON.stringify(src.uninspected_custody_policy ?? {}),
        src.sampling_strategy,
        JSON.stringify(src.sampling_plan ?? {}),
        src.preset ?? "custom",
        Boolean(src.customer_authorized_destructive),
        Number(src.archive_new_golden_samples ?? 0),
        validated.locked_benchmark_version,
        validated.manual_quote_required,
        JSON.stringify(validated.manual_quote_reasons),
        validated.resolved_book_version_id,
        validated.resolved_total_cents,
      ],
    ),
  )!;

  for (const cov of validated.resolved_coverages) {
    await db.query(
      `INSERT INTO commerce_group_module_coverages (
         service_group_id, org_id, module_code, coverage_qty, overlap_mode,
         unit_cents, subtotal_cents, pricing_snapshot
       ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8::jsonb)`,
      [
        String(inserted.id),
        orgId,
        cov.module_code,
        cov.coverage_qty,
        cov.overlap_mode,
        cov.unit_cents,
        cov.subtotal_cents,
        JSON.stringify(cov.pricing_snapshot),
      ],
    );
  }

  await db.query(
    `UPDATE commerce_carts SET status = 'draft', revision = revision + 1, updated_at = now() WHERE id = $1 AND org_id = $2`,
    [cartId, orgId],
  );
  return loadOwnedCartBundle(db, orgId, cartId);
}

/**
 * §57.3 Batch module copy ("Apply to all / Copy settings"):
 * Copies ONLY compatible approved modules, previews incompatible modules & exact price deltas (dry_run=true),
 * and NEVER copies historical order results.
 */
export async function applyCartModulesBatch(
  db: DB,
  actor: Actor,
  cartId: string,
  rawInput: z.infer<typeof applyModulesBatchSchema>,
) {
  const input = applyModulesBatchSchema.parse(rawInput);
  const orgId = organization(actor);
  await assertOrgCommerceActive(db, orgId);
  await assertCartEditableForGroupMutation(db, cartId, orgId);

  const bundle = await loadOwnedCartBundle(db, orgId, cartId);

  const catCatalog = await getCustomerCommerceCatalog(db, actor);
  const ptInfoMap = new Map(catCatalog.product_types.map((pt) => [pt.id, pt]));

  const previews: Array<{
    group_id: string;
    group_label: string;
    applied_module_codes: string[];
    skipped_modules: Array<{ module_code: string; reason: string }>;
    previous_total_cents: number | null;
    next_total_cents: number | null;
    delta_cents: number | null;
  }> = [];

  for (const targetGroupId of input.target_group_ids) {
    const grp = bundle.service_groups.find((g) => String(g.id) === targetGroupId);
    guard(grp, "SERVICE_GROUP_NOT_FOUND", `Target group '${targetGroupId}' not found in cart.`, 404);
    const ptMeta = ptInfoMap.get(String(grp.catalog_product_type_id));
    const allowedSet = new Set(ptMeta?.applicable_module_codes ?? []);

    const compatibleCoverages: z.infer<typeof cartModuleCoverageInputSchema>[] = [];
    const skipped: Array<{ module_code: string; reason: string }> = [];

    for (const reqMod of input.modules) {
      if (reqMod.pricing_snapshot?.variant_allocations !== undefined) {
        skipped.push({ module_code: reqMod.module_code, reason: "Variant allocation belongs to the original group." });
        continue;
      }
      if (reqMod.module_code !== "M01" && !allowedSet.has(reqMod.module_code)) {
        skipped.push({
          module_code: reqMod.module_code,
          reason: `Module '${reqMod.module_code}' is not applicable or approved for ${String(grp.catalog_name_en)}.`,
        });
        continue;
      }
      const boundedQty = Math.min(Number(grp.purchased_base_inspection_qty), reqMod.coverage_qty);
      compatibleCoverages.push({
        module_code: reqMod.module_code,
        coverage_qty: boundedQty,
        overlap_mode: reqMod.overlap_mode,
        unit_cents: 0,
        subtotal_cents: 0,
        pricing_snapshot: reqMod.pricing_snapshot,
      });
    }
    if (!compatibleCoverages.length && skipped.some(item =>
      input.modules.some(module => module.module_code === item.module_code && module.pricing_snapshot?.variant_allocations !== undefined))) {
      const total = grp.quoted_total_cents as number | null;
      previews.push({ group_id: targetGroupId, group_label: String(grp.group_label),
        applied_module_codes: [], skipped_modules: skipped, previous_total_cents: total, next_total_cents: total, delta_cents: 0 });
      continue;
    }

    const validated = await validateServiceGroupEligibility(db, orgId, {
      cart_id: cartId,
      service_type: grp.service_type as CartServiceType,
      catalog_product_type_id: String(grp.catalog_product_type_id),
      reference_sample_id: grp.reference_sample_id ? String(grp.reference_sample_id) : null,
      expected_inbound_qty: Number(grp.expected_inbound_qty),
      purchased_base_inspection_qty: Number(grp.purchased_base_inspection_qty),
      is_full_batch_inbound: Boolean(grp.is_full_batch_inbound),
      optional_variant_matrix: grp.optional_variant_matrix as Array<Record<string, unknown>>,
      structure_answers: grp.structure_answers as Record<string, unknown>,
      preset: "custom",
      customer_authorized_destructive: Boolean(grp.customer_authorized_destructive),
      archive_new_golden_samples: Number(grp.archive_new_golden_samples ?? 0),
      module_coverages: compatibleCoverages,
    });

    const prevCents = grp.quoted_total_cents !== null && grp.quoted_total_cents !== undefined
      ? Number(grp.quoted_total_cents)
      : null;
    previews.push({
      group_id: targetGroupId,
      group_label: String(grp.group_label),
      applied_module_codes: compatibleCoverages.map((c) => c.module_code),
      skipped_modules: skipped,
      previous_total_cents: prevCents,
      next_total_cents: validated.resolved_total_cents,
      delta_cents:
        prevCents !== null && validated.resolved_total_cents !== null
          ? validated.resolved_total_cents - prevCents
          : null,
    });

    if (!input.dry_run) {
      await db.query(
        `UPDATE commerce_service_groups
         SET preset = 'custom',
             pricing_book_version_id = $3,
             pricing_quote_id = NULL,
             quoted_total_cents = $4,
             manual_quote_required = $5,
             manual_quote_reasons = $6::jsonb,
             updated_at = now()
         WHERE id = $1 AND org_id = $2`,
        [
          targetGroupId,
          orgId,
          validated.resolved_book_version_id,
          validated.resolved_total_cents,
          validated.manual_quote_required,
          JSON.stringify(validated.manual_quote_reasons),
        ],
      );
      await db.query(`DELETE FROM commerce_group_module_coverages WHERE service_group_id = $1 AND org_id = $2`, [
        targetGroupId,
        orgId,
      ]);
      for (const cov of validated.resolved_coverages) {
        await db.query(
          `INSERT INTO commerce_group_module_coverages (
             service_group_id, org_id, module_code, coverage_qty, overlap_mode,
             unit_cents, subtotal_cents, pricing_snapshot
           ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8::jsonb)`,
          [
            targetGroupId,
            orgId,
            cov.module_code,
            cov.coverage_qty,
            cov.overlap_mode,
            cov.unit_cents,
            cov.subtotal_cents,
            JSON.stringify(cov.pricing_snapshot),
          ],
        );
      }
    }
  }

  if (!input.dry_run) {
    await db.query(
      `UPDATE commerce_carts SET status = 'draft', revision = revision + 1, updated_at = now() WHERE id = $1 AND org_id = $2`,
      [cartId, orgId],
    );
  }

  return {
    dry_run: input.dry_run,
    previews,
    bundle: await loadOwnedCartBundle(db, orgId, cartId),
  };
}

export async function repriceCommerceCart(
  db: DB,
  actor: Actor,
  cartId: string,
  rawInput: z.infer<typeof repriceCartSchema> = { require_acks: false, confirm_price_change: false },
) {
  const input = repriceCartSchema.parse(rawInput);
  const orgId = organization(actor);
  await assertOrgCommerceActive(db, orgId);

  const bundle = await loadOwnedCartBundle(db, orgId, cartId);
  guard(
    !bundle.cart.source_manual_quote_id,
    "MANUAL_QUOTE_CART_IMMUTABLE",
    "Manual-quote carts are bound to the accepted quote version and cannot be repriced.",
    409,
  );
  guard(
    bundle.cart.status === "draft" || bundle.cart.status === "quoted",
    "CART_NOT_EDITABLE",
    `Cart in status '${String(bundle.cart.status)}' cannot be repriced.`,
    409,
  );
  guard(bundle.service_groups.length > 0, "EMPTY_CART", "Add at least one service group to review and price.", 422);

  if (input.require_acks) {
    const acks = (bundle.cart.acknowledgements ?? {}) as Record<string, unknown>;
    const ok =
      acks.terms_accepted === true &&
      acks.scope_limitations_accepted === true &&
      acks.storage_policy_accepted === true &&
      acks.no_aql_certification_accepted === true;
    guard(
      ok,
      "ACK_REQUIRED",
      "All required Terms, scope limitation, 15-day storage policy, and non-AQL acknowledgements must be accepted.",
      422,
    );

    if (input.terms_version_id) {
      const [latestTerms] = await currentTerms(db, ["terms"]);
      guard(
        latestTerms && latestTerms.id === input.terms_version_id,
        "TERMS_VERSION_STALE",
        "Terms of Service version has changed or expired; review the latest Terms before continuing.",
        409,
      );
    }
  }

  const effectiveVer = await resolveCurrentEffectiveVersion(db);
  guard(effectiveVer, "PRICING_UNAVAILABLE", "No published pricing book is currently effective.", 422);
  const rawBook = (effectiveVer.effective_snapshot ?? {}) as Record<string, any>;
  const serviceRules = (rawBook.service_rules ?? {}) as Record<string, any>;

  const prevFrozen = (bundle.cart.frozen_quote_snapshot ?? {}) as Record<string, any>;
  const prevTotalCents = typeof prevFrozen.total_cents === "number" ? prevFrozen.total_cents : null;
  const prevBookVersionId = typeof prevFrozen.book_version_id === "string" ? prevFrozen.book_version_id : null;

  let groupsSubtotalCents = 0;
  let totalExpectedInbound = 0;
  let totalPurchasedBase = 0;
  let anyManualQuote = false;
  let executionScopeChanged = false;
  const manualReasons: string[] = [];
  const groupBreakdowns: Array<{
    group_id: string;
    group_label: string;
    service_type: string;
    catalog_code: string;
    expected_inbound_qty: number;
    purchased_base_inspection_qty: number;
    previous_subtotal_cents: number | null;
    subtotal_cents: number | null;
    manual_quote_required: boolean;
    manual_quote_reasons: string[];
    structure_quote_status: StructureQuoteStatus | null;
    priced_structure?: ValidatedServiceGroupResult["priced_structure"];
    variants?: CommerceVariant[];
    measurement_execution?: PurchasedMeasurement;
  commercial_videos?: CommercialVideoSlot[];
    weighing_execution?: PurchasedWeighing | null;
    visual_inspections?: PurchasedVisualInspection[];
    variant_module_coverages?: ValidatedServiceGroupResult["variant_module_coverages"];
    line_items: PricingLineItem[];
  }> = [];

  for (const grp of bundle.service_groups) {
    const covs = (grp.module_coverages as Array<Record<string, any>>).map((mc) => ({
      module_code: String(mc.module_code),
      coverage_qty: Number(mc.coverage_qty),
      overlap_mode: (mc.overlap_mode === "dedicated_sample" ? "dedicated_sample" : "allow_overlap") as
        | "allow_overlap"
        | "dedicated_sample",
      unit_cents: Number(mc.unit_cents ?? 0),
      subtotal_cents: Number(mc.subtotal_cents ?? 0),
      pricing_snapshot: (mc.pricing_snapshot ?? {}) as Record<string, unknown>,
    }));

    const validated = await validateServiceGroupEligibility(db, orgId, {
      cart_id: cartId,
      service_type: grp.service_type as CartServiceType,
      catalog_product_type_id: String(grp.catalog_product_type_id),
      reference_sample_id: grp.reference_sample_id ? String(grp.reference_sample_id) : null,
      expected_inbound_qty: Number(grp.expected_inbound_qty),
      purchased_base_inspection_qty: Number(grp.purchased_base_inspection_qty),
      is_full_batch_inbound: Boolean(grp.is_full_batch_inbound),
      optional_variant_matrix: grp.optional_variant_matrix as Array<Record<string, unknown>>,
      structure_answers: grp.structure_answers as Record<string, unknown>,
      preset: (grp.preset ?? "custom") as CartPreset,
      customer_authorized_destructive: Boolean(grp.customer_authorized_destructive),
      archive_new_golden_samples: Number(grp.archive_new_golden_samples ?? 0),
      module_coverages: covs,
    });
    const previousVideo = covs.find(cov => cov.module_code === "M10")?.pricing_snapshot.commercial_video_spec;
    const currentVideo = validated.resolved_coverages.find(cov => cov.module_code === "M10")?.pricing_snapshot.commercial_video_spec;
    if (previousVideo && !isDeepStrictEqual(previousVideo, currentVideo)) executionScopeChanged = true;
    const previousMeasurement = covs.find(cov => cov.module_code === "M02")?.pricing_snapshot.measurement_template_version_id;
    if (validated.measurement_execution && typeof previousMeasurement === "string" &&
      previousMeasurement !== validated.measurement_execution.template_version_id) {
      executionScopeChanged = true;
    }
    const previousReference = covs.find(cov => cov.module_code === "M02")?.pricing_snapshot.measurement_reference_id;
    if (previousReference && previousReference !== validated.measurement_execution?.reference?.benchmark_id) executionScopeChanged = true;
    const previousWeighing = covs.find(cov => cov.module_code === "M05")?.pricing_snapshot.weighing_check_version;
    if (validated.weighing_execution && typeof previousWeighing === "number" &&
      previousWeighing !== validated.weighing_execution.knowledge_check_version) {
      executionScopeChanged = true;
    }
    for (const procedure of validated.visual_inspections ?? []) {
      const previous = covs.find(cov => cov.module_code === procedure.module_code)?.pricing_snapshot;
      if (Array.isArray(previous?.visual_check_versions) && (
        JSON.stringify(previous.visual_check_versions) !== JSON.stringify(procedure.checks.flatMap(check =>
          check.additional_method ? [check.knowledge_check_version, check.additional_method.knowledge_check_version] : [check.knowledge_check_version])) ||
        previous.studio_light_description !== procedure.studio_light_description ||
        previous.procedure_billing_unit !== procedure.billing_unit ||
        previous.functional_test_minimum_cycles !== procedure.checks[0]?.minimum_cycles
      )) executionScopeChanged = true;
    }

    const prevGroupTotal = grp.quoted_total_cents !== null && grp.quoted_total_cents !== undefined
      ? Number(grp.quoted_total_cents)
      : null;

    await db.query(
      `UPDATE commerce_service_groups
       SET pricing_book_version_id = $3,
           pricing_quote_id = NULL,
           quoted_total_cents = $4,
           locked_benchmark_version = $5,
           manual_quote_required = $6,
           manual_quote_reasons = $7::jsonb,
           updated_at = now()
       WHERE id = $1 AND org_id = $2`,
      [
        String(grp.id),
        orgId,
        validated.resolved_book_version_id,
        validated.resolved_total_cents,
        validated.locked_benchmark_version,
        validated.manual_quote_required,
        JSON.stringify(validated.manual_quote_reasons),
      ],
    );

    await db.query(`DELETE FROM commerce_group_module_coverages WHERE service_group_id = $1 AND org_id = $2`, [
      String(grp.id),
      orgId,
    ]);
    for (const cov of validated.resolved_coverages) {
      await db.query(
        `INSERT INTO commerce_group_module_coverages (
           service_group_id, org_id, module_code, coverage_qty, overlap_mode,
           unit_cents, subtotal_cents, pricing_snapshot
         ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8::jsonb)`,
        [
          String(grp.id),
          orgId,
          cov.module_code,
          cov.coverage_qty,
          cov.overlap_mode,
          cov.unit_cents,
          cov.subtotal_cents,
          JSON.stringify(cov.pricing_snapshot),
        ],
      );
    }

    totalExpectedInbound += Number(grp.expected_inbound_qty);
    totalPurchasedBase += Number(grp.purchased_base_inspection_qty);
    if (validated.manual_quote_required || validated.resolved_total_cents === null) {
      anyManualQuote = true;
      manualReasons.push(...validated.manual_quote_reasons);
    } else {
      groupsSubtotalCents += validated.resolved_total_cents;
    }

    groupBreakdowns.push({
      group_id: String(grp.id),
      group_label: String(grp.group_label),
      service_type: String(grp.service_type),
      catalog_code: String(grp.catalog_code),
      expected_inbound_qty: Number(grp.expected_inbound_qty),
      purchased_base_inspection_qty: Number(grp.purchased_base_inspection_qty),
      previous_subtotal_cents: prevGroupTotal,
      subtotal_cents: validated.resolved_total_cents,
      manual_quote_required: validated.manual_quote_required,
      manual_quote_reasons: validated.manual_quote_reasons,
      structure_quote_status: validated.structure_quote_status,
      ...(validated.priced_structure ? { priced_structure: validated.priced_structure } : {}),
      ...(validated.variants ? { variants: validated.variants } : {}),
      ...(validated.commercial_videos ? { commercial_videos: validated.commercial_videos } : {}),
      ...(validated.measurement_execution ? { measurement_execution: validated.measurement_execution } : {}),
      ...(validated.weighing_execution !== undefined ? { weighing_execution: validated.weighing_execution } : {}),
      ...(validated.visual_inspections?.length ? { visual_inspections: validated.visual_inspections } : {}),
      ...(validated.variant_module_coverages ? { variant_module_coverages: validated.variant_module_coverages } : {}),
      line_items: validated.structure_quote_status && validated.structure_quote_status !== "eligible" ? [] : validated.line_items,
    });
  }

  // §57.4 Single checkout-scoped fixed fee & minimum order top-up (NEVER duplicated across split groups/tasks!)
  const maxOnlineQty = Number(rawBook.max_online_quantity ?? 300);
  if (totalPurchasedBase > maxOnlineQty) {
    anyManualQuote = true;
    manualReasons.push(
      `Checkout total purchased quantity (${totalPurchasedBase}) exceeds online checkout ceiling (${maxOnlineQty}).`,
    );
  }
  const orderFixedFeeCents = anyManualQuote ? 0 : Number(rawBook.order_fixed_fee_cents ?? 0);
  const afterFixed = groupsSubtotalCents + orderFixedFeeCents;
  const minOrderCents = Number(rawBook.minimum_order_cents ?? 0);
  const minimumTopupCents =
    !anyManualQuote && minOrderCents > 0 && afterFixed > 0 && afterFixed < minOrderCents
      ? minOrderCents - afterFixed
      : 0;
  const maxOnlineTotalCents = Number(rawBook.max_online_total_cents ?? 5_000_000);
  let totalCents = anyManualQuote ? null : afterFixed + minimumTopupCents;
  if (totalCents !== null && totalCents > maxOnlineTotalCents) {
    anyManualQuote = true;
    manualReasons.push(`Checkout total (${totalCents} cents) exceeds online checkout ceiling (${maxOnlineTotalCents} cents).`);
    totalCents = null;
  }

  const groupDrifted = groupBreakdowns.some(
    (g) => g.previous_subtotal_cents !== null && g.subtotal_cents !== g.previous_subtotal_cents,
  );
  const totalDrifted = prevTotalCents !== null && totalCents !== null && prevTotalCents !== totalCents;
  const bookChanged = prevBookVersionId !== null && prevBookVersionId !== effectiveVer.version_id;
  const priceChanged = groupDrifted || totalDrifted || bookChanged || executionScopeChanged;

  if (input.require_acks && priceChanged && !input.confirm_price_change) {
    throw new Problem(
      "PRICE_CHANGED_RECONFIRM_REQUIRED",
      "The price or approved measurement template has changed. Review the updated quote and scope, then confirm.",
      409,
    );
  }
  if (input.require_acks && anyManualQuote) {
    throw new Problem(
      "MANUAL_QUOTE_REQUIRED",
      manualReasons.join(" ") || "Cart contains items requiring structured manual staff quote.",
      422,
    );
  }

  const summary = {
    cart_id: cartId,
    book_id: effectiveVer.book_id,
    book_version_id: effectiveVer.version_id,
    book_version: effectiveVer.version,
    currency: "USD" as const,
    total_expected_inbound_qty: totalExpectedInbound,
    total_purchased_base_qty: totalPurchasedBase,
    groups_subtotal_cents: anyManualQuote ? null : groupsSubtotalCents,
    order_fixed_fee_cents: orderFixedFeeCents,
    minimum_order_cents: minOrderCents,
    minimum_topup_cents: minimumTopupCents,
    total_cents: anyManualQuote ? null : totalCents,
    manual_quote_required: anyManualQuote,
    manual_quote_reasons: manualReasons,
    price_changed: priceChanged,
    previous_total_cents: prevTotalCents,
    groups: groupBreakdowns,
    report_locale_set: bundle.cart.report_locale_set,
    primary_report_locale: bundle.cart.primary_report_locale,
    post_inspection_charges: {
      domestic_shipping: {
        status: "estimated_later" as const,
        amount_cents: null,
        label_zh: "国内退货或寄往集运仓快递费于验货打包称重后另计（非 $0 包邮）",
        label_en: "Domestic China return or forwarder shipping is quoted after packing & weight (never $0)",
      },
      storage: {
        free_days: Number(serviceRules.free_storage_days_default ?? 15),
        overdue_daily_cents:
          typeof serviceRules.overdue_storage_daily_cents === "number"
            ? serviceRules.overdue_storage_daily_cents
            : null,
        label_zh: "正式报告发布起享 15 个自然日免费保管；确认样另按独立保管合同计费",
        label_en: "15 calendar free days after published report; Golden Samples require separate paid custody contracts",
      },
    },
    disclosures: [
      "Inspections cover only commissioned sample units and do NOT issue factory batch quality or AQL compliance certificates.",
      "Domestic return/forwarder freight and extended storage are excluded from upfront inspection checkout totals.",
    ],
  };

  return { summary, bundle: await loadOwnedCartBundle(db, orgId, cartId) };
}

export async function addCartFromProductHistory(
  db: DB,
  actor: Actor,
  rawInput: z.infer<typeof addCartFromHistorySchema>,
) {
  const input = addCartFromHistorySchema.parse(rawInput);
  const orgId = organization(actor);
  await assertOrgCommerceActive(db, orgId);

  const hist = firstRow(
    await db.query<Record<string, any>>(
      `SELECT h.*, pt.code AS catalog_code, pt.applicable_module_codes
       FROM customer_product_history h
       JOIN catalog_product_types pt ON pt.id = h.catalog_product_type_id
       WHERE h.id = $1 AND h.org_id = $2`,
      [input.history_product_id, orgId],
    ),
  );
  guard(hist, "HISTORY_PRODUCT_NOT_FOUND", "Customer product history item not found.", 404);
  guard(!hist.archived, "HISTORY_PRODUCT_ARCHIVED", "Archived history item must be restored before reordering.", 409);

  let targetCartId = input.cart_id;
  if (!targetCartId) {
    const active = await ensureActiveCustomerCart(db, actor);
    targetCartId = String(active.cart!.id);
  }
  await assertCartEditableForGroupMutation(db, targetCartId, orgId);

  const baseQty = input.purchased_base_inspection_qty ?? input.expected_inbound_qty;
  const catalogSnapshot = await getCustomerCommerceCatalog(db, actor);
  const activePt = catalogSnapshot.product_types.find((p) => p.id === String(hist.catalog_product_type_id));
  guard(
    activePt,
    "CATEGORY_NOT_ACTIVE",
    `Catalog product type '${String(hist.catalog_code)}' is no longer active or capability-ready for reordering.`,
    422,
  );

  const allowedSet = new Set(activePt.applicable_module_codes);
  const candidateModCodes = input.reuse_modules
    ? Array.isArray(hist.default_module_codes)
      ? (hist.default_module_codes as string[])
      : []
    : [];
  const skippedUnavailableModules: string[] = [];
  const coveragesToAdd: z.infer<typeof cartModuleCoverageInputSchema>[] = [];

  for (const modCode of candidateModCodes) {
    if (modCode === "M01") continue;
    if (!allowedSet.has(modCode)) {
      skippedUnavailableModules.push(modCode);
      continue;
    }
    coveragesToAdd.push({
      module_code: modCode,
      coverage_qty: baseQty,
      overlap_mode: "allow_overlap",
      unit_cents: 0,
      subtotal_cents: 0,
    });
  }

  const refSampleId =
    input.service_type === "reference_match"
      ? (input.reference_sample_id ?? (hist.reference_sample_id ? String(hist.reference_sample_id) : null))
      : null;

  const validated = await validateServiceGroupEligibility(db, orgId, {
    cart_id: targetCartId,
    service_type: input.service_type,
    catalog_product_type_id: String(hist.catalog_product_type_id),
    reference_sample_id: refSampleId,
    expected_inbound_qty: input.expected_inbound_qty,
    purchased_base_inspection_qty: baseQty,
    is_full_batch_inbound: input.is_full_batch_inbound ?? input.expected_inbound_qty > baseQty,
    structure_answers: input.reuse_spec_snapshot ? (hist.spec_snapshot ?? {}) : {},
    preset: coveragesToAdd.length > 0 ? "custom" : "basic",
    module_coverages: coveragesToAdd,
  });

  const existingCount = firstRow(
    await db.query<{ cnt: string }>(
      `SELECT count(*)::text AS cnt FROM commerce_service_groups WHERE cart_id = $1 AND org_id = $2`,
      [targetCartId, orgId],
    ),
  );
  const groupLabel =
    (typeof hist.display_alias === "string" && hist.display_alias.trim()) ||
    `${activePt.name_en} Group ${Number(existingCount?.cnt ?? "0") + 1}`;

  // Reuse only confirmed specs, catalog reference & supplier alias — NEVER copy historical order/item/payment IDs or prices!
  const inserted = firstRow(
    await db.query<Record<string, any>>(
      `INSERT INTO commerce_service_groups (
         cart_id, org_id, service_type, group_label, catalog_product_type_id,
         history_product_id, reference_sample_id, optional_sku_ref, optional_supplier_alias,
         structure_answers, expected_inbound_qty, purchased_base_inspection_qty, is_full_batch_inbound,
         sampling_strategy, preset, locked_benchmark_version, manual_quote_required, manual_quote_reasons,
         pricing_book_version_id, quoted_total_cents
       ) VALUES (
         $1, $2, $3, $4, $5, $6, $7, $8, $9, $10::jsonb, $11, $12, $13, 'full', $14, $15, $16, $17::jsonb, $18, $19
       )
       RETURNING *`,
      [
        targetCartId,
        orgId,
        input.service_type,
        groupLabel,
        hist.catalog_product_type_id,
        hist.id,
        refSampleId,
        hist.external_sku_ref ?? null,
        hist.supplier_alias ?? null,
        JSON.stringify(input.reuse_spec_snapshot ? (hist.spec_snapshot ?? {}) : {}),
        input.expected_inbound_qty,
        baseQty,
        input.expected_inbound_qty > baseQty,
        coveragesToAdd.length > 0 ? "custom" : "basic",
        validated.locked_benchmark_version,
        validated.manual_quote_required,
        JSON.stringify(validated.manual_quote_reasons),
        validated.resolved_book_version_id,
        validated.resolved_total_cents,
      ],
    ),
  )!;

  for (const cov of validated.resolved_coverages) {
    await db.query(
      `INSERT INTO commerce_group_module_coverages (
         service_group_id, org_id, module_code, coverage_qty, overlap_mode,
         unit_cents, subtotal_cents, pricing_snapshot
       ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8::jsonb)`,
      [
        String(inserted.id),
        orgId,
        cov.module_code,
        cov.coverage_qty,
        cov.overlap_mode,
        cov.unit_cents,
        cov.subtotal_cents,
        JSON.stringify(cov.pricing_snapshot),
      ],
    );
  }

  await db.query(
    `UPDATE commerce_carts SET status = 'draft', revision = revision + 1, updated_at = now() WHERE id = $1 AND org_id = $2`,
    [targetCartId, orgId],
  );

  return {
    cart_id: targetCartId,
    service_group: { ...inserted, module_coverages: validated.resolved_coverages },
    skipped_unavailable_modules: skippedUnavailableModules,
    repriced_at: new Date().toISOString(),
  };
}

export async function prepareCartCheckout(
  db: DB,
  actor: Actor,
  rawInput: z.infer<typeof cartCheckoutSchema>,
) {
  const input = cartCheckoutSchema.parse(rawInput);
  const orgId = organization(actor);
  await assertOrgCommerceActive(db, orgId);

  await updateCommerceCart(db, actor, input.cart_id, {
    ...(input.report_locale_set ? { report_locale_set: input.report_locale_set } : {}),
    ...(input.primary_report_locale ? { primary_report_locale: input.primary_report_locale } : {}),
    ...(input.terms_version_id !== undefined ? { terms_version_id: input.terms_version_id } : {}),
    acknowledgements: input.acknowledgements,
  });

  const { summary, bundle } = await repriceCommerceCart(db, actor, input.cart_id, {
    require_acks: true,
    confirm_price_change: input.confirm_price_change,
    terms_version_id: input.terms_version_id ?? null,
  });

  const [latestTerms] = await currentTerms(db, ["terms"]);
  const resolvedTermsId = input.terms_version_id ?? latestTerms?.id ?? null;
  const globalCfg = await stripeSettingsFromDb(db);
  if (globalCfg.environment === "live") await requireProductionCommerce(db, summary.book_version_id);
  const primaryMerchant = await resolvePrimaryActiveMerchant(db, "stripe", globalCfg.environment);

  const frozenSnapshot = {
    frozen_at: new Date().toISOString(),
    book_id: summary.book_id,
    book_version_id: summary.book_version_id,
    book_version: summary.book_version,
    total_cents: summary.total_cents,
    groups_subtotal_cents: summary.groups_subtotal_cents,
    order_fixed_fee_cents: summary.order_fixed_fee_cents,
    minimum_topup_cents: summary.minimum_topup_cents,
    currency: "USD",
    terms_version_id: resolvedTermsId,
    report_locale_set: bundle.cart.report_locale_set,
    primary_report_locale: bundle.cart.primary_report_locale,
    acknowledgements: bundle.cart.acknowledgements,
    groups: summary.groups,
  };

  const expiresAt = new Date(Date.now() + 72 * 60 * 60 * 1000).toISOString();
  await db.query(
    `UPDATE commerce_carts
     SET status = 'quoted',
         terms_version_id = COALESCE($3, terms_version_id),
         selected_legal_entity_id = COALESCE($7, selected_legal_entity_id),
         selected_merchant_instance_id = COALESCE($8, selected_merchant_instance_id),
         storage_policy_snapshot = $4::jsonb,
         frozen_quote_snapshot = $5::jsonb,
         frozen_at = now(),
         expires_at = $6::timestamptz,
         revision = revision + 1,
         updated_at = now()
     WHERE id = $1 AND org_id = $2`,
    [
      input.cart_id,
      orgId,
      resolvedTermsId,
      JSON.stringify(summary.post_inspection_charges.storage),
      JSON.stringify(frozenSnapshot),
      expiresAt,
      primaryMerchant?.legal_entity_id ?? null,
      primaryMerchant?.id ?? null,
    ],
  );

  await audit(db, actor, "commerce_cart.checkout_prepared", "commerce_cart", input.cart_id, {
    total_cents: summary.total_cents,
    book_version_id: summary.book_version_id,
    group_count: summary.groups.length,
    report_locale_set: bundle.cart.report_locale_set,
  });

  return {
    cart: (await loadOwnedCartBundle(db, orgId, input.cart_id)).cart,
    summary,
    expires_at: expiresAt,
    // TASK-205 prepares & validates checkout scope/quote; actual payment charge execution & webhook settlement stay strictly in TASK-207!
    payment_handoff: {
      ready_for_payment: true,
      target_task: "TASK-207",
      settlement_status: "awaiting_payment_execution",
      total_cents: summary.total_cents,
      currency: "USD",
    },
  };
}
