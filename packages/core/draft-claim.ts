import { z } from "zod";
import type { DB } from "../db";
import { audit, guard, hash, lock, organization, Problem, type Actor } from "./common";
import {
  addCartServiceGroup,
  createCommerceCart,
  getCommerceCart,
} from "./commerce-domain";
import {
  assertOrgCommerceActive,
  listCustomerCallableGoldenSamples,
  repriceCommerceCart,
  type CartCommerceLocale,
  type CartPreset,
  type CartServiceType,
} from "./commerce-cart";
import { toLegacyDbLocale } from "./locale-contract";
import {
  applyPricingBookTranslations,
  calculateUnifiedQuote,
  loadCatalogPricingContext,
  resolveCurrentEffectiveVersion,
  type BillingUnit,
  type PricingLineItem,
} from "./pricing-engine";
import {
  draftTokenSchema,
  resolvePresetModules,
  type PublicEstimateInput,
} from "./public-estimator";

export const DRAFT_CLAIM_STRATEGIES = [
  "claim_new",
  "merge",
  "replace",
  "keep_separate",
] as const;
export type DraftClaimStrategy = (typeof DRAFT_CLAIM_STRATEGIES)[number];

export const DISCONTINUED_ACTIONS = [
  "none",
  "remove_affected",
  "manual_quote_handoff",
] as const;
export type DiscontinuedAction = (typeof DISCONTINUED_ACTIONS)[number];

export const previewDraftClaimSchema = z
  .object({
    draft_token: draftTokenSchema,
    group_benchmark_bindings: z.record(z.string().min(1).max(64), z.string().uuid()).optional(),
  })
  .strict();

export const claimAnonymousDraftSchema = z
  .object({
    draft_token: draftTokenSchema,
    strategy: z.enum(DRAFT_CLAIM_STRATEGIES).default("claim_new"),
    expected_draft_revision: z.number().int().min(1).optional(),
    expected_existing_cart_id: z.string().uuid().optional(),
    expected_existing_cart_revision: z.number().int().min(1).optional(),
    acknowledge_price_change: z.boolean().default(false),
    acknowledge_expired_restore: z.boolean().default(false),
    discontinued_action: z.enum(DISCONTINUED_ACTIONS).default("none"),
    group_benchmark_bindings: z.record(z.string().min(1).max(64), z.string().uuid()).optional(),
    preserve_ui_locale: z.boolean().default(true),
  })
  .strict();

type AnonymousDraftRow = {
  id: string;
  token_hash: string;
  session_binding_hash: string;
  locale: CartCommerceLocale;
  mode: "quick" | "advanced";
  source_route: string;
  draft_payload: PublicEstimateInput;
  last_book_id: string | null;
  last_book_version_id: string | null;
  last_book_version: number | null;
  last_currency: string;
  last_total_cents: number | null;
  last_manual_quote_required: boolean;
  last_estimate_snapshot: Record<string, any>;
  status: "active" | "expired" | "revoked" | "claimed";
  revision: number;
  expires_at: Date;
  claimed_by_user_id: string | null;
  claimed_org_id: string | null;
  claimed_cart_id: string | null;
  claim_strategy: DraftClaimStrategy | null;
  claimed_at: Date | null;
  created_at: Date;
  updated_at: Date;
};

type ExistingCartSummary = {
  cart_id: string;
  status: string;
  revision: number;
  service_group_count: number;
  total_purchased_base_qty: number;
  total_expected_inbound_qty: number;
  ui_locale_at_creation: CartCommerceLocale;
  updated_at: string;
};

export type DiscontinuedModuleDetail = {
  module_code: string;
  option_code: string;
  reason_code: string;
  reason_zh: string;
  reason_en: string;
};

export type ModuleDiffDetail = {
  code: string;
  module_code: string | null;
  option_code: string;
  old_quantity: number | null;
  new_quantity: number | null;
  old_unit_cents: number | null;
  new_unit_cents: number | null;
  old_amount_cents: number | null;
  new_amount_cents: number | null;
  delta_cents: number | null;
};

export type EvaluatedDraftGroup = {
  group_id: string;
  service_type: CartServiceType;
  product_type_code: string;
  catalog_product_type_id: string | null;
  product_type_name_zh: string | null;
  product_type_name_en: string | null;
  base_qty: number;
  structure_answers?: Record<string, boolean>;
  preset: CartPreset;
  customer_authorized_destructive: boolean;
  archive_new_golden_samples: number;
  claimability: "claimable" | "partially_available" | "unavailable" | "benchmark_selection_required";
  unavailable_reason_code: string | null;
  unavailable_reason_zh: string | null;
  unavailable_reason_en: string | null;
  saved_subtotal_cents: number | null;
  current_subtotal_cents: number | null;
  delta_cents: number | null;
  manual_quote_required: boolean;
  manual_quote_reasons: string[];
  discontinued_modules: DiscontinuedModuleDetail[];
  changed_modules: ModuleDiffDetail[];
  valid_modules: z.infer<ReturnType<typeof resolvePresetModules> extends (infer T)[] ? z.ZodType<T> : never>[];
  valid_line_items: PricingLineItem[];
  bound_reference_sample_id: string | null;
  callable_benchmarks: Array<{
    reference_sample_id: string;
    item_code: string;
    version: number;
    category_slug: string;
    expires_at: string | null;
  }>;
};

export type DraftLiveEvaluation = {
  pricing_unavailable: boolean;
  current_book_version_id: string | null;
  current_book_version: number | null;
  saved_book_version_id: string | null;
  saved_book_version: number | null;
  saved_total_cents: number | null;
  current_total_cents: number | null;
  current_claimable_total_cents: number | null;
  delta_cents: number | null;
  currency: string;
  book_version_changed: boolean;
  price_changed: boolean;
  surviving_rate_changed: boolean;
  order_fixed_fee_cents: number;
  minimum_topup_cents: number;
  manual_quote_required: boolean;
  manual_quote_reasons: string[];
  has_unavailable_or_discontinued: boolean;
  has_benchmark_blocker: boolean;
  requires_benchmark_selection: boolean;
  affected_lines: Array<{
    group_id: string;
    product_type_code: string;
    module_code: string | null;
    reason_code: string;
    reason_zh: string;
    reason_en: string;
  }>;
  groups: EvaluatedDraftGroup[];
};

function firstRow<T>(res: { rows: T[] }): T | null {
  return res.rows[0] ?? null;
}

function applyRoundingCount(value: number, mode: "ceil" | "round" | "floor"): number {
  if (mode === "floor") return Math.max(1, Math.floor(value));
  if (mode === "round") return Math.max(1, Math.round(value));
  return Math.max(1, Math.ceil(value));
}

function requireValidBrowserSession(browserSessionKey: string): string {
  const trimmed = browserSessionKey.trim();
  guard(trimmed.length >= 8, "DRAFT_NOT_FOUND", "Anonymous estimate draft not found for current browser session.", 404);
  return hash(trimmed);
}

async function findActiveNonEmptyCart(
  db: DB,
  orgId: string,
  forUpdate = false,
): Promise<ExistingCartSummary | null> {
  const lockSql = forUpdate ? " FOR UPDATE OF c" : "";
  const rows = (
    await db.query<{
      id: string;
      status: string;
      revision: number;
      ui_locale_at_creation: CartCommerceLocale;
      updated_at: Date;
      service_group_count: number;
      total_purchased_base_qty: number;
      total_expected_inbound_qty: number;
    }>(
      `SELECT c.id, c.status, c.revision, c.ui_locale_at_creation, c.updated_at,
              (SELECT count(*)::int FROM commerce_service_groups g WHERE g.cart_id = c.id AND g.org_id = c.org_id) AS service_group_count,
              COALESCE((SELECT sum(g.purchased_base_inspection_qty)::int FROM commerce_service_groups g WHERE g.cart_id = c.id AND g.org_id = c.org_id), 0) AS total_purchased_base_qty,
              COALESCE((SELECT sum(g.expected_inbound_qty)::int FROM commerce_service_groups g WHERE g.cart_id = c.id AND g.org_id = c.org_id), 0) AS total_expected_inbound_qty
       FROM commerce_carts c
       WHERE c.org_id = $1 AND c.status IN ('draft', 'quoted') AND c.source_manual_quote_id IS NULL
       ORDER BY c.updated_at DESC${lockSql}`,
      [orgId],
    )
  ).rows;

  const nonEmpty = rows.find((r) => Number(r.service_group_count) > 0);
  if (!nonEmpty) return null;
  return {
    cart_id: nonEmpty.id,
    status: nonEmpty.status,
    revision: Number(nonEmpty.revision),
    service_group_count: Number(nonEmpty.service_group_count),
    total_purchased_base_qty: Number(nonEmpty.total_purchased_base_qty),
    total_expected_inbound_qty: Number(nonEmpty.total_expected_inbound_qty),
    ui_locale_at_creation: nonEmpty.ui_locale_at_creation,
    updated_at: nonEmpty.updated_at.toISOString(),
  };
}

async function checkCategoryTemplateCaps(
  db: DB,
  categoryId: string,
  serviceType: CartServiceType,
): Promise<{ ready: boolean; code: string | null }> {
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
  if (tplRows.length === 0) return { ready: false, code: "TEMPLATE_NOT_APPROVED" };
  if (!tplRows.some((r) => r.has_caps && r.all_caps_valid)) {
    return { ready: false, code: "CAPABILITY_NOT_READY" };
  }
  return { ready: true, code: null };
}

function buildModuleDiffs(
  savedLineItems: Array<Record<string, any>>,
  liveLineItems: PricingLineItem[],
): ModuleDiffDetail[] {
  const diffs: ModuleDiffDetail[] = [];
  const savedByKey = new Map<string, Record<string, any>>();
  for (const li of savedLineItems) {
    savedByKey.set(`${String(li.module_code ?? "")}:${String(li.option_code ?? "")}:${String(li.code ?? "")}`, li);
  }
  const liveByKey = new Map<string, PricingLineItem>();
  for (const li of liveLineItems) {
    liveByKey.set(`${String(li.module_code ?? "")}:${String(li.option_code ?? "")}:${String(li.code ?? "")}`, li);
  }
  const allKeys = new Set([...savedByKey.keys(), ...liveByKey.keys()]);
  for (const key of allKeys) {
    const prev = savedByKey.get(key);
    const curr = liveByKey.get(key);
    const oldAmt = prev ? Number(prev.amount_cents ?? 0) : null;
    const newAmt = curr ? Number(curr.amount_cents ?? 0) : null;
    const oldUnit = prev ? Number(prev.unit_cents ?? 0) : null;
    const newUnit = curr ? Number(curr.unit_cents ?? 0) : null;
    const oldQty = prev ? Number(prev.quantity ?? 0) : null;
    const newQty = curr ? Number(curr.quantity ?? 0) : null;
    if (oldAmt !== newAmt || oldUnit !== newUnit || oldQty !== newQty) {
      diffs.push({
        code: String(curr?.code ?? prev?.code ?? ""),
        module_code: curr?.module_code ?? prev?.module_code ?? null,
        option_code: String(curr?.option_code ?? prev?.option_code ?? ""),
        old_quantity: oldQty,
        new_quantity: newQty,
        old_unit_cents: oldUnit,
        new_unit_cents: newUnit,
        old_amount_cents: oldAmt,
        new_amount_cents: newAmt,
        delta_cents: oldAmt !== null && newAmt !== null ? newAmt - oldAmt : null,
      });
    }
  }
  return diffs;
}

export async function evaluateDraftAgainstLiveCatalog(
  db: DB,
  actor: Actor,
  draftRow: AnonymousDraftRow,
  benchmarkBindings: Record<string, string> = {},
): Promise<DraftLiveEvaluation> {
  const effectiveVer = await resolveCurrentEffectiveVersion(db);
  const savedSnap = (draftRow.last_estimate_snapshot ?? {}) as Record<string, any>;
  const savedGroupsArr = Array.isArray(savedSnap.groups) ? (savedSnap.groups as Array<Record<string, any>>) : [];
  const savedGroupById = new Map<string, Record<string, any>>(
    savedGroupsArr.map((g) => [String(g.group_id), g]),
  );

  if (!effectiveVer) {
    return {
      pricing_unavailable: true,
      current_book_version_id: null,
      current_book_version: null,
      saved_book_version_id: draftRow.last_book_version_id,
      saved_book_version: draftRow.last_book_version,
      saved_total_cents: draftRow.last_total_cents,
      current_total_cents: null,
      current_claimable_total_cents: null,
      delta_cents: null,
      currency: draftRow.last_currency || "USD",
      book_version_changed: false,
      price_changed: false,
      surviving_rate_changed: false,
      order_fixed_fee_cents: 0,
      minimum_topup_cents: 0,
      manual_quote_required: false,
      manual_quote_reasons: ["No published unified pricing book is currently effective."],
      has_unavailable_or_discontinued: false,
      has_benchmark_blocker: false,
      requires_benchmark_selection: false,
      affected_lines: [],
      groups: [],
    };
  }

  const bookSnap = await applyPricingBookTranslations(
    db,
    effectiveVer.book_id,
    effectiveVer.effective_snapshot,
    { verifyFrozenSource: true },
  );
  const perGroupBook: Record<string, any> = {
    ...bookSnap,
    order_fixed_fee_cents: 0,
    minimum_order_cents: 0,
    discount_rules: [],
  };
  const modRates = (bookSnap.module_rates ?? {}) as Record<
    string,
    { default_option?: string; billing_unit?: BillingUnit; options?: Record<string, { unit_cents: number; manual_quote?: boolean }> }
  >;
  const currency = String(bookSnap.currency ?? "USD");

  const validCapabilities = new Set(
    (
      await db.query<{ code: string }>(
        `SELECT code FROM capabilities WHERE approved_by IS NOT NULL AND revoked_at IS NULL`,
      )
    ).rows.map((r) => r.code),
  );
  const modRows = (
    await db.query<{ code: string; status: string; requires_capability_codes: string[] }>(
      `SELECT code, status, requires_capability_codes FROM inspection_modules`,
    )
  ).rows;
  const modDbMap = new Map(modRows.map((m) => [m.code, m]));

  const goldenSamplesCache = new Map<
    string,
    Awaited<ReturnType<typeof listCustomerCallableGoldenSamples>>
  >();

  const evaluatedGroups: EvaluatedDraftGroup[] = [];
  const affectedLines: DraftLiveEvaluation["affected_lines"] = [];
  const allManualReasons: string[] = [];
  let anyManualQuote = false;
  let hasUnavailableOrDiscontinued = false;
  let hasBenchmarkBlocker = false;
  let requiresBenchmarkSelection = false;
  let survivingRateChanged = false;
  let claimableSubtotalCents = 0;
  let indicativeSubtotalCents = 0;

  for (const grp of draftRow.draft_payload.service_groups) {
    const savedGrp = savedGroupById.get(grp.group_id);
    const savedSubtotal = savedGrp && typeof savedGrp.subtotal_cents === "number" ? Number(savedGrp.subtotal_cents) : null;
    const savedLineItems = Array.isArray(savedGrp?.line_items) ? (savedGrp!.line_items as Array<Record<string, any>>) : [];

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
         WHERE pt.code = $1`,
        [grp.product_type_code],
      ),
    );

    const m01Db = modDbMap.get("M01");
    const m01Ready =
      Boolean(m01Db) &&
      m01Db!.status === "published" &&
      (m01Db!.requires_capability_codes ?? []).every((c) => validCapabilities.has(c));

    let groupFailCode: string | null = null;
    let groupFailZh: string | null = null;
    let groupFailEn: string | null = null;

    if (!ptRow) {
      groupFailCode = "CATALOG_PRODUCT_NOT_FOUND";
      groupFailZh = `标准品类 '${grp.product_type_code}' 不存在或已下线。`;
      groupFailEn = `Catalog product type '${grp.product_type_code}' was not found or has been removed.`;
    } else if (
      ptRow.category_status.toUpperCase() !== "ACTIVE" ||
      ptRow.status !== "published" ||
      !ptRow.public_sellable
    ) {
      groupFailCode = "CATEGORY_NOT_ACTIVE";
      groupFailZh = `商品品类 '${ptRow.name_zh}' 已停售或未开放。`;
      groupFailEn = `Product type '${ptRow.name_en}' is currently inactive or discontinued.`;
    } else if (ptRow.capability_status !== "ready") {
      groupFailCode = "CAPABILITY_NOT_READY";
      groupFailZh = `商品品类 '${ptRow.name_zh}' 对应质检能力暂未就绪。`;
      groupFailEn = `Warehouse capability for '${ptRow.name_en}' is not ready.`;
    } else if (!m01Ready) {
      groupFailCode = "MODULE_NOT_APPROVED";
      groupFailZh = "基础质检模块 M01 当前未开放或缺少核准能力。";
      groupFailEn = "Base inspection module M01 is currently unavailable.";
    } else {
      const tplCheck = await checkCategoryTemplateCaps(db, ptRow.category_id, grp.service_type);
      if (!tplCheck.ready) {
        groupFailCode = tplCheck.code;
        groupFailZh = `服务 '${grp.service_type}' 在 '${ptRow.name_zh}' 下缺少已发布模板或核准能力。`;
        groupFailEn = `Service '${grp.service_type}' lacks an approved published template or capability for '${ptRow.name_en}'.`;
      }
    }

    if (groupFailCode) {
      hasUnavailableOrDiscontinued = true;
      affectedLines.push({
        group_id: grp.group_id,
        product_type_code: grp.product_type_code,
        module_code: null,
        reason_code: groupFailCode,
        reason_zh: groupFailZh!,
        reason_en: groupFailEn!,
      });
      evaluatedGroups.push({
        group_id: grp.group_id,
        service_type: grp.service_type,
        product_type_code: grp.product_type_code,
        catalog_product_type_id: ptRow?.id ?? null,
        product_type_name_zh: ptRow?.name_zh ?? null,
        product_type_name_en: ptRow?.name_en ?? null,
        base_qty: grp.base_qty,
        preset: grp.preset,
        customer_authorized_destructive: grp.customer_authorized_destructive,
        archive_new_golden_samples: grp.archive_new_golden_samples,
        claimability: "unavailable",
        unavailable_reason_code: groupFailCode,
        unavailable_reason_zh: groupFailZh,
        unavailable_reason_en: groupFailEn,
        saved_subtotal_cents: savedSubtotal,
        current_subtotal_cents: null,
        delta_cents: null,
        manual_quote_required: false,
        manual_quote_reasons: [],
        discontinued_modules: [],
        changed_modules: [],
        valid_modules: [],
        valid_line_items: [],
        bound_reference_sample_id: null,
        callable_benchmarks: [],
      });
      continue;
    }

    const applicableCodes = Array.isArray(ptRow!.applicable_module_codes) ? ptRow!.applicable_module_codes : [];
    const requestedModules = resolvePresetModules(grp, bookSnap, ptRow!.category_slug, applicableCodes);
    const validModules: typeof requestedModules = [];
    const discontinuedModules: DiscontinuedModuleDetail[] = [];

    for (const sel of requestedModules) {
      if (sel.module_code === "M01") continue;
      const modRateDef = modRates[sel.module_code];
      const optCode = sel.option_code ?? modRateDef?.default_option ?? "standard";
      const modDb = modDbMap.get(sel.module_code);
      const optDef = modRateDef?.options?.[optCode];

      let failReason: { code: string; zh: string; en: string } | null = null;
      if (!modDb || modDb.status !== "published") {
        failReason = {
          code: "MODULE_NOT_APPROVED",
          zh: `模块 '${sel.module_code}' 已停售或下线。`,
          en: `Module '${sel.module_code}' is discontinued or no longer published.`,
        };
      } else if (!(modDb.requires_capability_codes ?? []).every((c) => validCapabilities.has(c))) {
        failReason = {
          code: "CAPABILITY_NOT_READY",
          zh: `模块 '${sel.module_code}' 所需能力未核准或已撤销。`,
          en: `Required capability for module '${sel.module_code}' is unapproved or revoked.`,
        };
      } else if (applicableCodes.length > 0 && !applicableCodes.includes(sel.module_code)) {
        failReason = {
          code: "MODULE_NOT_APPLICABLE",
          zh: `模块 '${sel.module_code}' 已不再适用于 '${ptRow!.name_zh}'。`,
          en: `Module '${sel.module_code}' is no longer applicable to '${ptRow!.name_en}'.`,
        };
      } else if (!modRateDef || !optDef) {
        failReason = {
          code: "INVALID_MODULE_OPTION",
          zh: `模块 '${sel.module_code}:${optCode}' 在最新价目表中已移除。`,
          en: `Option '${sel.module_code}:${optCode}' was removed from the published pricing schedule.`,
        };
      } else if (sel.module_code === "M02") {
        const mtRow = firstRow(
          await db.query<{ id: string }>(
            `SELECT id
             FROM measurement_templates
             WHERE status = 'published'
               AND latest_published_version_id IS NOT NULL
               AND ($1 = ANY(applicable_product_type_codes) OR $2 = ANY(applicable_group_codes))
             LIMIT 1`,
            [ptRow!.code, ptRow!.group_code],
          ),
        );
        if (!mtRow) {
          failReason = {
            code: "TEMPLATE_NOT_APPROVED",
            zh: `尺寸测量模块 M02 缺少 '${ptRow!.name_zh}' 的已发布测量模板。`,
            en: `Measurement module M02 lacks an approved template for '${ptRow!.name_en}'.`,
          };
        }
      }

      if (failReason) {
        hasUnavailableOrDiscontinued = true;
        discontinuedModules.push({
          module_code: sel.module_code,
          option_code: optCode,
          reason_code: failReason.code,
          reason_zh: failReason.zh,
          reason_en: failReason.en,
        });
        affectedLines.push({
          group_id: grp.group_id,
          product_type_code: grp.product_type_code,
          module_code: sel.module_code,
          reason_code: failReason.code,
          reason_zh: failReason.zh,
          reason_en: failReason.en,
        });
      } else {
        validModules.push(sel);
      }
    }

    // TASK-228A Golden Benchmark check for reference_match
    let boundRefId: string | null = benchmarkBindings[grp.group_id] ?? null;
    let callableBenchmarks: EvaluatedDraftGroup["callable_benchmarks"] = [];
    let benchmarkReasonCode: string | null = null;
    let benchmarkReasonZh: string | null = null;
    let benchmarkReasonEn: string | null = null;
    let groupBenchmarkBlocked = false;

    if (grp.service_type === "reference_match") {
      let gsData = goldenSamplesCache.get(ptRow!.category_slug);
      if (!gsData) {
        gsData = await listCustomerCallableGoldenSamples(db, actor, ptRow!.category_slug);
        goldenSamplesCache.set(ptRow!.category_slug, gsData);
      }
      callableBenchmarks = gsData.callable_samples.map((s) => ({
        reference_sample_id: s.reference_sample_id,
        item_code: s.item_code,
        version: s.version,
        category_slug: s.category_slug,
        expires_at: s.expires_at,
      }));
      if (!gsData.reference_match_capability_ready || callableBenchmarks.length === 0) {
        hasUnavailableOrDiscontinued = true;
        hasBenchmarkBlocker = true;
        groupBenchmarkBlocked = true;
        benchmarkReasonCode = !gsData.reference_match_capability_ready
          ? gsData.capability_blocked_reason ?? "CAPABILITY_NOT_READY"
          : "NO_CALLABLE_BENCHMARK";
        benchmarkReasonZh = !gsData.reference_match_capability_ready
          ? "当前类目确认样比对能力未就绪，禁止开放基准匹配下单。"
          : "当前账号下暂无已封存且已缴清托管费的有效确认样基准，无法直接发起基准比对下单（可先选标准质检或转人工咨询）。";
        benchmarkReasonEn = !gsData.reference_match_capability_ready
          ? "Golden Sample Matching capability is not ready for this category."
          : "No active, paid, non-expired Golden Sample benchmark is available in your account for reference matching.";
        affectedLines.push({
          group_id: grp.group_id,
          product_type_code: grp.product_type_code,
          module_code: null,
          reason_code: benchmarkReasonCode,
          reason_zh: benchmarkReasonZh,
          reason_en: benchmarkReasonEn,
        });
      } else if (boundRefId) {
        const matchOk = callableBenchmarks.some((s) => s.reference_sample_id === boundRefId);
        if (!matchOk) {
          hasBenchmarkBlocker = true;
          groupBenchmarkBlocked = true;
          hasUnavailableOrDiscontinued = true;
          boundRefId = null;
          benchmarkReasonCode = "BENCHMARK_NOT_CALLABLE";
          benchmarkReasonZh = "指定的确认样不可调用（跨租户、跨类目、未缴清费用或已冻结/过期）。";
          benchmarkReasonEn = "Selected Golden Sample benchmark is not callable for this organization and category.";
          affectedLines.push({
            group_id: grp.group_id,
            product_type_code: grp.product_type_code,
            module_code: null,
            reason_code: benchmarkReasonCode,
            reason_zh: benchmarkReasonZh,
            reason_en: benchmarkReasonEn,
          });
        }
      } else {
        requiresBenchmarkSelection = true;
        benchmarkReasonCode = "REFERENCE_SAMPLE_REQUIRED";
        benchmarkReasonZh = "请选择一个有效确认样基准以完成基准比对组认领。";
        benchmarkReasonEn = "Select one of your active Golden Sample benchmarks to bind this matching group.";
      }
    }

    const catalogCtx = await loadCatalogPricingContext(db, ptRow!.code);
    const orgId = organization(actor);
    const calc = calculateUnifiedQuote(
      perGroupBook,
      catalogCtx,
      {
        service_type: grp.service_type,
        product_type_code: grp.product_type_code,
        base_qty: grp.base_qty,
        org_id: orgId,
        structure_answers: grp.structure_answers,
        modules: validModules.map((m) => ({
          module_code: m.module_code,
          option_code: m.option_code,
          coverage_mode: m.coverage_mode,
          coverage_qty: m.coverage_mode === "exact_count" ? m.coverage_qty : undefined,
          coverage_pct: m.coverage_mode === "percentage" ? m.coverage_pct : undefined,
          extra_points: m.extra_points,
          ...(m.measurement_selection !== undefined ? { measurement_selection: m.measurement_selection } : {}),
        })),
        golden_sample_ids: boundRefId
          ? [boundRefId]
          : grp.service_type === "reference_match"
            ? Array.from({ length: Math.max(1, grp.golden_reference_count) }, (_, i) => `anon_ref_${i + 1}`)
            : [],
        archive_new_golden_samples: grp.archive_new_golden_samples,
        customer_authorized_destructive: grp.customer_authorized_destructive,
        promo_codes: [],
        apply_volume_discount: false,
        quote_kind: "formal",
        allow_unpublished_catalog_in_sim: false,
      },
      { callerIsStaff: false },
    );

    const unpricedStructure = calc.structure_quote_status !== null && calc.structure_quote_status !== "eligible";
    const liveLines = unpricedStructure ? [] : calc.line_items;
    const changedModules = buildModuleDiffs(savedLineItems, liveLines);
    const discModuleSet = new Set(discontinuedModules.map((d) => d.module_code));
    const survivingModuleRateChanged = changedModules.some(
      (cm) => !cm.module_code || !discModuleSet.has(cm.module_code),
    );
    if (
      survivingModuleRateChanged ||
      (discontinuedModules.length === 0 && savedSubtotal !== null && savedSubtotal !== calc.subtotal_cents)
    ) {
      survivingRateChanged = true;
    }

    if (!groupBenchmarkBlocked) {
      if (!unpricedStructure) indicativeSubtotalCents += calc.subtotal_cents;
      if (calc.manual_quote_required) {
        anyManualQuote = true;
        allManualReasons.push(...calc.manual_quote_reasons.map((r) => `[${grp.group_id}] ${r}`));
      } else {
        claimableSubtotalCents += calc.subtotal_cents;
      }
    }

    const claimability: EvaluatedDraftGroup["claimability"] =
      groupBenchmarkBlocked
        ? "unavailable"
        : discontinuedModules.length > 0
          ? "partially_available"
          : benchmarkReasonCode === "REFERENCE_SAMPLE_REQUIRED"
            ? "benchmark_selection_required"
            : "claimable";

    evaluatedGroups.push({
      group_id: grp.group_id,
      service_type: grp.service_type,
      product_type_code: grp.product_type_code,
      catalog_product_type_id: ptRow!.id,
      product_type_name_zh: ptRow!.name_zh,
      product_type_name_en: ptRow!.name_en,
      base_qty: grp.base_qty,
      preset: grp.preset,
      customer_authorized_destructive: grp.customer_authorized_destructive,
      archive_new_golden_samples: grp.archive_new_golden_samples,
      claimability,
      unavailable_reason_code: benchmarkReasonCode,
      unavailable_reason_zh: benchmarkReasonZh,
      unavailable_reason_en: benchmarkReasonEn,
      saved_subtotal_cents: savedSubtotal,
      current_subtotal_cents: calc.manual_quote_required ? null : calc.subtotal_cents,
      delta_cents:
        savedSubtotal !== null && !calc.manual_quote_required ? calc.subtotal_cents - savedSubtotal : null,
      manual_quote_required: calc.manual_quote_required,
      manual_quote_reasons: calc.manual_quote_reasons,
      structure_answers: grp.structure_answers,
      discontinued_modules: discontinuedModules,
      changed_modules: changedModules,
      valid_modules: validModules,
      valid_line_items: liveLines,
      bound_reference_sample_id: boundRefId,
      callable_benchmarks: callableBenchmarks,
    });
  }

  const maxOnlineQty = Number(bookSnap.max_online_quantity ?? 300);
  const totalClaimableQty = evaluatedGroups
    .filter((g) => g.claimability !== "unavailable")
    .reduce((sum, g) => sum + g.base_qty, 0);
  if (totalClaimableQty > maxOnlineQty) {
    anyManualQuote = true;
    allManualReasons.push(
      `Combined base quantity (${totalClaimableQty}) exceeds online limit (${maxOnlineQty}).`,
    );
  }

  const orderFixedFeeCents =
    anyManualQuote || evaluatedGroups.every((g) => g.claimability === "unavailable")
      ? 0
      : Number(bookSnap.order_fixed_fee_cents ?? 0);
  const afterFixed = claimableSubtotalCents + orderFixedFeeCents;
  const minOrderCents = Number(bookSnap.minimum_order_cents ?? 0);
  const minimumTopupCents =
    !anyManualQuote && minOrderCents > 0 && afterFixed > 0 && afterFixed < minOrderCents
      ? minOrderCents - afterFixed
      : 0;
  const maxOnlineTotalCents = Number(bookSnap.max_online_total_cents ?? 5_000_000);
  const currentClaimableTotal =
    anyManualQuote || evaluatedGroups.every((g) => g.claimability === "unavailable")
      ? null
      : afterFixed + minimumTopupCents;

  if (currentClaimableTotal !== null && currentClaimableTotal > maxOnlineTotalCents) {
    anyManualQuote = true;
    allManualReasons.push(
      `Checkout total (${currentClaimableTotal} cents) exceeds online checkout ceiling (${maxOnlineTotalCents} cents).`,
    );
  }

  const finalTotalCents = anyManualQuote ? null : currentClaimableTotal;
  const bookVersionChanged =
    Boolean(draftRow.last_book_version_id) && draftRow.last_book_version_id !== effectiveVer.version_id;
  const rawFixedFee = Number(bookSnap.order_fixed_fee_cents ?? 0);
  const rawAfterFixed = indicativeSubtotalCents + rawFixedFee;
  const rawMinTopup =
    minOrderCents > 0 && rawAfterFixed > 0 && rawAfterFixed < minOrderCents ? minOrderCents - rawAfterFixed : 0;
  const comparableFixedFee =
    draftRow.last_manual_quote_required && anyManualQuote ? rawFixedFee : orderFixedFeeCents;
  const comparableMinTopup =
    draftRow.last_manual_quote_required && anyManualQuote ? rawMinTopup : minimumTopupCents;

  const savedFixedFee = typeof savedSnap.order_fixed_fee_cents === "number" ? Number(savedSnap.order_fixed_fee_cents) : null;
  if (savedFixedFee !== null && savedFixedFee !== comparableFixedFee) {
    survivingRateChanged = true;
  }
  const savedMinTopup = typeof savedSnap.minimum_topup_cents === "number" ? Number(savedSnap.minimum_topup_cents) : null;
  if (savedMinTopup !== null && savedMinTopup !== comparableMinTopup) {
    survivingRateChanged = true;
  }

  const manualQuoteStatusFlippedToManual = !draftRow.last_manual_quote_required && anyManualQuote;
  const indicativeCurrentTotal = evaluatedGroups.every((g) => g.claimability === "unavailable")
    ? null
    : rawAfterFixed + rawMinTopup;
  const comparableCurrentTotal =
    draftRow.last_manual_quote_required && anyManualQuote ? indicativeCurrentTotal : finalTotalCents;

  const totalChanged =
    manualQuoteStatusFlippedToManual ||
    ((draftRow.last_total_cents !== null || comparableCurrentTotal !== null) &&
      draftRow.last_total_cents !== comparableCurrentTotal);
  const priceChanged = bookVersionChanged || (!hasUnavailableOrDiscontinued && totalChanged) || survivingRateChanged;

  return {
    pricing_unavailable: false,
    current_book_version_id: effectiveVer.version_id,
    current_book_version: effectiveVer.version,
    saved_book_version_id: draftRow.last_book_version_id,
    saved_book_version: draftRow.last_book_version,
    saved_total_cents: draftRow.last_total_cents,
    current_total_cents: finalTotalCents,
    current_claimable_total_cents: finalTotalCents,
    delta_cents:
      draftRow.last_total_cents !== null && finalTotalCents !== null
        ? finalTotalCents - draftRow.last_total_cents
        : null,
    currency,
    book_version_changed: bookVersionChanged,
    price_changed: priceChanged,
    surviving_rate_changed: survivingRateChanged,
    order_fixed_fee_cents: orderFixedFeeCents,
    minimum_topup_cents: minimumTopupCents,
    manual_quote_required: anyManualQuote,
    manual_quote_reasons: allManualReasons,
    has_unavailable_or_discontinued: hasUnavailableOrDiscontinued,
    has_benchmark_blocker: hasBenchmarkBlocker,
    requires_benchmark_selection: requiresBenchmarkSelection,
    affected_lines: affectedLines,
    groups: evaluatedGroups,
  };
}

function buildModuleCoveragesForClaim(
  evalGrp: EvaluatedDraftGroup,
  roundingMode: "ceil" | "round" | "floor",
) {
  const coverages: Array<{
    module_code: string;
    coverage_qty: number;
    overlap_mode: "allow_overlap";
    unit_cents: number;
    subtotal_cents: number;
    pricing_snapshot: Record<string, unknown>;
  }> = [];

  for (const mod of evalGrp.valid_modules) {
    if (mod.module_code === "M01") continue;
    const matchedLi = evalGrp.valid_line_items.find(
      (li) =>
        li.module_code === mod.module_code &&
        (mod.option_code ? li.option_code === mod.option_code : li.option_code !== "extra_point"),
    );
    const boundedByBaseQty =
      !matchedLi || matchedLi.billing_unit === "per_piece" || matchedLi.billing_unit === "per_set";
    const rawQty =
      mod.coverage_mode === "percentage" && typeof mod.coverage_pct === "number"
        ? Math.min(evalGrp.base_qty, applyRoundingCount((evalGrp.base_qty * mod.coverage_pct) / 100, roundingMode))
        : Math.max(1, mod.coverage_qty ?? evalGrp.base_qty);
    const resolvedCoverageQty = boundedByBaseQty ? Math.min(evalGrp.base_qty, rawQty) : rawQty;
    coverages.push({
      module_code: mod.module_code,
      coverage_qty: resolvedCoverageQty,
      overlap_mode: "allow_overlap",
      unit_cents: 0,
      subtotal_cents: 0,
      pricing_snapshot: {
        ...(mod.option_code ? { option_code: mod.option_code } : {}),
        coverage_mode: mod.coverage_mode,
        ...(mod.coverage_pct !== undefined ? { coverage_pct: mod.coverage_pct } : {}),
        ...(mod.extra_points !== undefined ? { extra_points: mod.extra_points } : {}),
        ...(mod.measurement_selection !== undefined ? { measurement_selection: mod.measurement_selection } : {}),
      },
    });
  }

  return coverages;
}

export async function previewAnonymousDraftClaim(
  db: DB,
  actor: Actor,
  browserSessionKey: string,
  rawInput: unknown,
) {
  const orgId = organization(actor);
  await assertOrgCommerceActive(db, orgId);
  const input = previewDraftClaimSchema.parse(rawInput);
  const sessionBindingHash = requireValidBrowserSession(browserSessionKey);
  const tokenHash = hash(input.draft_token);

  const row = firstRow(
    await db.query<AnonymousDraftRow>(
      `SELECT *
       FROM anonymous_estimate_drafts
       WHERE token_hash = $1 AND session_binding_hash = $2`,
      [tokenHash, sessionBindingHash],
    ),
  );
  guard(row, "DRAFT_NOT_FOUND", "Anonymous estimate draft not found for current browser session.", 404);

  if (row.status === "revoked") {
    throw new Problem("DRAFT_REVOKED", "This anonymous estimate draft was deleted or revoked.", 410);
  }

  if (row.status === "claimed") {
    if (row.claimed_by_user_id !== actor.id || row.claimed_org_id !== orgId) {
      throw new Problem(
        "DRAFT_CLAIMED_BY_OTHER_ACCOUNT",
        "This anonymous estimate draft has already been claimed by another account.",
        403,
      );
    }
    const existingCart = await findActiveNonEmptyCart(db, orgId, false);
    const claimedBundle = row.claimed_cart_id
      ? await getCommerceCart(db, actor, row.claimed_cart_id).catch(() => null)
      : null;
    return {
      claim_state: "already_claimed" as const,
      already_claimed: true,
      idempotent_replay: true,
      draft_id: row.id,
      draft_revision: row.revision,
      status: row.status,
      mode: row.mode,
      source_route: row.source_route,
      preserved_locale: row.locale,
      claimed_cart_id: row.claimed_cart_id,
      claim_strategy: row.claim_strategy,
      claimed_at: row.claimed_at?.toISOString() ?? null,
      existing_cart: existingCart,
      bundle: claimedBundle,
      evaluation: null,
      allowed_strategies: [] as DraftClaimStrategy[],
    };
  }

  const isExpired = row.status === "expired" || row.expires_at.getTime() <= Date.now();
  const evaluation = await evaluateDraftAgainstLiveCatalog(
    db,
    actor,
    row,
    input.group_benchmark_bindings ?? {},
  );
  const existingCart = await findActiveNonEmptyCart(db, orgId, false);
  const allowedStrategies: DraftClaimStrategy[] = existingCart
    ? ["merge", "replace", "keep_separate"]
    : ["claim_new"];

  return {
    claim_state: isExpired ? ("expired_recoverable" as const) : ("ready" as const),
    already_claimed: false,
    idempotent_replay: false,
    draft_id: row.id,
    draft_revision: row.revision,
    status: isExpired ? ("expired" as const) : row.status,
    is_expired: isExpired,
    requires_expiry_confirmation: isExpired,
    requires_price_change_confirmation: evaluation.price_changed || evaluation.surviving_rate_changed,
    mode: row.mode,
    source_route: row.source_route,
    preserved_locale: row.locale,
    expires_at: row.expires_at.toISOString(),
    existing_cart: existingCart,
    allowed_strategies: allowedStrategies,
    evaluation,
  };
}

export async function claimAnonymousEstimateDraft(
  db: DB,
  actor: Actor,
  browserSessionKey: string,
  rawInput: unknown,
) {
  const orgId = organization(actor);
  await assertOrgCommerceActive(db, orgId);
  const input = claimAnonymousDraftSchema.parse(rawInput);
  const sessionBindingHash = requireValidBrowserSession(browserSessionKey);
  const tokenHash = hash(input.draft_token);

  // Serialize concurrent multi-tab claims on the exact same draft token
  await lock(db, `anon-draft-claim:${tokenHash}`);

  const draftRow = firstRow(
    await db.query<AnonymousDraftRow>(
      `SELECT *
       FROM anonymous_estimate_drafts
       WHERE token_hash = $1 AND session_binding_hash = $2
       FOR UPDATE`,
      [tokenHash, sessionBindingHash],
    ),
  );
  guard(draftRow, "DRAFT_NOT_FOUND", "Anonymous estimate draft not found for current browser session.", 404);

  if (draftRow.status === "revoked") {
    throw new Problem("DRAFT_REVOKED", "This anonymous estimate draft was deleted or revoked.", 410);
  }

  if (draftRow.status === "claimed") {
    if (draftRow.claimed_by_user_id !== actor.id || draftRow.claimed_org_id !== orgId) {
      throw new Problem(
        "DRAFT_CLAIMED_BY_OTHER_ACCOUNT",
        "This anonymous estimate draft has already been claimed by another account.",
        403,
      );
    }
    const existingClaim = firstRow(
      await db.query<Record<string, any>>(
        `SELECT * FROM anonymous_draft_claims WHERE draft_id = $1 AND org_id = $2`,
        [draftRow.id, orgId],
      ),
    );
    const claimedCartId = String(existingClaim?.target_cart_id ?? draftRow.claimed_cart_id);
    const bundle = await getCommerceCart(db, actor, claimedCartId);
    return {
      idempotent_replay: true,
      already_claimed: true,
      handoff_mode: "cart" as const,
      draft_id: draftRow.id,
      target_cart_id: claimedCartId,
      strategy: (existingClaim?.strategy ?? draftRow.claim_strategy ?? input.strategy) as DraftClaimStrategy,
      preserved_locale: (existingClaim?.preserved_locale ?? draftRow.locale) as CartCommerceLocale,
      claim: existingClaim,
      bundle,
      reprice_summary: null,
    };
  }

  if (
    input.expected_draft_revision !== undefined &&
    Number(draftRow.revision) !== input.expected_draft_revision
  ) {
    throw new Problem(
      "DRAFT_REVISION_CONFLICT",
      "Anonymous draft was modified in another tab; refresh claim preview before continuing.",
      409,
    );
  }

  const isExpired = draftRow.status === "expired" || draftRow.expires_at.getTime() <= Date.now();
  if (isExpired && !input.acknowledge_expired_restore) {
    throw new Problem(
      "DRAFT_EXPIRED_CONFIRMATION_REQUIRED",
      "This anonymous draft has expired; review live catalog prices and confirm restore before claiming.",
      409,
    );
  }

  const evaluation = await evaluateDraftAgainstLiveCatalog(
    db,
    actor,
    draftRow,
    input.group_benchmark_bindings ?? {},
  );

  if (evaluation.pricing_unavailable) {
    throw new Problem(
      "PRICING_UNAVAILABLE",
      "No published pricing book is currently effective. Your saved draft inputs remain preserved.",
      503,
    );
  }

  // Handle manual quote handoff cleanly without consuming/deleting the draft or auto-creating an order
  if (input.discontinued_action === "manual_quote_handoff") {
    await audit(db, actor, "draft_claim_manual_quote_handoff", "anonymous_estimate_drafts", draftRow.id, {
      discontinued_count: evaluation.affected_lines.length,
      preserved_locale: draftRow.locale,
    });
    const inquiryBase = draftRow.locale === "zh-CN" ? "/zh/contact" : "/contact";
    return {
      idempotent_replay: false,
      already_claimed: false,
      handoff_mode: "manual_quote" as const,
      draft_preserved: true,
      draft_id: draftRow.id,
      preserved_locale: draftRow.locale,
      inquiry_url: `${inquiryBase}?topic=quote`,
      affected_lines: evaluation.affected_lines,
      evaluation,
    };
  }

  if (evaluation.has_unavailable_or_discontinued && input.discontinued_action === "none") {
    throw new Problem(
      "DRAFT_ITEMS_UNAVAILABLE",
      "One or more product types, modules, or reference benchmarks in your draft are unavailable or discontinued. Choose to remove affected lines or request a manual quote.",
      409,
    );
  }

  const priceRequiresAck =
    input.discontinued_action === "remove_affected"
      ? evaluation.book_version_changed || evaluation.surviving_rate_changed
      : evaluation.price_changed;
  if (priceRequiresAck && !input.acknowledge_price_change) {
    throw new Problem(
      "PRICE_CHANGE_CONFIRMATION_REQUIRED",
      "Published pricing changed since this anonymous draft was saved; review the old vs new price breakdown and confirm.",
      409,
    );
  }

  const effectiveVer = await resolveCurrentEffectiveVersion(db);
  guard(effectiveVer, "PRICING_UNAVAILABLE", "No published pricing book is currently effective.", 503);
  const roundingMode: "ceil" | "round" | "floor" =
    (effectiveVer.effective_snapshot as Record<string, any>)?.rounding_mode ?? "ceil";

  // Filter claimable groups according to discontinued_action
  const groupsToClaim = evaluation.groups.filter((g) => {
    if (g.claimability === "unavailable") return false;
    if (g.service_type === "reference_match") {
      if (g.claimability === "benchmark_selection_required" && !g.bound_reference_sample_id) {
        if (input.discontinued_action === "remove_affected") return false;
        throw new Problem(
          "REFERENCE_SAMPLE_REQUIRED",
          "Select an active paid Golden Sample benchmark before claiming a matching group.",
          422,
        );
      }
    }
    return true;
  });

  guard(
    groupsToClaim.length > 0,
    "NO_CLAIMABLE_GROUPS_REMAINING",
    "No eligible product groups remain after removing unavailable items; submit a manual quote inquiry instead.",
    422,
  );

  // Check customer active non-empty cart conflict under row lock
  const existingCart = await findActiveNonEmptyCart(db, orgId, true);
  if (existingCart) {
    guard(
      input.strategy !== "claim_new",
      "CART_CONFLICT_STRATEGY_REQUIRED",
      "An active non-empty cart already exists; choose merge, replace, or keep_separate.",
      409,
    );
    if (input.expected_existing_cart_id && existingCart.cart_id !== input.expected_existing_cart_id) {
      throw new Problem(
        "CART_REVISION_CONFLICT",
        "Your active cart changed in another session; refresh before claiming.",
        409,
      );
    }
    if (
      input.expected_existing_cart_revision !== undefined &&
      existingCart.revision !== input.expected_existing_cart_revision
    ) {
      throw new Problem(
        "CART_REVISION_CONFLICT",
        "Your existing cart was updated in another tab; refresh to see the latest items.",
        409,
      );
    }
  } else if (input.strategy === "merge" || input.strategy === "replace") {
    // Clean fallback if caller expected an active cart that was already empty/abandoned
    if (input.expected_existing_cart_id) {
      throw new Problem(
        "CART_REVISION_CONFLICT",
        "Expected existing cart is no longer active; refresh and retry.",
        409,
      );
    }
  }

  let targetCartId: string;
  let previousCartId: string | null = existingCart?.cart_id ?? null;

  if (existingCart && input.strategy === "merge") {
    targetCartId = existingCart.cart_id;
    await db.query(
      `UPDATE commerce_carts
       SET source_estimate_draft_id = COALESCE(source_estimate_draft_id, $3),
           revision = revision + 1,
           updated_at = now()
       WHERE id = $1 AND org_id = $2`,
      [targetCartId, orgId, draftRow.id],
    );
  } else {
    if (existingCart && input.strategy === "replace") {
      await db.query(
        `UPDATE commerce_carts
         SET status = 'abandoned',
             revision = revision + 1,
             updated_at = now()
         WHERE id = $1 AND org_id = $2`,
        [existingCart.cart_id, orgId],
      );
    }
    if (!existingCart) {
      // Reuse an existing empty draft cart if present so no orphan empty carts accumulate
      const emptyCart = firstRow(
        await db.query<{ id: string }>(
          `SELECT c.id FROM commerce_carts c
           WHERE c.org_id = $1 AND c.status = 'draft' AND c.source_manual_quote_id IS NULL
             AND NOT EXISTS(SELECT 1 FROM commerce_service_groups g WHERE g.cart_id = c.id AND g.org_id = c.org_id)
           ORDER BY c.updated_at DESC
           LIMIT 1
           FOR UPDATE OF c`,
          [orgId],
        ),
      );
      if (emptyCart) {
        targetCartId = emptyCart.id;
        await db.query(
          `UPDATE commerce_carts
           SET source_estimate_draft_id = $3,
               ui_locale_at_creation = $4,
               revision = revision + 1,
               updated_at = now()
           WHERE id = $1 AND org_id = $2`,
          [targetCartId, orgId, draftRow.id, draftRow.locale],
        );
      } else {
        const created = await createCommerceCart(db, actor, {
          source_estimate_draft_id: isExpired ? null : draftRow.id,
          ui_locale_at_creation: draftRow.locale,
        });
        targetCartId = String(created.cart.id);
        if (isExpired) {
          await db.query(
            `UPDATE commerce_carts SET source_estimate_draft_id = $3 WHERE id = $1 AND org_id = $2`,
            [targetCartId, orgId, draftRow.id],
          );
        }
      }
    } else {
      const created = await createCommerceCart(db, actor, {
        source_estimate_draft_id: isExpired ? null : draftRow.id,
        ui_locale_at_creation: draftRow.locale,
      });
      targetCartId = String(created.cart.id);
      if (isExpired) {
        await db.query(
          `UPDATE commerce_carts SET source_estimate_draft_id = $3 WHERE id = $1 AND org_id = $2`,
          [targetCartId, orgId, draftRow.id],
        );
      }
    }
  }

  for (const grp of groupsToClaim) {
    const coverages = buildModuleCoveragesForClaim(grp, roundingMode);
    await addCartServiceGroup(db, actor, targetCartId, {
      service_type: grp.service_type,
      catalog_product_type_id: grp.catalog_product_type_id!,
      reference_sample_id: grp.bound_reference_sample_id ?? null,
      expected_inbound_qty: grp.base_qty,
      purchased_base_inspection_qty: grp.base_qty,
      is_full_batch_inbound: false,
      sampling_strategy: "full",
      preset: grp.discontinued_modules.length > 0 ? "custom" : grp.preset,
      customer_authorized_destructive: grp.customer_authorized_destructive,
      archive_new_golden_samples: grp.archive_new_golden_samples,
      module_coverages: coverages,
      structure_answers: { ...grp.structure_answers, claimed_from_anonymous_draft_id: draftRow.id, source_group_id: grp.group_id },
    });
  }

  const repriced = await repriceCommerceCart(db, actor, targetCartId, {
    require_acks: false,
    confirm_price_change: false,
  });

  if (input.preserve_ui_locale) {
    await db.query(
      `UPDATE users
       SET ui_locale = COALESCE(ui_locale, $2),
           notification_locale = COALESCE(notification_locale, $2),
           locale = CASE WHEN ui_locale IS NULL THEN $3 ELSE locale END,
           updated_at = now()
       WHERE id = $1`,
      [actor.id, draftRow.locale, toLegacyDbLocale(draftRow.locale)],
    );
  }

  await db.query(
    `UPDATE anonymous_estimate_drafts
     SET status = 'claimed',
         claimed_by_user_id = $2,
         claimed_org_id = $3,
         claimed_cart_id = $4,
         claim_strategy = $5,
         claimed_at = now(),
         updated_at = now()
     WHERE id = $1`,
    [draftRow.id, actor.id, orgId, targetCartId, input.strategy],
  );

  const claimRow = firstRow(
    await db.query<Record<string, any>>(
      `INSERT INTO anonymous_draft_claims (
         draft_id, org_id, user_id, strategy, target_cart_id, previous_cart_id,
         draft_revision, saved_book_version_id, saved_book_version, saved_total_cents,
         current_book_version_id, current_book_version, current_total_cents,
         price_changed, price_change_acknowledged, had_unavailable_or_discontinued,
         discontinued_action, affected_lines_snapshot, preserved_locale
       ) VALUES (
         $1, $2, $3, $4, $5, $6,
         $7, $8, $9, $10,
         $11, $12, $13,
         $14, $15, $16,
         $17, $18::jsonb, $19
       )
       RETURNING *`,
      [
        draftRow.id,
        orgId,
        actor.id,
        input.strategy,
        targetCartId,
        previousCartId,
        draftRow.revision,
        draftRow.last_book_version_id,
        draftRow.last_book_version,
        draftRow.last_total_cents,
        evaluation.current_book_version_id,
        evaluation.current_book_version,
        repriced.summary.total_cents,
        evaluation.price_changed,
        Boolean(input.acknowledge_price_change),
        evaluation.has_unavailable_or_discontinued,
        input.discontinued_action,
        JSON.stringify(evaluation.affected_lines),
        draftRow.locale,
      ],
    ),
  )!;

  await audit(db, actor, "claim_anonymous_estimate_draft", "anonymous_draft_claims", String(claimRow.id), {
    draft_id: draftRow.id,
    strategy: input.strategy,
    target_cart_id: targetCartId,
    previous_cart_id: previousCartId,
    price_changed: evaluation.price_changed,
    had_unavailable_or_discontinued: evaluation.has_unavailable_or_discontinued,
    discontinued_action: input.discontinued_action,
    preserved_locale: draftRow.locale,
  });

  return {
    idempotent_replay: false,
    already_claimed: false,
    handoff_mode: "cart" as const,
    draft_id: draftRow.id,
    target_cart_id: targetCartId,
    strategy: input.strategy,
    preserved_locale: draftRow.locale,
    claim: claimRow,
    bundle: repriced.bundle,
    reprice_summary: repriced.summary,
  };
}

export async function listCustomerDraftClaims(db: DB, actor: Actor) {
  const orgId = organization(actor);
  const rows = (
    await db.query<Record<string, any>>(
      `SELECT adc.*, c.status AS target_cart_status
       FROM anonymous_draft_claims adc
       JOIN commerce_carts c ON c.id = adc.target_cart_id AND c.org_id = adc.org_id
       WHERE adc.org_id = $1
       ORDER BY adc.created_at DESC
       LIMIT 30`,
      [orgId],
    )
  ).rows;
  return { claims: rows };
}
