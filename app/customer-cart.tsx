"use client";

import { commercialPhotoPackSize, commercialPhotoSubjects, maximumCommercialPhotos, type CommercialPhotoSubject } from "../packages/core/commercial-photo-options";
import Link from "next/link";
import { useSearchParams } from "next/navigation";
import { useEffect, useMemo, useRef, useState } from "react";
import { formatCurrencyFact, localizeErrorCode } from "../packages/core/i18n/messages";
import type { EnabledLocale } from "../packages/core/locale-contract";
import { CustomerSizeChartPanel } from "./customer-size-chart-panel";
import { CustomerVariantEditor } from "./customer-variant-editor";
import { useLocale } from "./i18n-client";
import { request, RequestError, Tag, useLoad } from "./ui";
import { StructureQuestions } from "./structure-questions";
import type { StructureQuestion, StructureQuoteStatus } from "../packages/core/pricing-engine";
import type { CommerceVariant, VariantAllocations } from "../packages/core/commerce-variants";
import type { MeasurementSelection, PurchasedMeasurement } from "../packages/core/measurement-execution";

type CatalogCategory = {
  slug: string;
  labels: Record<string, string>;
  status: string;
  sellable: boolean;
  available_services: string[];
};

type CatalogGroup = {
  group_code: string;
  group_name_zh: string;
  group_name_en: string;
  count: number;
};

type CatalogProductType = {
  id: string;
  code: string;
  category_slug: string;
  group_code: string;
  group_name_zh: string;
  group_name_en: string;
  name_zh: string;
  name_en: string;
  billing_unit: string;
  quote_mode: string;
  conditional_questions: StructureQuestion[];
  unit_base_cents: number | null;
  manual_quote_required: boolean;
  applicable_module_codes: string[];
  standard_preset: Array<{ module_code: string; option_code: string; billing_unit: string }>;
  measurement_template_ready: boolean;
  video_option_codes?: string[];
  measurement_template_version_id?: string;
  measurement_point_options?: Array<{
    point_id: string; marker_code: string; name_en: string; name_zh: string; method_zh: string; method_en: string; unit: string;
  }>;
  available_services: Array<"inspection" | "compare" | "reference_match">;
  reference_match_available: boolean;
};

type CatalogModule = {
  code: string;
  name_zh: string;
  name_en: string;
  description_zh: string;
  description_en: string;
  module_tier: string;
  billing_unit: string;
  default_option: string;
  is_destructive_possible: boolean;
  requires_customer_authorization: boolean;
  options: Record<
    string,
    {
      label_zh: string;
      label_en: string;
      unit_cents: number;
      billing_unit?: string;
      requires_destructive_auth?: boolean;
      manual_quote?: boolean;
      video_spec?: { max_clips:number; max_duration_sec:number };
    }
  >;
};

type CommerceCatalogPayload = {
  pricing_available: boolean;
  pricing_book: {
    book_version_id: string;
    book_version: number;
    currency: string;
    rounding_mode: "ceil" | "round" | "floor";
    order_fixed_fee_cents: number;
    minimum_order_cents: number;
    max_online_quantity: number;
    business_approved: boolean;
  } | null;
  sampling_threshold: number;
  categories: CatalogCategory[];
  groups: CatalogGroup[];
  product_types: CatalogProductType[];
  modules: CatalogModule[];
  terms: Array<{ id: string; kind: string; version: string }>;
  storage_policy: { free_days_after_report: number };
};

type GoldenSamplesPayload = {
  reference_match_capability_ready: boolean;
  capability_blocked_reason: string | null;
  callable_samples: Array<{
    reference_sample_id: string;
    item_id: string;
    item_code: string;
    version: number;
    category_slug: string;
    seal_code: string | null;
    expires_at: string | null;
  }>;
  ineligible_samples: Array<{
    reference_sample_id: string;
    item_code: string;
    version: number;
    state: string;
    category_slug: string;
    ineligible_code: string;
    ineligible_reason: string;
  }>;
};

type HistoryItem = {
  id: string;
  catalog_product_type_id: string;
  catalog_code: string;
  catalog_name_en: string;
  catalog_name_zh: string;
  display_alias: string | null;
  supplier_alias: string | null;
  default_module_codes: string[];
  provenance: string;
  current_sellable: boolean;
  favorite: boolean;
};

type CartServiceGroup = {
  id: string;
  service_type: "inspection" | "compare" | "reference_match";
  group_label: string;
  catalog_product_type_id: string;
  catalog_code: string;
  catalog_name_en: string;
  catalog_name_zh: string;
  catalog_category_slug: string;
  reference_sample_id: string | null;
  optional_sku_ref: string | null;
  optional_supplier_alias: string | null;
  optional_po_ref: string | null;
  optional_variant_matrix: Array<Record<string, unknown>>;
  structure_answers: Record<string, unknown>;
  expected_inbound_qty: number;
  purchased_base_inspection_qty: number;
  is_full_batch_inbound: boolean;
  sampling_strategy: string;
  preset: "basic" | "standard" | "custom";
  customer_authorized_destructive: boolean;
  quoted_total_cents: number | null;
  manual_quote_required: boolean;
  manual_quote_reasons: string[];
  measurement_spec_mode?: "record_actual_only" | "confirmed_spec";
  active_measurement_spec?: {
    id: string;
    spec_code: string;
    version_no: number;
    title: string;
    status: string;
    unit: string;
    measurement_basis: string;
    evaluation_mode: string;
    spec_sha256: string | null;
  } | null;
  purchase_materials_count?: number;
  module_coverages: Array<{
    module_code: string;
    coverage_qty: number;
    overlap_mode: "allow_overlap" | "dedicated_sample";
    unit_cents: number;
    subtotal_cents: number;
    pricing_snapshot?: Record<string, unknown>;
  }>;
};

type CartBundle = {
  cart: {
    id: string;
    status: string;
    revision: number;
    report_locale_set: EnabledLocale[];
    primary_report_locale: EnabledLocale;
    acknowledgements?: Record<string, unknown>;
    frozen_quote_snapshot?: Record<string, unknown> | null;
  } | null;
  service_groups: CartServiceGroup[];
};

type RepriceSummary = {
  cart_id: string;
  book_version: number;
  currency: string;
  total_expected_inbound_qty: number;
  total_purchased_base_qty: number;
  groups_subtotal_cents: number | null;
  order_fixed_fee_cents: number;
  minimum_topup_cents: number;
  total_cents: number | null;
  manual_quote_required: boolean;
  manual_quote_reasons: string[];
  price_changed: boolean;
  previous_total_cents: number | null;
  groups: Array<{
    group_id: string;
    group_label: string;
    service_type: string;
    expected_inbound_qty: number;
    purchased_base_inspection_qty: number;
    subtotal_cents: number | null;
    structure_quote_status?: StructureQuoteStatus | null;
    variants?: CommerceVariant[];
    variant_module_coverages?: Array<{ module_code: string; option_code: string; allocations: VariantAllocations }>;
    measurement_execution?: PurchasedMeasurement;
    line_items: Array<{
      code: string;
      module_code?: string;
      option_code?: string;
      label_zh: string;
      label_en: string;
      quantity: number;
      unit_cents: number;
      amount_cents: number;
    }>;
  }>;
  post_inspection_charges: {
    domestic_shipping: { status: string; amount_cents: null; label_zh: string; label_en: string };
    storage: { free_days: number; label_zh: string; label_en: string };
  };
  disclosures: string[];
};

function fmtUsd(
  cents: number | null | undefined,
  locale: EnabledLocale,
  manualQuoteRequired = false,
): string {
  if (manualQuoteRequired) return locale === "zh-CN" ? "待人工报价" : "Manual quote";
  if (cents === null || cents === undefined) return locale === "zh-CN" ? "待核价" : "Pending quote";
  return formatCurrencyFact(cents, "USD", locale);
}

const PREFERRED_MODULE_OPTION_ORDER: Record<string, readonly string[]> = {
  M02: ["points_3", "points_5", "points_8", "extra_point"],
  M05: ["garment_weight", "fabric_gsm_destructive"],
  M06: ["trim_item", "standard"],
  M07: ["label_verification", "print_embroidery"],
  M08: ["piece_packaging", "outer_carton"],
  M09: ["extra_5_photos", "detail_photo"],
  M10: ["up_to_30s", "up_to_60s", "up_to_120s"],
};

function formatCompactRate(cents: number, currency: string, locale: EnabledLocale): string {
  const code = (currency || "USD").toUpperCase();
  const whole = cents % 100 === 0;
  if (code === "USD") {
    return whole ? `$${cents / 100}` : `$${(cents / 100).toFixed(2)}`;
  }
  return new Intl.NumberFormat(locale === "zh-CN" ? "zh-CN" : "en-US", {
    style: "currency",
    currency: code,
    minimumFractionDigits: whole ? 0 : 2,
    maximumFractionDigits: 2,
  }).format(cents / 100);
}

function moduleBillingUnitSuffix(unit: string | undefined, zh: boolean): string {
  switch (unit) {
    case "per_piece":
      return zh ? "/件" : "/pc";
    case "per_set":
      return zh ? "/套" : "/set";
    case "per_carton":
      return zh ? "/箱" : "/carton";
    case "per_measurement_point":
      return zh ? "/点" : "/pt";
    case "per_test_group":
      return zh ? "/组" : "/group";
    case "per_photo":
      return zh ? "/张" : "/photo";
    case "per_order":
      return zh ? "/单" : "/order";
    case "per_item_batch":
      return zh ? "/批" : "/batch";
    case "per_photo_group":
    case "per_video_duration_tier":
    case "manual_quote":
    case "included_in_base":
      return "";
    default:
      return "";
  }
}

function compactModuleOptionLabel(
  moduleCode: string,
  optKey: string,
  opt: { label_zh: string; label_en: string },
  zh: boolean,
): string {
  const exactMap: Record<string, [string, string]> = {
    points_3: ["3点", "3-pt"],
    points_5: ["5点", "5-pt"],
    points_8: ["8点", "8-pt"],
    extra_point: ["加测", "Extra"],
    garment_weight: ["整衣称重", "Weight"],
    fabric_gsm_destructive: ["破坏性GSM", "Destructive GSM"],
    trim_item: ["辅料", "Trims"],
    label_verification: ["标签", "Labels"],
    print_embroidery: ["印花刺绣", "Print & Embroidery"],
    piece_packaging: ["单件", "Unit"],
    outer_carton: ["外箱", "Carton"],
    extra_5_photos: ["5张", "5 photos"],
    detail_photo: ["细节", "Detail"],
    up_to_30s: ["30秒", "30s"],
    up_to_60s: ["60秒", "60s"],
    up_to_120s: ["120秒", "120s"],
  };
  if (moduleCode === "M06" && optKey === "standard") {
    return zh ? "功能测试" : "Function";
  }
  const mapped = exactMap[optKey];
  if (mapped) return mapped[zh ? 0 : 1];
  return (zh ? opt.label_zh : opt.label_en) || opt.label_zh || opt.label_en;
}

function formatModuleLivePriceSummary(
  mod: CatalogModule,
  currency: string,
  locale: EnabledLocale,
): string {
  const zh = locale === "zh-CN";
  const entries = Object.entries(mod.options ?? {});
  if (entries.length === 0) return "";
  const preferredOrder = PREFERRED_MODULE_OPTION_ORDER[mod.code];
  const sorted = [...entries].sort(([a], [b]) => {
    if (!preferredOrder) return 0;
    const ia = preferredOrder.indexOf(a);
    const ib = preferredOrder.indexOf(b);
    if (ia === -1 && ib === -1) return 0;
    if (ia === -1) return 1;
    if (ib === -1) return -1;
    return ia - ib;
  });

  if (sorted.length === 1) {
    const [, opt] = sorted[0];
    if (opt.manual_quote || mod.module_tier === "manual_quote") {
      return zh ? "人工报价" : "Manual quote";
    }
    if (mod.module_tier === "base_included" && opt.unit_cents === 0) {
      return zh ? "含于基础价" : "Included in base";
    }
    const suffix = moduleBillingUnitSuffix(opt.billing_unit ?? mod.billing_unit, zh);
    return `${formatCompactRate(opt.unit_cents, currency, locale)}${suffix}`;
  }

  return sorted
    .map(([optKey, opt]) => {
      const label = compactModuleOptionLabel(mod.code, optKey, opt, zh);
      if (opt.manual_quote) {
        return `${label} ${zh ? "人工报价" : "Manual quote"}`;
      }
      const suffix = moduleBillingUnitSuffix(opt.billing_unit ?? mod.billing_unit, zh);
      return `${label} ${formatCompactRate(opt.unit_cents, currency, locale)}${suffix}`;
    })
    .join(" · ");
}

function defaultQtyForService(svc: "inspection" | "compare" | "reference_match"): number {
  return svc === "compare" ? 2 : 1;
}

function serviceTypeLabel(svc: string, zh: boolean): string {
  if (svc === "inspection") return zh ? "标准验货" : "Standard Inspection";
  if (svc === "compare") return zh ? "样品横向对比" : "Side-by-Side Compare";
  if (svc === "reference_match") return zh ? "确认样匹配" : "Golden Sample Match";
  return svc;
}

function QtyStepper({
  value,
  min = 1,
  max = 10000,
  disabled = false,
  zh,
  label,
  onChange,
}: {
  value: number;
  min?: number;
  max?: number;
  disabled?: boolean;
  zh: boolean;
  label: string;
  onChange: (next: number) => void;
}) {
  const [draft, setDraft] = useState(String(value));
  useEffect(() => {
    setDraft(String(value));
  }, [value]);

  function commit(rawText: string) {
    const parsed = Number.parseInt(rawText.trim(), 10);
    if (!Number.isFinite(parsed)) {
      setDraft(String(value));
      return;
    }
    const clamped = Math.min(max, Math.max(min, parsed));
    setDraft(String(clamped));
    if (clamped !== value) onChange(clamped);
  }

  return (
    <div className="qty-stepper" role="group" aria-label={label}>
      <button
        type="button"
        className="qty-step-btn"
        aria-label={zh ? "减少数量" : "Decrease quantity"}
        disabled={disabled || value <= min}
        onClick={() => onChange(Math.max(min, value - 1))}
      >
        −
      </button>
      <input
        type="number"
        inputMode="numeric"
        className="qty-step-input"
        aria-label={label}
        min={min}
        max={max}
        disabled={disabled}
        value={draft}
        onChange={(e) => setDraft(e.target.value)}
        onBlur={(e) => commit(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === "Enter") {
            e.preventDefault();
            commit((e.target as HTMLInputElement).value);
          }
        }}
      />
      <button
        type="button"
        className="qty-step-btn"
        aria-label={zh ? "增加数量" : "Increase quantity"}
        disabled={disabled || value >= max}
        onClick={() => onChange(Math.min(max, value + 1))}
      >
        +
      </button>
    </div>
  );
}

type CheckoutChannel = "stripe" | "paypal_manual";
type ModuleCoverage = CartServiceGroup["module_coverages"][number];

function ModuleCoverageForm({ module, product, coverage, maxPieces, variants, canAuthorize, busy, locale, onSave, onCancel }: {
  product?: CatalogProductType;
  module: CatalogModule;
  coverage: ModuleCoverage;
  maxPieces: number;
  variants: CommerceVariant[];
  canAuthorize: boolean;
  busy: boolean;
  locale: EnabledLocale;
  onSave: (coverage: ModuleCoverage) => void;
  onCancel: () => void;
}) {
  const zh = locale === "zh-CN";
  const snapshot = coverage.pricing_snapshot ?? {};
  const [optionCode, setOptionCode] = useState(String(snapshot.option_code ?? module.default_option));
  const [mode, setMode] = useState(snapshot.variant_allocations ? "variants"
    : snapshot.coverage_mode === "percentage" ? "percentage" : "exact_count");
  const [allocation, setAllocation] = useState<VariantAllocations>((snapshot.variant_allocations ?? {}) as VariantAllocations);
  const [quantity, setQuantity] = useState(String(snapshot.coverage_mode === "percentage" ? snapshot.coverage_pct : coverage.coverage_qty));
  const [overlap, setOverlap] = useState(coverage.overlap_mode);
  const [extraPoints, setExtraPoints] = useState(String(snapshot.extra_points ?? 0));
  const initialSelection = snapshot.measurement_selection as MeasurementSelection | undefined;
  const [pointMode, setPointMode] = useState<"preset" | "specified" | "all">(initialSelection?.mode ?? "preset");
  const [pointIds, setPointIds] = useState<string[]>(initialSelection?.point_ids ?? []);
  const availablePoints = product?.measurement_point_options ?? [];
  const measuring = module.code === "M02";
  const named = measuring && pointMode !== "preset";
  const selectedPoints = availablePoints.filter(point => pointMode === "all" || pointIds.includes(point.point_id));
  const pack = [8, 5, 3].find(size => {
    const rate = module.options[`points_${size}`];
    return selectedPoints.length >= size && !!rate && !rate.manual_quote && Number.isSafeInteger(rate.unit_cents);
  });
  const selectedTier = named && pack ? `points_${pack}` : optionCode;
  const presetSize = Number(optionCode.replace("points_", ""));
  const fixedMeasurement = measuring && !named && ["points_3", "points_5", "points_8"].includes(optionCode);
  const maxExtraPoints = fixedMeasurement
    ? Math.min(50, Math.max(0, availablePoints.length - presetSize))
    : 0;
  const clampedExtra = Math.min(maxExtraPoints, Math.max(0, Number.parseInt(extraPoints || "0", 10) || 0));
  const additionalPoints = named ? selectedPoints.length - (pack ?? 0) : clampedExtra;
  const extraRate = module.options.extra_point;
  const extraPriceReady = !additionalPoints || (extraRate && !extraRate.manual_quote && Number.isSafeInteger(extraRate.unit_cents));
  const pricePerItem = (module.options[selectedTier]?.unit_cents ?? 0) + additionalPoints * (extraRate?.unit_cents ?? 0);
  const measurementReady = !measuring || Boolean(product?.measurement_template_version_id && extraPriceReady &&
    Number.isInteger(additionalPoints) && additionalPoints >= 0 && additionalPoints <= 50 &&
    (named ? pack : [3, 5, 8].includes(presetSize) && presetSize + additionalPoints <= availablePoints.length));
  const [photoRequests, setPhotoRequests] = useState<Array<{subject?: CommercialPhotoSubject; detail?: string}>>(
    Array.isArray(snapshot.photo_requests) ? snapshot.photo_requests : [],
  );
  const [videoRequests, setVideoRequests] = useState<string[]>(Array.isArray(snapshot.video_requests) ? snapshot.video_requests : []);
  const isVideo = module.code === "M10";
  const videoLimit = module.options[optionCode]?.video_spec?.max_clips ?? 0;
  const videoCount = isVideo && Number.isInteger(Number(quantity)) ? Math.min(Number(quantity),videoLimit) : 0;
  const videosReady = !isVideo || (videoCount > 0 && videoCount === Number(quantity) &&
    Array.from({length:videoCount},(_,i) => videoRequests[i]?.trim().length >= 3).every(Boolean));
  const isPhoto = module.code === "M09";
  const photoPack = optionCode === "extra_5_photos";
  const photoCount = isPhoto && Number.isInteger(Number(quantity))
    ? Math.max(0,Math.min(maximumCommercialPhotos,Number(quantity) * (photoPack ? commercialPhotoPackSize : 1))) : 0;
  const photosReady = !isPhoto || (photoCount > 0 && Array.from({length:photoCount},(_,index) => photoRequests[index])
    .every(photo => photo?.subject && (photoPack || photo.detail?.trim())));

  const option = module.options[selectedTier];
  const unit = option?.billing_unit ?? module.billing_unit;
  const perItem = unit === "per_piece" || unit === "per_set";
  const percentage = perItem && mode === "percentage";
  const byVariant = perItem && mode === "variants";
  const selectedVariants = Object.fromEntries(variants.flatMap(variant => {
    const qty = allocation[variant.variant_id] ?? 0;
    return qty > 0 ? [[variant.variant_id, qty]] : [];
  }));
  const variantTotal = Object.values(selectedVariants).reduce((sum, qty) => sum + qty, 0);

  return <form className="form card flat" onSubmit={(event) => {
    event.preventDefault();
    if (busy || !option || !photosReady || !videosReady || !measurementReady || (byVariant && !variantTotal) || (option.requires_destructive_auth && !canAuthorize)) return;
    const { coverage_pct: _previousPercentage, variant_allocations: _previousAllocation, extra_points: _previousExtraPoints,
      measurement_selection: _previousSelection, ...pricingSnapshot } = snapshot;
    onSave({
      ...coverage,
      overlap_mode: perItem ? overlap : "allow_overlap",
      coverage_qty: byVariant ? variantTotal : percentage ? Math.min(maxPieces, coverage.coverage_qty) : Number(quantity),
      pricing_snapshot: {
        ...pricingSnapshot,
        option_code: selectedTier,
        coverage_mode: percentage ? "percentage" : "exact_count",
        ...(percentage ? { coverage_pct: Number(quantity) } : {}),
        ...(byVariant ? { variant_allocations: selectedVariants } : {}),
        ...(measuring && additionalPoints > 0 ? { extra_points: additionalPoints } : {}),
        ...(named ? { measurement_selection: {
          mode: pointMode, point_ids: selectedPoints.map(point => point.point_id), template_version_id: product?.measurement_template_version_id,
        } } : {}),
        ...(isVideo ? { video_requests:videoRequests.slice(0,videoCount).map(note => note.trim()) } : {}),
        ...(isPhoto ? { photo_requests: photoRequests.slice(0,photoCount).map(photo => ({
          subject:photo.subject, ...(photo.detail?.trim() ? { detail:photo.detail.trim() } : {}),
        })) } : {}),

      },
    });
  }}>
    <div className="fields">
      {measuring && <label>{zh ? "选择测量点位" : "Measurement scope"}
        <select value={pointMode} disabled={busy} onChange={event => {
          const nextMode = event.target.value as typeof pointMode;
          if (nextMode === "specified" && pointIds.length === 0) {
            const initialCount = Math.min(availablePoints.length, [3, 5, 8].includes(presetSize) ? presetSize : 3);
            setPointIds(availablePoints.slice(0, initialCount).map((p) => p.point_id));
          }
          setPointMode(nextMode);
        }}>
          <option value="preset">{zh ? "按标准组合（3 / 5 / 8 点套餐）" : "Standard package (3 / 5 / 8 pts)"}</option>
          <option value="specified">{zh ? "自行指定点位（自由勾选 ≥3 点）" : "Choose specific points (≥3 pts)"}</option>
          <option value="all">{zh ? `全部适用点位（共 ${availablePoints.length} 点）` : `All applicable points (${availablePoints.length})`}</option>
        </select>
      </label>}
      {!named && <label>{zh ? "检测选项" : "Inspection option"}
        <select value={optionCode} disabled={busy} onChange={event => {
          const code = event.target.value;
          const nextUnit = module.options[code]?.billing_unit ?? module.billing_unit;
          if (nextUnit !== unit) {
            if (isPhoto) setPhotoRequests([]);
            setMode("exact_count");
            setQuantity(String(nextUnit === "per_piece" || nextUnit === "per_set" ? maxPieces : 1));
          }
          if (measuring) setExtraPoints("0");
          setOptionCode(code);
        }}>
          {Object.entries(module.options)
            .filter(([code,entry]) => (!measuring || (["points_3", "points_5", "points_8"].includes(code) &&
              !entry.manual_quote && Number(code.slice(7)) <= availablePoints.length)) &&
              (!isVideo || (entry.video_spec && !entry.manual_quote)))
            .map(([code, entry]) => (
            <option key={code} value={code} disabled={entry.requires_destructive_auth && !canAuthorize}>
              {zh ? entry.label_zh : entry.label_en} · {fmtUsd(entry.unit_cents, locale, entry.manual_quote)}
            </option>
          ))}
        </select>
      </label>}
      {perItem && <label>{zh ? "覆盖方式" : "Coverage"}
        <select value={mode} disabled={busy} onChange={event => {
          setMode(event.target.value);
          setQuantity(String(event.target.value === "percentage" ? 100 : Math.min(maxPieces, coverage.coverage_qty)));
        }}>
          <option value="exact_count">{zh ? "指定数量" : "Exact count"}</option>
          <option value="percentage">{zh ? "按比例选样" : "Percentage of items"}</option>
          {variants.length > 0 && <option value="variants">{zh ? "按变体分配" : "Allocate by variant"}</option>}
        </select>
      </label>}
      {!byVariant && <label>{percentage ? (zh ? "覆盖比例 (%)" : "Coverage (%)")
        : perItem ? (zh ? "覆盖数量" : "Items covered") : unit === "per_test_group"
          ? (zh ? "测试组数" : "Functional test groups") : unit === "per_carton"
            ? (zh ? "实际外箱数量" : "Outer cartons") : isPhoto
              ? (photoPack ? (zh ? "五张照片包数" : "Five-photo packs") : (zh ? "单张照片数" : "Individual photos"))
              : isVideo ? (zh ? "视频段数" : "Video clips") : (zh ? "计费数量" : "Billable quantity")}
        <input type="number" min={percentage ? 0.1 : 1} step={percentage ? 0.1 : 1}
          max={percentage ? 100 : perItem ? maxPieces : isVideo ? videoLimit : isPhoto ? maximumCommercialPhotos / (photoPack ? commercialPhotoPackSize : 1) : 10000}
          value={quantity} required disabled={busy} onChange={event => setQuantity(event.target.value)} />
      </label>}
      {fixedMeasurement && maxExtraPoints > 0 && (
        maxExtraPoints <= 12 ? (
          <label>
            {zh ? `套餐外追加点位（最多 +${maxExtraPoints} 点）` : `Add extra points beyond package (max +${maxExtraPoints})`}
            <select
              value={String(clampedExtra)}
              disabled={busy}
              onChange={(event) => setExtraPoints(event.target.value)}
            >
              <option value="0">{zh ? `不追加（仅测本档 ${presetSize} 点）` : `None (${presetSize} pts only)`}</option>
              {Array.from({ length: maxExtraPoints }, (_, i) => i + 1).map((n) => (
                <option key={n} value={String(n)}>
                  {zh
                    ? `追加 +${n} 点（共 ${presetSize + n} 点 · +${fmtUsd(n * (extraRate?.unit_cents ?? 0), locale)}/件）`
                    : `+${n} extra (${presetSize + n} pts · +${fmtUsd(n * (extraRate?.unit_cents ?? 0), locale)}/item)`}
                </option>
              ))}
            </select>
          </label>
        ) : (
          <label>
            {zh ? `套餐外追加点位（最多 +${maxExtraPoints} 点）` : `Add extra points beyond package (max +${maxExtraPoints})`}
            <input
              type="number"
              min={0}
              max={maxExtraPoints}
              step={1}
              required
              value={String(clampedExtra)}
              disabled={busy}
              onChange={(event) => {
                const parsed = Number.parseInt(event.target.value || "0", 10);
                setExtraPoints(String(Math.min(maxExtraPoints, Math.max(0, Number.isFinite(parsed) ? parsed : 0))));
              }}
            />
          </label>
        )
      )}
      {perItem && <label>{zh ? "选样方式" : "Sampling method"}
        <select value={overlap} disabled={busy} onChange={event => setOverlap(event.target.value as ModuleCoverage["overlap_mode"])}>
          <option value="allow_overlap">{zh ? "允许与其他项目共用样品" : "Allow shared samples"}</option>
          <option value="dedicated_sample">{zh ? "使用独立样品" : "Use dedicated samples"}</option>
        </select>
      </label>}
    </div>
    {measuring && <fieldset className="field stack-xs">
      <legend>{zh ? "逐件测量范围" : "Measurements per item"}</legend>
      {named && <div className="pom-point-grid">
        {availablePoints.map(point => {
          const checked = pointMode === "all" || pointIds.includes(point.point_id);
          return (
            <div key={point.point_id} className={`pom-point-card ${checked ? "is-included" : "is-excluded"}`}>
              <label className="row">
                {pointMode === "specified" && <input type="checkbox" checked={pointIds.includes(point.point_id)} disabled={busy}
                  onChange={event => {
                    const nextChecked = event.target.checked;
                    setPointIds(current => nextChecked ? [...current, point.point_id] : current.filter(id => id !== point.point_id));
                  }} />}
                <span className="stack-xs">
                  <strong>{point.marker_code} · {zh ? point.name_zh : point.name_en} ({point.unit})</strong>
                  <small className="muted">{zh ? point.method_zh : point.method_en}</small>
                </span>
              </label>
            </div>
          );
        })}
      </div>}
      {!named && <div className="pom-point-grid">
        {availablePoints.map((point, idx) => {
          const state = idx < presetSize
            ? "included"
            : idx < presetSize + additionalPoints
              ? "extra"
              : "excluded";
          return (
            <div key={point.point_id} className={`pom-point-card is-${state}`}>
              <div className="pom-point-head">
                <strong>{point.marker_code} · {zh ? point.name_zh : point.name_en} ({point.unit})</strong>
                <Tag tone={state === "included" ? "blue" : state === "extra" ? "yellow" : "outline"}>
                  {state === "included"
                    ? (zh ? "✓ 套餐包含" : "Included")
                    : state === "extra"
                      ? (zh ? "+ 追加" : "Extra")
                      : (zh ? "未含" : "Not included")}
                </Tag>
              </div>
              <small className="muted">{zh ? point.method_zh : point.method_en}</small>
            </div>
          );
        })}
      </div>}
      <p role="status" className="small">
        {measurementReady ? <>
          <strong>{zh ? `每件 ${named ? selectedPoints.length : presetSize + additionalPoints} 点` :
            `${named ? selectedPoints.length : presetSize + additionalPoints} points per item`}</strong>
          {" · "}{zh ? option.label_zh : option.label_en}
          {additionalPoints > 0 && (zh ? ` + 另测 ${additionalPoints} 点 × ${fmtUsd(extraRate.unit_cents, locale)}`
            : ` + ${additionalPoints} extra × ${fmtUsd(extraRate.unit_cents, locale)}`)}
          {" · "}<strong>{fmtUsd(pricePerItem, locale)}{zh ? " / 件" : " per item"}</strong>
        </> : named && selectedPoints.length < 3
          ? (zh ? `已选 ${selectedPoints.length} 点。请选择至少 3 点，少于 3 点需人工核价。` :
            `${selectedPoints.length} selected. Select at least 3 points or request a manual quote for fewer.`)
          : (zh ? `当前商品模板共 ${availablePoints.length} 个标准点位，${presetSize} 点组合最多可追加 ${maxExtraPoints} 点。` :
            `This template has ${availablePoints.length} standard points; the ${presetSize}-point package supports up to ${maxExtraPoints} extra points.`)}
      </p>
    </fieldset>}
    {isVideo && <fieldset className="field stack-xs">
      <legend>{zh ? "逐段拍摄要求" : "Recording instructions by clip"}</legend>
      {Array.from({length:Math.max(0,videoCount)},(_,i) => <label key={i}>
        {zh ? `第 ${i+1} 段展示内容` : `Demonstration for clip ${i+1}`}
        <input value={videoRequests[i] ?? ""} required minLength={3} maxLength={160} onChange={event => {
          const value=event.target.value;
          setVideoRequests(current => Object.assign([...current],{[i]:value}));
        }} />
      </label>)}
    </fieldset>}
    {isPhoto && <fieldset className="field stack-xs">
      <legend>{zh ? "加拍清单" : "Requested photographs"} · {photoCount}</legend>
      <p className="small muted">{zh ? "每张指定一个角度或细节。基础照、检测必要照片及缺陷照已含在检测服务内。"
        : "Choose a subject for each photograph. Base, required inspection and defect evidence are included in the inspection."}</p>
      {Array.from({length:photoCount},(_,index) => {
        const photo = photoRequests[index] ?? {};
        const update = (patch: typeof photo) => setPhotoRequests(current => {
          const next = [...current];
          next[index] = { ...current[index], ...patch };
          return next;
        });
        return <div className="fields" key={index}>
          <label>{zh ? `第 ${index + 1} 张的角度或细节` : `Subject for photo ${index + 1}`}
            <select required value={photo.subject ?? ""} disabled={busy}
              onChange={event => update({subject:event.target.value as CommercialPhotoSubject})}>
              <option value="">{zh ? "选择拍摄对象" : "Select subject"}</option>
              {Object.entries(commercialPhotoSubjects).map(([key,names]) =>
                <option key={key} value={key}>{names[zh ? 0 : 1]}</option>)}
            </select>
          </label>
          <label>{zh ? "拍摄要求" : "Framing or detail"}
            <input maxLength={160} required={!photoPack} value={photo.detail ?? ""} disabled={busy}
              onChange={event => update({detail:event.target.value})} />
          </label>
        </div>;
      })}
    </fieldset>}
    {byVariant && <fieldset className="field">
      <legend>{zh ? "各变体检测件数" : "Inspection quantity by variant"} · {variantTotal}</legend>
      <div className="fields">{variants.map(variant => <label key={variant.variant_id}>
        {[variant.sku_code, variant.color, variant.size].filter(Boolean).join(" · ")}
        <input type="number" min={0} max={variant.inspection_qty} step={1} disabled={busy}
          value={allocation[variant.variant_id] || ""} placeholder="0" onChange={event => {
            const qty = Number(event.target.value);
            setAllocation(current => ({ ...current, [variant.variant_id]: qty }));
          }} />
      </label>)}</div>
    </fieldset>}
    <div className="actions">
      <button type="submit" className="button sm primary" disabled={busy || !option || !photosReady || !videosReady || !measurementReady || (byVariant && !variantTotal)}>{zh ? "保存检测设置" : "Save inspection settings"}</button>
      <button type="button" className="button sm" disabled={busy} onClick={onCancel}>{zh ? "取消" : "Cancel"}</button>
    </div>
  </form>;
}

const ANON_ESTIMATE_STORAGE_KEY = "qcw_anon_estimate_v1";

export function CustomerInspectionCart({ customerId: _customerId }: { customerId: string }) {
  const { locale } = useLocale();
  const zh = locale === "zh-CN";
  const searchParams = useSearchParams();
  const requestedCartId = searchParams.get("cart_id");
  const requestedOffer = searchParams.get("offer");
  // Only the server-owned order can supply old inputs. A deep link cannot
  // carry prices, an organization, an active reference, terms or payment data.
  const draftNumber = searchParams.get("draft")?.trim().toUpperCase();
  const validDraftNumber = draftNumber && /^QW-?[A-Z0-9]{4,16}$/.test(draftNumber);
  const archivedLookup = useLoad(validDraftNumber ? "/orders/by-number/" + draftNumber : null);
  const original = archivedLookup.data;
  const archivedDetail = useLoad(original?.state==="draft" && !archivedLookup.error ? "/orders/"+original.id : null);
  const archivedDraft = !archivedDetail.error && archivedDetail.data?.state==="draft" &&
    archivedDetail.data.public_no===draftNumber ? archivedDetail.data : undefined;
  const servicePicker = useRef<HTMLSelectElement>(null);

  const [step, setStep] = useState<0 | 1 | 2>(0);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [editingModule, setEditingModule] = useState<string | null>(null);
  const [err, setErr] = useState("");
  const [notice, setNotice] = useState("");
  const [mobileSummaryOpen, setMobileSummaryOpen] = useState(false);

  const [catalog, setCatalog] = useState<CommerceCatalogPayload | null>(null);
  const [goldenSamples, setGoldenSamples] = useState<GoldenSamplesPayload | null>(null);
  const [historyItems, setHistoryItems] = useState<HistoryItem[]>([]);
  const [activeCarts, setActiveCarts] = useState<Array<{ id: string; status: string; group_count: number; updated_at: string }>>([]);
  const [bundle, setBundle] = useState<CartBundle>({ cart: null, service_groups: [] });
  const [summary, setSummary] = useState<RepriceSummary | null>(null);
  const [checkoutResult, setCheckoutResult] = useState<Record<string, any> | null>(null);
  const [paymentChannels, setPaymentChannels] = useState<Array<{
    provider_key: string;
    label: string;
    available: boolean;
    environment: string;
  }>>([]);

  const [paymentChannel, setPaymentChannel] = useState<CheckoutChannel>();
  const [paymentLoadFailed, setPaymentLoadFailed] = useState(false);
  const [catalogLoadFailed, setCatalogLoadFailed] = useState(false);
  const checkoutInFlight = useRef(false);

  // Anonymous draft claim & conflict resolution state (TASK-201B)
  const [claimToken, setClaimToken] = useState<string | null>(null);
  const [claimPreview, setClaimPreview] = useState<Record<string, any> | null>(null);
  const [claimStrategy, setClaimStrategy] = useState<"claim_new" | "merge" | "replace" | "keep_separate">("claim_new");
  const [ackPriceChange, setAckPriceChange] = useState(false);
  const [ackExpiredRestore, setAckExpiredRestore] = useState(false);
  const [discontinuedAction, setDiscontinuedAction] = useState<"none" | "remove_affected" | "manual_quote_handoff">("none");
  const [groupBenchmarks, setGroupBenchmarks] = useState<Record<string, string>>({});
  const [claimBusy, setClaimBusy] = useState(false);
  const refreshSeqRef = useRef(0);

  // Step 1 catalog filter & new-group quick controls
  const [search, setSearch] = useState("");
  const [structureInputs, setStructureInputs] = useState<Record<string, Record<string, unknown>>>({});
  const [variantEdits, setVariantEdits] = useState<Record<string, boolean>>({});
  const [categoryFilter, setCategoryFilter] = useState<string>("all");
  const [groupFilter, setGroupFilter] = useState<string>("all");
  const [catalogPage, setCatalogPage] = useState(1);
  const CATALOG_PAGE_SIZE = 12;
  const [newServiceType, setNewServiceType] = useState<"inspection" | "compare" | "reference_match">("inspection");
  const serviceEdited = useRef(false);
  const [requestedCategory, setRequestedCategory] = useState<string>();
  const [cardQtyByProduct, setCardQtyByProduct] = useState<Record<string, number>>({});
  const [draftPrefillQty, setDraftPrefillQty] = useState<number | null>(null);
  const [newFullBatch, setNewFullBatch] = useState(false);
  const [newInboundQty, setNewInboundQty] = useState(50);
  const [selectedRefId, setSelectedRefId] = useState("");
  const [showHistoryPicker, setShowHistoryPicker] = useState(false);
  const hasVariantEdits = bundle.service_groups.some(group => variantEdits[group.id]);

  function getCardQty(productId: string): number {
    const min = defaultQtyForService(newServiceType);
    return Math.max(min, cardQtyByProduct[productId] ?? draftPrefillQty ?? min);
  }

  function localizedGroupTitle(groupId: string, fallbackLabel: string): string {
    const bg = bundle.service_groups.find((g) => g.id === groupId);
    if (!bg) return fallbackLabel;
    const sameType = bundle.service_groups.filter((g) => g.catalog_product_type_id === bg.catalog_product_type_id);
    const baseName = zh ? (bg.catalog_name_zh || bg.catalog_name_en) : (bg.catalog_name_en || bg.catalog_name_zh);
    if (!baseName) return fallbackLabel;
    if (sameType.length <= 1) return baseName;
    const ordinal = sameType.findIndex((g) => g.id === groupId) + 1;
    return `${baseName} #${ordinal}`;
  }

  // Step 2 per-group UI state
  const [expandedCoverageGroups, setExpandedCoverageGroups] = useState<Record<string, boolean>>({});
  const [batchSourceGroupId, setBatchSourceGroupId] = useState<string | null>(null);
  const [batchPreview, setBatchPreview] = useState<Array<Record<string, any>> | null>(null);

  // Step 3 acknowledgements & locale
  const [acks, setAcks] = useState({
    terms_accepted: false,
    scope_limitations_accepted: false,
    storage_policy_accepted: false,
    no_aql_certification_accepted: false,
  });
  const [confirmPriceChange, setConfirmPriceChange] = useState(false);

  useEffect(() => {
    if (!requestedOffer || draftNumber) return;
    const controller = new AbortController();
    void request("/catalog", "GET", undefined, undefined, controller.signal).then(result => {
      if (controller.signal.aborted || serviceEdited.current) return;
      const offers: Array<{ offer_id: string; sku_code: string; service: string; category_slug?: string }> = result.offers ?? [];
      const offer = offers.find(row => row.offer_id === requestedOffer || row.sku_code === requestedOffer);
      if (offer?.service === "inspection" || offer?.service === "compare" || offer?.service === "reference_match") {
        setNewServiceType(offer.service);
        setRequestedCategory(offer.category_slug || undefined);
      }
    }).catch(() => {});
    return () => controller.abort();
  }, [requestedOffer,draftNumber]);

  async function inspectPendingAnonDraft(bindingsOverride?: Record<string, string>) {
    try {
      const raw = window.localStorage.getItem(ANON_ESTIMATE_STORAGE_KEY);
      if (!raw) return;
      const parsed = JSON.parse(raw) as { draft_token?: string };
      if (!parsed?.draft_token) return;
      setClaimToken(parsed.draft_token);
      const effectiveBindings = Object.fromEntries(
        Object.entries(bindingsOverride ?? groupBenchmarks).filter(([, val]) => Boolean(val)),
      );
      const preview = await request("/me/draft-claims/preview", "POST", {
        draft_token: parsed.draft_token,
        ...(Object.keys(effectiveBindings).length > 0 ? { group_benchmark_bindings: effectiveBindings } : {}),
      });
      if (preview?.already_claimed) {
        window.localStorage.removeItem(ANON_ESTIMATE_STORAGE_KEY);
        setClaimToken(null);
        setClaimPreview(null);
        setNotice(
          zh
            ? "此匿名估价草稿此前已恢复至当前账号购物车。"
            : "This anonymous estimate draft was already restored into your cart.",
        );
        return;
      }
      setClaimPreview(preview);
      if (!bindingsOverride) {
        setClaimStrategy(preview?.existing_cart ? "merge" : "claim_new");
        setDiscontinuedAction(preview?.evaluation?.has_unavailable_or_discontinued ? "remove_affected" : "none");
        setAckPriceChange(false);
        setAckExpiredRestore(false);
      }
    } catch (e) {
      if (
        e instanceof RequestError &&
        ["DRAFT_NOT_FOUND", "DRAFT_REVOKED", "DRAFT_CLAIMED_BY_OTHER_ACCOUNT"].includes(e.code ?? "")
      ) {
        try {
          window.localStorage.removeItem(ANON_ESTIMATE_STORAGE_KEY);
        } catch {}
        setClaimToken(null);
        setClaimPreview(null);
        if (e.code !== "DRAFT_NOT_FOUND") {
          setNotice(localizeErrorCode(e.code, locale, e.message));
        }
      }
    }
  }

  async function refreshAll(alsoReprice = false, overrideCartId?: string, silent = false) {
    const seq = ++refreshSeqRef.current;
    if (!silent) {
      setLoading(true);
      setErr("");
      setCatalogLoadFailed(false);
      setSummary(null);
      setCheckoutResult(null);
    }
    let loaded = false;
    try {
      const targetCartQuery = overrideCartId ?? requestedCartId;
      const cartEndpoint = targetCartQuery ? `/cart?cart_id=${encodeURIComponent(targetCartQuery)}` : "/cart";
      const [catRes, gsRes, cartRes, cartsListRes, histRes, chRes] = await Promise.all([
        request("/me/commerce/catalog"),
        request("/me/commerce/golden-samples").catch(() => null),
        request(cartEndpoint),
        request("/me/commerce/carts").catch(() => ({ carts: [] })),
        request("/me/product-history").catch(() => ({ items: [] })),
        request("/me/payment-channels").catch(() => null),
      ]);
      if (seq !== refreshSeqRef.current) return;
      loaded = true;
      setCatalog(catRes);
      setGoldenSamples(gsRes);
      setBundle(cartRes);
      setPaymentChannels(Array.isArray(chRes?.channels) ? chRes.channels : []);
      setPaymentLoadFailed(chRes === null);
      const liveCarts = Array.isArray(cartsListRes?.carts)
        ? cartsListRes.carts.filter((c: { status: string }) => c.status === "draft" || c.status === "quoted")
        : [];
      setActiveCarts(liveCarts);
      setHistoryItems(Array.isArray(histRes?.items) ? histRes.items : []);
      if (gsRes?.callable_samples?.length && !selectedRefId) {
        setSelectedRefId(gsRes.callable_samples[0].reference_sample_id);
      }
      if ((alsoReprice || Boolean(targetCartQuery)) && cartRes?.cart?.id && cartRes?.service_groups?.length > 0) {
        const rep = await request(`/me/commerce/carts/${cartRes.cart.id}/reprice`, "POST", {});
        if (seq !== refreshSeqRef.current) return;
        setSummary(rep.summary);
        setBundle(rep.bundle);
      }
      await inspectPendingAnonDraft();
    } catch (e) {
      if (seq !== refreshSeqRef.current) return;
      if (!loaded) setCatalogLoadFailed(true);
      setErr(
        e instanceof RequestError
          ? localizeErrorCode(e.code, locale, e.message)
          : String(e),
      );
    } finally {
      if (seq === refreshSeqRef.current) setLoading(false);
    }
  }

  useEffect(() => {
    setStep(0);
    setAcks({
      terms_accepted: false,
      scope_limitations_accepted: false,
      storage_policy_accepted: false,
      no_aql_certification_accepted: false,
    });
    setConfirmPriceChange(false);
    setPaymentChannel(undefined);
    setEditingModule(null);
    setBatchSourceGroupId(null);
    setBatchPreview(null);
    void refreshAll(false);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [requestedCartId]);

  async function handleExecuteClaim() {
    if (!claimToken || !claimPreview) return;
    setClaimBusy(true);
    setErr("");
    setNotice("");
    try {
      const nonEmptyBindings = Object.fromEntries(
        Object.entries(groupBenchmarks).filter(([, val]) => Boolean(val)),
      );
      const res = await request("/me/draft-claims", "POST", {
        draft_token: claimToken,
        strategy: claimPreview.existing_cart ? claimStrategy : "claim_new",
        expected_draft_revision: claimPreview.draft_revision,
        ...(claimPreview.existing_cart
          ? {
              expected_existing_cart_id: claimPreview.existing_cart.cart_id,
              expected_existing_cart_revision: claimPreview.existing_cart.revision,
            }
          : {}),
        acknowledge_price_change: ackPriceChange,
        acknowledge_expired_restore: ackExpiredRestore,
        discontinued_action: discontinuedAction,
        ...(Object.keys(nonEmptyBindings).length > 0 ? { group_benchmark_bindings: nonEmptyBindings } : {}),
        preserve_ui_locale: true,
      });
      if (res.handoff_mode === "manual_quote") {
        setNotice(
          zh
            ? "已为您保留草稿配置并转人工报价评估，请前往联系咨询页补充说明。"
            : "Your draft has been preserved for manual staff quote review.",
        );
        if (res.inquiry_url) {
          location.assign(res.inquiry_url);
        }
        return;
      }
      try {
        window.localStorage.removeItem(ANON_ESTIMATE_STORAGE_KEY);
      } catch {}
      setClaimToken(null);
      setClaimPreview(null);
      if (res.bundle) setBundle(res.bundle);
      if (res.reprice_summary) setSummary(res.reprice_summary);
      setStep(1);
      setNotice(
        res.idempotent_replay
          ? (zh
            ? "该匿名草稿此前已完成恢复，已加载原购物车。"
            : "This anonymous draft was already claimed; loaded your restored cart.")
          : (zh
            ? "匿名估价草稿已安全恢复至购物车，所有服务组、模块与数量均已按最新权威价格重新核价。"
            : "Anonymous estimate draft restored to your cart and repriced against the live catalog."),
      );
      const cartsListRes = await request("/me/commerce/carts").catch(() => ({ carts: [] }));
      if (Array.isArray(cartsListRes?.carts)) {
        setActiveCarts(cartsListRes.carts.filter((c: { status: string }) => c.status === "draft" || c.status === "quoted"));
      }
    } catch (e) {
      if (
        e instanceof RequestError &&
        ["PRICE_CHANGE_CONFIRMATION_REQUIRED", "DRAFT_REVISION_CONFLICT", "CART_REVISION_CONFLICT", "DRAFT_ITEMS_UNAVAILABLE"].includes(e.code ?? "")
      ) {
        void inspectPendingAnonDraft(groupBenchmarks);
      }
      setErr(
        e instanceof RequestError
          ? localizeErrorCode(e.code, locale, e.message)
          : String(e),
      );
    } finally {
      setClaimBusy(false);
    }
  }

  function handleDismissClaimPreview() {
    try {
      window.localStorage.removeItem(ANON_ESTIMATE_STORAGE_KEY);
    } catch {}
    setClaimToken(null);
    setClaimPreview(null);
  }

  async function ensureCartId(): Promise<string> {
    if (bundle.cart?.id) return bundle.cart.id;
    const created = await request("/me/commerce/carts", "POST", { ui_locale_at_creation: locale });
    return created.cart.id as string;
  }

  async function runReprice(cartId: string) {
    setSummary(null);
    try {
      const rep = await request(`/me/commerce/carts/${cartId}/reprice`, "POST", {});
      setSummary(rep.summary);
      setBundle(rep.bundle);
      return rep;
    } catch (error) {
      const saved = await request(`/cart?cart_id=${encodeURIComponent(cartId)}`).catch(() => null);
      if (saved) setBundle(saved);
      throw error;
    }
  }

  async function reviewQuote() {
    if (!bundle.cart?.id || busy) return;
    setBusy(true);
    setErr("");
    setStep(2);
    try {
      await runReprice(bundle.cart.id);
    } catch (error) {
      setErr(error instanceof RequestError ? localizeErrorCode(error.code, locale, error.message) : String(error));
    } finally {
      setBusy(false);
    }
  }

  async function addCatalogProductToCart(pt: CatalogProductType) {
    setBusy(true);
    setErr("");
    setNotice("");
    try {
      const min = defaultQtyForService(newServiceType);
      const qtyToAdd = Math.max(min, getCardQty(pt.id));
      const effectiveInbound = newFullBatch ? Math.max(qtyToAdd, newInboundQty) : qtyToAdd;
      const matchingGroup =
        !newFullBatch && !pt.conditional_questions?.length
          ? bundle.service_groups.find(
              (g) =>
                g.catalog_product_type_id === pt.id &&
                g.service_type === newServiceType &&
                !g.is_full_batch_inbound &&
                (!g.optional_variant_matrix || g.optional_variant_matrix.length === 0) &&
                (newServiceType !== "reference_match" || (g.reference_sample_id ?? "") === (selectedRefId || "")),
            )
          : undefined;
      if (matchingGroup && bundle.cart?.id) {
        const updatedQty = matchingGroup.purchased_base_inspection_qty + qtyToAdd;
        const updatedInbound = matchingGroup.expected_inbound_qty + qtyToAdd;
        await request(`/me/commerce/carts/${bundle.cart.id}/service-groups/${matchingGroup.id}`, "PATCH", {
          purchased_base_inspection_qty: updatedQty,
          expected_inbound_qty: updatedInbound,
        });
        await runReprice(bundle.cart.id);
        setNotice(
          zh
            ? `已更新「${pt.name_zh}」购物车数量至 ${updatedQty} 件。`
            : `Updated ${pt.name_en} cart quantity to ${updatedQty}.`,
        );
      } else {
        const cartId = await ensureCartId();
        await request(`/me/commerce/carts/${cartId}/service-groups`, "POST", {
          service_type: newServiceType,
          catalog_product_type_id: pt.id,
          expected_inbound_qty: effectiveInbound,
          purchased_base_inspection_qty: qtyToAdd,
          is_full_batch_inbound: effectiveInbound > qtyToAdd,
          ...(pt.conditional_questions?.length ? { structure_answers: structureInputs[pt.id] ?? {} } : {}),
          ...(newServiceType === "reference_match" ? { reference_sample_id: selectedRefId || undefined } : {}),
          preset: "basic",
          module_coverages: [],
        });
        await runReprice(cartId);
        setNotice(
          zh
            ? `已添加「${pt.name_zh} × ${qtyToAdd}」到购物车（无需建档或填写 SKU/采购单）。`
            : `Added ${pt.name_en} × ${qtyToAdd} to your inspection cart (no SKU or product profile required).`,
        );
      }
      setCardQtyByProduct((prev) => {
        if (!(pt.id in prev)) return prev;
        const next = { ...prev };
        delete next[pt.id];
        return next;
      });
      setDraftPrefillQty(null);
    } catch (e) {
      setErr(
        e instanceof RequestError
          ? localizeErrorCode(e.code, locale, e.message)
          : String(e),
      );
    } finally {
      setBusy(false);
    }
  }

  async function addFromHistory(historyId: string) {
    setBusy(true);
    setErr("");
    setNotice("");
    try {
      const res = await request("/cart/from-history", "POST", {
        history_product_id: historyId,
        cart_id: bundle.cart?.id,
        expected_inbound_qty: 1,
        purchased_base_inspection_qty: 1,
        reuse_modules: true,
        reuse_spec_snapshot: true,
      });
      await runReprice(res.cart_id);
      setShowHistoryPicker(false);
      const skipped = Array.isArray(res.skipped_unavailable_modules) ? res.skipped_unavailable_modules : [];
      setNotice(
        skipped.length > 0
          ? (zh
            ? `已按最新目录与现行价格加入购物车；已自动跳过暂不可用模块：${skipped.join(", ")}`
            : `Re-added with live pricing; skipped unavailable modules: ${skipped.join(", ")}`)
          : (zh
            ? "已从历史商品按最新目录与现行价格加入购物车。"
            : "Added from Product History and repriced using current active schedule."),
      );
    } catch (e) {
      setErr(
        e instanceof RequestError
          ? localizeErrorCode(e.code, locale, e.message)
          : String(e),
      );
    } finally {
      setBusy(false);
    }
  }

  async function patchGroup(groupId: string, payload: Record<string, unknown>) {
    if (!bundle.cart?.id) return false;
    setBusy(true);
    setErr("");
    try {
      await request(`/me/commerce/carts/${bundle.cart.id}/service-groups/${groupId}`, "PATCH", payload);
      await runReprice(bundle.cart.id);
      return true;
    } catch (e) {
      setErr(
        e instanceof RequestError
          ? localizeErrorCode(e.code, locale, e.message)
          : String(e),
      );
      return false;
    } finally {
      setBusy(false);
    }
  }

  async function removeGroup(groupId: string) {
    if (!bundle.cart?.id) return;
    setBusy(true);
    setErr("");
    try {
      const res = await request(`/me/commerce/carts/${bundle.cart.id}/service-groups/${groupId}`, "DELETE", {});
      setBundle(res);
      if (res.service_groups?.length > 0) {
        await runReprice(bundle.cart.id);
      } else {
        setSummary(null);
      }
      const cartsListRes = await request("/me/commerce/carts").catch(() => null);
      if (Array.isArray(cartsListRes?.carts)) {
        setActiveCarts(
          cartsListRes.carts.filter((c: { status: string }) => c.status === "draft" || c.status === "quoted"),
        );
      }
    } catch (e) {
      setErr(
        e instanceof RequestError
          ? localizeErrorCode(e.code, locale, e.message)
          : String(e),
      );
    } finally {
      setBusy(false);
    }
  }

  async function deleteEmptyDraftCart(cartId: string) {
    setBusy(true);
    setErr("");
    setNotice("");
    try {
      await request(`/me/commerce/carts/${cartId}`, "DELETE", {});
      const remaining = activeCarts.filter((c) => c.id !== cartId);
      const nextCartId = bundle.cart?.id === cartId ? remaining[0]?.id : bundle.cart?.id;
      await refreshAll(true, nextCartId);
      setNotice(zh ? "已删除空草稿。" : "Empty draft deleted.");
    } catch (e) {
      setErr(
        e instanceof RequestError
          ? localizeErrorCode(e.code, locale, e.message)
          : String(e),
      );
    } finally {
      setBusy(false);
    }
  }

  async function duplicateGroup(groupId: string) {
    if (!bundle.cart?.id) return;
    setBusy(true);
    setErr("");
    try {
      await request(`/me/commerce/carts/${bundle.cart.id}/service-groups/${groupId}/duplicate`, "POST", {});
      await runReprice(bundle.cart.id);
    } catch (e) {
      setErr(
        e instanceof RequestError
          ? localizeErrorCode(e.code, locale, e.message)
          : String(e),
      );
    } finally {
      setBusy(false);
    }
  }

  function buildCoveragesPayload(
    mods: Array<{
      module_code: string;
      coverage_qty: number;
      overlap_mode: "allow_overlap" | "dedicated_sample";
      pricing_snapshot?: Record<string, unknown>;
    }>,
  ) {
    return mods.map((m) => ({
      module_code: m.module_code,
      coverage_qty: m.coverage_qty,
      overlap_mode: m.overlap_mode,
      unit_cents: 0,
      subtotal_cents: 0,
      ...(m.pricing_snapshot ? { pricing_snapshot: m.pricing_snapshot } : {}),
    }));
  }

  async function applyPreset(grp: CartServiceGroup, preset: "basic" | "standard") {
    const product = catalog?.product_types.find((pt) => pt.id === grp.catalog_product_type_id);
    const selected = preset === "standard" ? product?.standard_preset ?? [] : [];
    const modules = selected.map(({ module_code, option_code, billing_unit }) => ({
      module_code,
      coverage_qty: billing_unit === "per_piece" || billing_unit === "per_set" ? grp.purchased_base_inspection_qty : 1,
      overlap_mode: "allow_overlap" as const,
      pricing_snapshot: { option_code, coverage_mode: "exact_count" },
    }));
    await patchGroup(grp.id, { preset, module_coverages: buildCoveragesPayload(modules) });
  }

  async function toggleGroupModule(grp: CartServiceGroup, mod: CatalogModule) {
    if (mod.code === "M01") return;
    const billingUnit = mod.options[mod.default_option]?.billing_unit ?? mod.billing_unit;
    const exists = grp.module_coverages.some((c) => c.module_code === mod.code);
    if (["M02","M09","M10"].includes(mod.code) && !exists) {
      setEditingModule(grp.id + ":" + mod.code);
      return;
    }
    const nextList = exists
      ? grp.module_coverages.filter((c) => c.module_code !== mod.code)
      : [
          ...grp.module_coverages,
          {
            module_code: mod.code,
            coverage_qty: billingUnit === "per_piece" || billingUnit === "per_set" ? grp.purchased_base_inspection_qty : 1,
            overlap_mode: "allow_overlap" as const,
            pricing_snapshot: { option_code: mod.default_option, coverage_mode: "exact_count" },
          },
        ];
    await patchGroup(grp.id, { preset: "custom", module_coverages: buildCoveragesPayload(nextList) });
  }

  async function previewBatchApply(sourceGrp: CartServiceGroup) {
    if (!bundle.cart?.id) return;
    const otherIds = bundle.service_groups.filter((g) => g.id !== sourceGrp.id).map((g) => g.id);
    if (otherIds.length === 0) return;
    setBusy(true);
    setErr("");
    try {
      const res = await request(`/me/commerce/carts/${bundle.cart.id}/apply-modules-batch`, "POST", {
        source_group_id: sourceGrp.id,
        target_group_ids: otherIds,
        modules: buildCoveragesPayload(sourceGrp.module_coverages),
        dry_run: true,
      });
      setBatchSourceGroupId(sourceGrp.id);
      setBatchPreview(res.previews ?? []);
    } catch (e) {
      setErr(
        e instanceof RequestError
          ? localizeErrorCode(e.code, locale, e.message)
          : String(e),
      );
    } finally {
      setBusy(false);
    }
  }

  async function confirmBatchApply() {
    if (!bundle.cart?.id || !batchSourceGroupId) return;
    const src = bundle.service_groups.find((g) => g.id === batchSourceGroupId);
    const otherIds = bundle.service_groups.filter((g) => g.id !== batchSourceGroupId).map((g) => g.id);
    if (!src || otherIds.length === 0) return;
    setBusy(true);
    setErr("");
    try {
      await request(`/me/commerce/carts/${bundle.cart.id}/apply-modules-batch`, "POST", {
        source_group_id: src.id,
        target_group_ids: otherIds,
        modules: buildCoveragesPayload(src.module_coverages),
        dry_run: false,
      });
      setBatchSourceGroupId(null);
      setBatchPreview(null);
      await runReprice(bundle.cart.id);
      setNotice(
        zh ? "已按兼容模块规则批量应用至其他分组。" : "Applied compatible modules across other cart groups.",
      );
    } catch (e) {
      setErr(
        e instanceof RequestError
          ? localizeErrorCode(e.code, locale, e.message)
          : String(e),
      );
    } finally {
      setBusy(false);
    }
  }

  async function updateReportLocaleChoice(choice: "en" | "zh" | "both") {
    if (!bundle.cart?.id) return;
    const set: EnabledLocale[] =
      choice === "en" ? ["en-US"] : choice === "zh" ? ["zh-CN"] : ["en-US", "zh-CN"];
    const primary: EnabledLocale = choice === "zh" ? "zh-CN" : "en-US";
    setBusy(true);
    setErr("");
    try {
      const updated = await request(`/me/commerce/carts/${bundle.cart.id}`, "PATCH", {
        report_locale_set: set,
        primary_report_locale: primary,
      });
      setBundle(updated);
    } catch (e) {
      setErr(
        e instanceof RequestError
          ? localizeErrorCode(e.code, locale, e.message)
          : String(e),
      );
    } finally {
      setBusy(false);
    }
  }

  async function handleCheckoutSubmit() {
    if (!bundle.cart?.id || !canCheckout || !selectedPaymentChannel || checkoutInFlight.current) return;
    checkoutInFlight.current = true;
    setBusy(true);
    setErr("");
    try {
      const termsRow = catalog?.terms.find((tm) => tm.kind === "terms");
      const res = await request(`/cart/${bundle.cart.id}/pay`, "POST", {
        channel: selectedPaymentChannel,
        terms_version_id: termsRow?.id ?? null,
        terms_version_ids: catalog?.terms?.map((tm) => tm.id) ?? [],
        report_locale_set: bundle.cart.report_locale_set,
        primary_report_locale: bundle.cart.primary_report_locale,
        acknowledgements: acks,
        confirm_price_change: confirmPriceChange,
      });
      setCheckoutResult(res);
      if (res.checkout_url && typeof window !== "undefined") {
        setNotice(
          zh
            ? `订单 ${res.order_public_no} 已锁价并跳转 Stripe 收银台…`
            : `Order ${res.order_public_no} quote frozen; redirecting to Stripe Checkout…`,
        );
        window.location.assign(res.checkout_url);
        return;
      }
      if (selectedPaymentChannel === "paypal_manual" && res.state === "requires_payment" && res.payment_page_path) {
        window.location.assign(res.payment_page_path);
        return;
      }
      setNotice(
        res.state === "paid"
          ? (zh
            ? `订单 ${res.order_public_no} 已到账，可前往寄送样品。`
            : `Order ${res.order_public_no} payment confirmed; Send Your Items is unlocked.`)
          : (zh
            ? `订单 ${res.order_public_no} 已创建并锁价，等待完成支付。`
            : `Order ${res.order_public_no} created with frozen quote and awaiting payment confirmation.`),
      );
    } catch (e) {
      if (
        e instanceof RequestError &&
        (e.code === "PRICE_CHANGED_RECONFIRM_REQUIRED" || e.code === "BENCHMARK_VERSION_CHANGED") &&
        bundle.cart?.id
      ) {
        await runReprice(bundle.cart.id).catch(() => undefined);
      }
      setErr(
        e instanceof RequestError
          ? localizeErrorCode(e.code, locale, e.message)
          : String(e),
      );
    } finally {
      checkoutInFlight.current = false;
      setBusy(false);
    }
  }

  const sellableCategories = useMemo(
    () => (catalog?.categories ?? []).filter((c) => c.sellable),
    [catalog],
  );
  const effectiveCategory = requestedCategory ?? (categoryFilter === "all" ? undefined : categoryFilter);

  const visibleGroups = useMemo(() => {
    const counts = new Map<string, { group_code: string; group_name_zh: string; group_name_en: string; count: number }>();
    for (const pt of catalog?.product_types ?? []) {
      if (effectiveCategory && pt.category_slug !== effectiveCategory) continue;
      const cur = counts.get(pt.group_code);
      if (cur) cur.count += 1;
      else {
        counts.set(pt.group_code, {
          group_code: pt.group_code,
          group_name_zh: pt.group_name_zh,
          group_name_en: pt.group_name_en,
          count: 1,
        });
      }
    }
    return Array.from(counts.values());
  }, [catalog, effectiveCategory]);

  const filteredProducts = useMemo(() => {
    const q = search.trim().toLowerCase();
    return (catalog?.product_types ?? []).filter((pt) => {
      if (effectiveCategory && pt.category_slug !== effectiveCategory) return false;
      if (groupFilter !== "all" && pt.group_code !== groupFilter) return false;
      if (!q) return true;
      return (
        pt.name_en.toLowerCase().includes(q) ||
        pt.name_zh.toLowerCase().includes(q) ||
        pt.code.toLowerCase().includes(q)
      );
    });
  }, [catalog, search, groupFilter, effectiveCategory]);

  const totalCatalogPages = Math.max(1, Math.ceil(filteredProducts.length / CATALOG_PAGE_SIZE));
  const safeCatalogPage = Math.min(catalogPage, totalCatalogPages);
  const pagedProducts = useMemo(
    () => filteredProducts.slice((safeCatalogPage - 1) * CATALOG_PAGE_SIZE, safeCatalogPage * CATALOG_PAGE_SIZE),
    [filteredProducts, safeCatalogPage],
  );

  const inactiveCategories = useMemo(
    () => (catalog?.categories ?? []).filter((c) => !c.sellable),
    [catalog],
  );

  const offeredChannels = (["stripe", "paypal_manual"] as const).filter(provider =>
    paymentChannels.some(channel => channel.provider_key === provider && channel.available &&
      (channel.environment !== "live" || catalog?.pricing_book?.business_approved === true)));
  const selectedPaymentChannel = paymentChannel && offeredChannels.includes(paymentChannel)
    ? paymentChannel : offeredChannels[0];
  const requiredTerms = ["terms", "privacy", "restricted_items", "report_notice"];
  const termsReady = requiredTerms.every(kind => catalog?.terms.some(term => term.kind === kind));
  const acknowledged = Object.values(acks).every(Boolean);
  const canCheckout = Boolean(!busy && !catalogLoadFailed && summary && !summary.manual_quote_required &&
    summary.total_cents !== null && bundle.service_groups.length && termsReady && acknowledged &&
    (!summary.price_changed || confirmPriceChange));
  const inquiryPath = zh ? "/zh/contact" : "/contact";

  const reportLocaleChoice: "en" | "zh" | "both" = useMemo(() => {
    const set = bundle.cart?.report_locale_set ?? ["en-US"];
    if (set.includes("en-US") && set.includes("zh-CN")) return "both";
    if (set.includes("zh-CN")) return "zh";
    return "en";
  }, [bundle.cart?.report_locale_set]);

  const displayManualQuote =
    summary?.manual_quote_required ?? bundle.service_groups.some((g) => g.manual_quote_required);
  const missingStructure = summary?.groups.some(group => group.structure_quote_status === "needs_details") ?? false;
  const manualStructure = summary?.groups.some(group => group.structure_quote_status === "manual") ?? false;
  const displayTotalCents = useMemo(() => {
    if (summary) return summary.total_cents;
    if (bundle.service_groups.length === 0) return null;
    if (bundle.service_groups.some((g) => g.manual_quote_required || g.quoted_total_cents === null)) {
      return null;
    }
    return bundle.service_groups.reduce((acc, g) => acc + Number(g.quoted_total_cents ?? 0), 0);
  }, [summary, bundle.service_groups]);

  const summaryPanelContent = (
    <div className="stack-sm">
      <div className="card-head">
        <h3>{zh ? "商业报价摘要" : "Commercial Summary"}</h3>
        {summary?.book_version && <Tag tone="blue">v{summary.book_version}</Tag>}
      </div>
      {bundle.service_groups.length === 0 ? (
        <p className="muted small">
          {zh
            ? "在左侧目录点击商品类型即可开始，无需提前建立商品库或填写 SKU。"
            : "Select any standard product type to start—no product profile or SKU required."}
        </p>
      ) : (
        <>
          <div className="stack-xs">
            {(summary?.groups ?? bundle.service_groups.map((g) => ({
              group_id: g.id,
              group_label: g.group_label,
              service_type: g.service_type,
              expected_inbound_qty: g.expected_inbound_qty,
              purchased_base_inspection_qty: g.purchased_base_inspection_qty,
              subtotal_cents: g.quoted_total_cents,
              manual_quote_required: g.manual_quote_required,
              variants: undefined,
              variant_module_coverages: undefined,
              measurement_execution: undefined,
              line_items: [],
            }))).map((g) => {
              const bundleGroup = bundle.service_groups.find((bg) => bg.id === g.group_id);
              const hasVariants = (bundleGroup?.optional_variant_matrix?.length ?? 0) > 0 || Boolean(variantEdits[g.group_id]);
              return (
              <div key={g.group_id} className="card flat" style={{ padding: "10px 12px" }}>
                <div className="row" style={{ justifyContent: "space-between", alignItems: "center" }}>
                  <strong>{localizedGroupTitle(g.group_id, g.group_label)}</strong>
                  <strong>{fmtUsd(g.subtotal_cents, locale, Boolean((g as { manual_quote_required?: boolean }).manual_quote_required))}</strong>
                </div>
                <div className="muted small">
                  {serviceTypeLabel(g.service_type, zh)} · {zh ? `委托检 ${g.purchased_base_inspection_qty} / 入仓 ${g.expected_inbound_qty}` : `${g.purchased_base_inspection_qty} inspected / ${g.expected_inbound_qty} inbound`}
                </div>
                {!!g.variants?.length && <ul className="small muted">
                  {g.variants.map(variant => <li key={variant.variant_id}>
                    {[variant.sku_code, variant.color, variant.size, variant.supplier_alias, variant.purchase_order_ref]
                      .filter(Boolean).join(" · ")}
                    {" × "}{variant.inspection_qty}
                    {g.variant_module_coverages?.flatMap(coverage => {
                      const qty = coverage.allocations[variant.variant_id];
                      const label = g.line_items.find(line => line.module_code === coverage.module_code && line.option_code === coverage.option_code);
                      const module = catalog?.modules.find(module => module.code === coverage.module_code);
                      const name = label ? (zh ? label.label_zh : label.label_en) : (zh ? module?.name_zh : module?.name_en);
                      return qty && name ? [<span key={coverage.module_code}> · {name} × {qty}</span>] : [];
                    })}
                  </li>)}
                </ul>}
                {!!g.measurement_execution?.points.length && <p className="small muted">
                  {g.measurement_execution.selection_mode === "specified" ? (zh ? "指定点位" : "Selected points")
                    : g.measurement_execution.selection_mode === "all" ? (zh ? "全部适用点位" : "All applicable points")
                      : (zh ? "测量点位" : "Measurement points")} ({g.measurement_execution.points.length}){" · "}
                  {g.measurement_execution.points.map(point => zh ? point.name_zh : point.name_en).join(zh ? "、" : ", ")}
                </p>}
                {g.line_items?.map((li) => (
                  <div
                    key={li.code}
                    className="row small muted"
                    style={{ justifyContent: "space-between", alignItems: "baseline", gap: 8, flexWrap: "nowrap", marginTop: 4 }}
                  >
                    <span style={{ minWidth: 0 }}>
                      {zh ? li.label_zh : li.label_en} × {li.quantity}
                    </span>
                    <span style={{ flexShrink: 0, whiteSpace: "nowrap", fontVariantNumeric: "tabular-nums" }}>
                      {fmtUsd(li.amount_cents, locale)}
                    </span>
                  </div>
                ))}
                {step !== 2 && (
                  <div className="cart-summary-controls">
                    {hasVariants ? (
                      <span className="small muted">
                        {zh ? "数量由变体明细汇总" : "Qty managed by variants"}
                      </span>
                    ) : (
                      <QtyStepper
                        value={g.purchased_base_inspection_qty}
                        min={g.service_type === "compare" ? 2 : 1}
                        disabled={busy}
                        zh={zh}
                        label={zh ? "调整购物车数量" : "Adjust cart quantity"}
                        onChange={(nextQty) => {
                          const nextInbound = bundleGroup?.is_full_batch_inbound
                            ? Math.max(g.expected_inbound_qty, nextQty)
                            : nextQty;
                          void patchGroup(g.group_id, {
                            purchased_base_inspection_qty: nextQty,
                            expected_inbound_qty: nextInbound,
                          });
                        }}
                      />
                    )}
                    <button
                      type="button"
                      className="button sm danger"
                      disabled={busy}
                      onClick={() => void removeGroup(g.group_id)}
                    >
                      {zh ? "移除" : "Remove"}
                    </button>
                  </div>
                )}
              </div>
              );
            })}
          </div>

          {summary && summary.order_fixed_fee_cents > 0 && (
            <div className="row small" style={{ justifyContent: "space-between" }}>
              <span>{zh ? "订单固定受理费（每单一次）" : "Order Preparation Fee (once per checkout)"}</span>
              <span>{fmtUsd(summary.order_fixed_fee_cents, locale)}</span>
            </div>
          )}
          {summary && summary.minimum_topup_cents > 0 && (
            <div className="row small" style={{ justifyContent: "space-between" }}>
              <span>{zh ? "最低消费差额补足（整单一次）" : "Minimum Order Top-Up (once per checkout)"}</span>
              <span>{fmtUsd(summary.minimum_topup_cents, locale)}</span>
            </div>
          )}

          <div className="row" style={{ justifyContent: "space-between", borderTop: "1px solid #d7e0ee", paddingTop: 10 }}>
            <strong>{zh ? "质检服务总计 (USD)" : "Inspection Total (USD)"}</strong>
            <strong>{fmtUsd(displayTotalCents, locale, displayManualQuote)}</strong>
          </div>

          {step === 0 && (
            <button
              type="button"
              className="button primary full"
              disabled={hasVariantEdits || busy}
              onClick={() => setStep(1)}
            >
              {zh ? "下一步：配置质检 →" : "Next: Configure Inspection →"}
            </button>
          )}
          {step === 1 && (
            <button
              type="button"
              className="button primary full"
              disabled={hasVariantEdits || busy}
              onClick={() => void reviewQuote()}
            >
              {zh ? "下一步：核对报价与支付 →" : "Next: Review & Pay →"}
            </button>
          )}

          <div className="card flat small muted" style={{ padding: "10px 12px" }}>
            <div>
              <strong>{zh ? "后续按实发生费用：" : "Post-inspection charges (separate):"}</strong>
            </div>
            <div>
              {zh
                ? "国内寄出/退回运费将在打包称重后按实际报价（非 $0 包邮）。"
                : "Domestic return / forwarder freight is quoted after packing & weight (never $0)."}
            </div>
            <div>
              {zh
                ? `报告发布日起含 ${catalog?.storage_policy.free_days_after_report ?? 15} 个自然日免费保管；确认样需独立付费合同。`
                : `${catalog?.storage_policy.free_days_after_report ?? 15} free calendar days after report publish; Golden Samples use separate custody contracts.`}
            </div>
            <div className="row" style={{ gap: 10, marginTop: 6 }}>
              <Link href={zh ? "/zh/shipping-calculator" : "/shipping-calculator"}>
                {zh ? "运费估算器" : "Shipping Calculator"}
              </Link>
              <Link href={zh ? "/zh/storage" : "/storage"}>
                {zh ? "15 天保管规则" : "15-Day Storage Policy"}
              </Link>
            </div>
          </div>
        </>
      )}
    </div>
  );

  if (loading) {
    return (
      <section className="panel">
        <h1>{zh ? "新建质检委托" : "Create an Inspection"}</h1>
        <p className="muted">{zh ? "正在加载开放目录与现行价格表…" : "Loading catalog & live pricing schedule…"}</p>
      </section>
    );
  }

  return (
    <section className="stack">
      <div className="panel">
        <div className="card-head">
          <div>
            <h1>{zh ? "新建质检委托" : "Create an Inspection"}</h1>
            <p className="muted">
              {zh
                ? "选择商品、配置质检、核对与支付。商品档案、图片、SKU 和采购单均可选填。"
                : "3-Step Catalog Checkout: Select Products → Configure Inspection → Review & Pay (no product profile, photos, SKU, or PO required)"}
            </p>
          </div>
          <div className="actions">
            <Link className="button sm ghost" href="/product-history">
              {zh ? "历史商品复用" : "Product History"}
            </Link>
          </div>
        </div>

        <div className="checkout-stepper" role="tablist" aria-label={zh ? "下单步骤" : "Checkout steps"}>
          {[
            [0, zh ? "1. 选择商品" : "1. Select Products"],
            [1, zh ? "2. 配置质检" : "2. Configure Inspection"],
            [2, zh ? "3. 核对与支付" : "3. Review & Pay"],
          ].map(([idx, label]) => {
            const active = step === idx;
            const locked = busy || (idx !== 0 && (hasVariantEdits || bundle.service_groups.length === 0));
            return (
              <button
                key={String(idx)}
                type="button"
                role="tab"
                aria-selected={active}
                className={`checkout-step${active ? " active" : ""}`}
                disabled={locked}
                onClick={() => {
                  if (idx === 0 && step === 0) {
                    const panel = document.getElementById("catalog-selection-panel");
                    panel?.scrollIntoView({ behavior: "smooth", block: "nearest" });
                    const targetControl = servicePicker.current ?? panel?.querySelector<HTMLElement>("button, a, select, input");
                    targetControl?.focus();
                    return;
                  }
                  if (idx === 2) void reviewQuote();
                  else setStep(idx as 0 | 1);
                }}
              >
                <span className="checkout-step-num" aria-hidden="true">{String(Number(idx) + 1)}</span>
                <span>{String(label).replace(/^\d+\.\s*/, "")}</span>
              </button>
            );
          })}
        </div>
      </div>

      {err && (
        <div className="panel" role="alert" style={{ borderColor: "#d9534f" }}>
          <strong>{zh ? "暂时无法完成此操作。" : "We couldn’t complete that action."}</strong> {err}
          {catalogLoadFailed && <div className="actions"><button type="button" className="button" onClick={() => void refreshAll()}>
            {zh ? "重新载入目录和购物车" : "Reload catalog and cart"}
          </button></div>}
        </div>
      )}

      {draftNumber && <section className="panel stack-sm" aria-labelledby="archived-draft-title">
        <h2 id="archived-draft-title">{zh ? "核对历史草稿" : "Review a previous draft"}</h2>
        {!validDraftNumber || archivedLookup.error || archivedDetail.error ? (
          <p role="alert">{zh ? "暂时无法读取此草稿。请检查当前账户或从委托记录重新打开。" : "This draft could not be opened. Check your account or reopen it from your orders."}{" "}
            <Link href="/orders">{zh ? "查看委托记录" : "View orders"}</Link></p>
        ) : archivedDraft ? (<>
          <p>{zh ? "选择一行带入服务和件数，再选择当前可用的商品、规格和附加项。旧草稿不变，不复制价格、确认样、付款或历史授权。" :
            "Choose a line to reuse its service and quantity. Select the current product, variants and extras below. The original stays intact. Prices, references, payments and authorizations do not carry over."}</p>
          {(archivedDraft.lines ?? []).map((line:{id:string;service:string;quantity:number;title?:Record<string,string>},i:number)=>{
            const service = line.service;
            const supported = service==="inspection" || service==="compare" || service==="reference_match";
            return <div key={line.id} className="row between flexwrap">
              <strong>{i+1}. {line.title?.[locale] || line.title?.en || (zh ? "历史检验" : "Previous inspection")} × {line.quantity}</strong>
              <button type="button" className="button sm" disabled={!supported || busy || !catalog} onClick={()=>{
                if (!supported) return;
                serviceEdited.current = true;
                setStep(0);
                setNewServiceType(service);
                setCardQtyByProduct({});
                setDraftPrefillQty(Math.max(defaultQtyForService(service), line.quantity));
                setNewFullBatch(false);
                setNewInboundQty(line.quantity);
                setSelectedRefId("");
                setGroupFilter("all");
                setRequestedCategory(undefined);
                setSearch("");
                setNotice(zh ? "已填入服务和件数。请选择对应商品，确认后才会加入购物车。" : "Service and quantity filled in. Choose the correct product to add this line to your cart.");
                requestAnimationFrame(()=>servicePicker.current?.focus());
              }}>{supported ? (zh ? "带入服务和件数" : "Use service & quantity") : (zh ? "服务已停用" : "Service retired")}</button>
            </div>;
          })}
          <Link href={"/orders/"+draftNumber}>{zh ? "查看原草稿详情与备注" : "View original details and notes"}</Link>
        </>) : original && (original.state!=="draft" || archivedDetail.data) ? (
          <p>{zh ? "该记录已不再是草稿，未创建重复委托。" : "This order is no longer a draft. No duplicate was created."}{" "}
            <Link href={"/orders/"+draftNumber}>{zh ? "查看原委托" : "View order"}</Link></p>
        ) : <p role="status">{zh ? "正在读取草稿…" : "Opening draft…"}</p>}
      </section>}

      {activeCarts.length > 1 && (
        <div className="panel row" style={{ justifyContent: "space-between", flexWrap: "wrap", gap: 8 }}>
          <span className="small muted">
            {zh ? `当前共有 ${activeCarts.length} 份独立活动购物车：` : `${activeCarts.length} active draft carts in workspace:`}
          </span>
          <div className="row start" style={{ gap: 8 }}>
            {activeCarts.map((c, idx) => (
              <span key={c.id} className="action-wrap" style={{ gap: 4 }}>
                <Link
                  href={`/cart?cart_id=${encodeURIComponent(c.id)}`}
                  className={`button sm ${bundle.cart?.id === c.id ? "primary" : "ghost"}`}
                >
                  {zh ? `草稿 #${idx + 1}（${c.group_count} 组）` : `Draft #${idx + 1} (${c.group_count} grp)`}
                </Link>
                {c.group_count === 0 && (
                  <button
                    type="button"
                    className="button sm danger"
                    disabled={busy}
                    aria-label={zh ? `删除空草稿 #${idx + 1}` : `Delete empty draft #${idx + 1}`}
                    onClick={() => void deleteEmptyDraftCart(c.id)}
                  >
                    {zh ? "删除" : "Delete"}
                  </button>
                )}
              </span>
            ))}
          </div>
        </div>
      )}

      {claimPreview && (
        <div className="panel stack-sm" style={{ borderColor: "#2b6cb0" }} data-testid="anon-draft-claim-panel">
          <div className="card-head">
            <div>
              <h2>{zh ? "恢复匿名估价草稿到正式购物车" : "Restore Your Anonymous Estimate Draft"}</h2>
              <p className="muted small">
                {zh
                  ? `草稿模式：${claimPreview.mode} · 保留语言：${claimPreview.preserved_locale} · 第 ${claimPreview.draft_revision} 版`
                  : `Mode: ${claimPreview.mode} · Preserved locale: ${claimPreview.preserved_locale} · Rev ${claimPreview.draft_revision}`}
              </p>
            </div>
            <button type="button" className="button sm ghost" onClick={handleDismissClaimPreview}>
              {zh ? "放弃认领并清除本地令牌" : "Discard Draft Token"}
            </button>
          </div>

          {claimPreview.is_expired && (
            <div className="notice" role="status">
              <p style={{ margin: 0 }}>
                {zh
                  ? "该匿名草稿已超过有效期，但已为您保留配置；系统已按当前最新目录重新试算，需确认后再恢复。"
                  : "This anonymous draft has expired; inputs were preserved and repriced against today's catalog. Confirm below to restore."}
              </p>
              <label className="check" style={{ marginTop: 8 }}>
                <input
                  type="checkbox"
                  checked={ackExpiredRestore}
                  onChange={(e) => setAckExpiredRestore(e.target.checked)}
                />
                {zh ? "确认按实时目录重新核价并恢复此过期草稿" : "Confirm live repricing and restore expired draft"}
              </label>
            </div>
          )}

          {claimPreview.evaluation?.pricing_unavailable && (
            <div className="line-note error" role="alert">
              {zh
                ? "当前系统暂无已生效的正式价格表（非 $0）；您的草稿输入已安全保留，暂不可直接下单。"
                : "No published pricing book is currently effective (not $0); your draft inputs remain preserved."}
            </div>
          )}

          {claimPreview.evaluation && !claimPreview.evaluation.pricing_unavailable && (
            <>
              <div className="stack-xs">
                {(claimPreview.evaluation.groups as Array<Record<string, any>>).map((g) => (
                  <div key={g.group_id} className="card flat" style={{ padding: "8px 12px" }}>
                    <div className="row" style={{ justifyContent: "space-between", alignItems: "center" }}>
                      <strong>
                        {zh ? (g.product_type_name_zh ?? g.product_type_code) : (g.product_type_name_en ?? g.product_type_code)} ({g.service_type} · {g.base_qty})
                      </strong>
                      <Tag
                        tone={
                          g.claimability === "claimable"
                            ? "green"
                            : g.claimability === "partially_available" || g.claimability === "benchmark_selection_required"
                              ? "blue"
                              : "red"
                        }
                      >
                        {g.claimability}
                      </Tag>
                    </div>
                    {g.unavailable_reason_zh && (
                      <div className="small muted">{zh ? g.unavailable_reason_zh : g.unavailable_reason_en}</div>
                    )}
                    {Array.isArray(g.discontinued_modules) && g.discontinued_modules.length > 0 && (
                      <ul className="small" style={{ margin: "4px 0", paddingLeft: 18 }}>
                        {g.discontinued_modules.map((dm: Record<string, string>) => (
                          <li key={`${g.group_id}:${dm.module_code}`}>
                            {zh ? dm.reason_zh : dm.reason_en}
                          </li>
                        ))}
                      </ul>
                    )}
                    {g.service_type === "reference_match" &&
                      Array.isArray(g.callable_benchmarks) &&
                      g.callable_benchmarks.length > 0 && (
                        <label className="small" style={{ display: "block", marginTop: 6 }}>
                          {zh ? "选择有效已付费确认样基准：" : "Select active paid Golden Sample:"}
                          <select
                            value={groupBenchmarks[g.group_id] ?? ""}
                            onChange={(e) => {
                              const nextBenchmarks = { ...groupBenchmarks };
                              if (e.target.value) nextBenchmarks[g.group_id] = e.target.value;
                              else delete nextBenchmarks[g.group_id];
                              setGroupBenchmarks(nextBenchmarks);
                              void inspectPendingAnonDraft(nextBenchmarks);
                            }}
                          >
                            <option value="">{zh ? "请选择确认样基准…" : "Select Golden Sample…"}</option>
                            {g.callable_benchmarks.map((cb: Record<string, any>) => (
                              <option key={cb.reference_sample_id} value={cb.reference_sample_id}>
                                {cb.item_code} · v{cb.version} ({cb.category_slug})
                              </option>
                            ))}
                          </select>
                        </label>
                      )}
                  </div>
                ))}
              </div>

              {(claimPreview.evaluation.price_changed || claimPreview.evaluation.surviving_rate_changed) && (
                <div className="notice" role="status">
                  <p style={{ margin: 0 }}>
                    <strong>{zh ? "价格或版本发生变更：" : "Pricing updated since saved estimate:"}</strong>{" "}
                    {zh
                      ? `原估算 v${claimPreview.evaluation.saved_book_version ?? "?"} (${fmtUsd(claimPreview.evaluation.saved_total_cents, locale)}) → 当前 v${claimPreview.evaluation.current_book_version ?? "?"} (${fmtUsd(claimPreview.evaluation.current_total_cents, locale)})`
                      : `Saved v${claimPreview.evaluation.saved_book_version ?? "?"} (${fmtUsd(claimPreview.evaluation.saved_total_cents, locale)}) → Live v${claimPreview.evaluation.current_book_version ?? "?"} (${fmtUsd(claimPreview.evaluation.current_total_cents, locale)})`}
                  </p>
                  <label className="check" style={{ marginTop: 8 }}>
                    <input
                      type="checkbox"
                      checked={ackPriceChange}
                      onChange={(e) => setAckPriceChange(e.target.checked)}
                    />
                    {zh ? "我已核对旧新价格差异并确认按最新价目认领" : "I reviewed the updated prices and confirm"}
                  </label>
                </div>
              )}

              {claimPreview.evaluation.has_unavailable_or_discontinued && (
                <div className="notice" role="status">
                  <strong>{zh ? "存在已停售、不可用或缺少基准的项目：" : "Affected discontinued / unavailable items:"}</strong>
                  <div className="row start" style={{ gap: 12, marginTop: 8 }}>
                    <label className="check">
                      <input
                        type="radio"
                        name="discontinued_action"
                        checked={discontinuedAction === "remove_affected"}
                        onChange={() => setDiscontinuedAction("remove_affected")}
                      />
                      {zh ? "仅移除受影响项，认领其余有效组（不自动替换服务）" : "Remove affected items only (no auto-substitution)"}
                    </label>
                    <label className="check">
                      <input
                        type="radio"
                        name="discontinued_action"
                        checked={discontinuedAction === "manual_quote_handoff"}
                        onChange={() => setDiscontinuedAction("manual_quote_handoff")}
                      />
                      {zh ? "保留完整草稿并转人工报价" : "Keep full draft & request manual quote"}
                    </label>
                  </div>
                </div>
              )}

              {claimPreview.existing_cart && (
                <div className="notice" role="status">
                  <strong>
                    {zh
                      ? `检测到现有购物车（${claimPreview.existing_cart.service_group_count} 个服务组 / ${claimPreview.existing_cart.total_purchased_base_qty} 件）：请选择处理方式（禁止静默覆盖）`
                      : `Existing non-empty cart detected (${claimPreview.existing_cart.service_group_count} group(s), ${claimPreview.existing_cart.total_purchased_base_qty} pcs): choose how to proceed`}
                  </strong>
                  <div className="row start" style={{ gap: 12, marginTop: 8 }}>
                    {(
                      [
                        ["merge", zh ? "合并到现有购物车" : "Merge into existing cart"],
                        ["replace", zh ? "归档旧购物车并替换为新草稿" : "Archive existing & replace with draft"],
                        ["keep_separate", zh ? "保留两份独立购物车草稿" : "Keep both as separate draft carts"],
                      ] as const
                    ).map(([val, lbl]) => (
                      <label key={val} className="check">
                        <input
                          type="radio"
                          name="claim_strategy"
                          checked={claimStrategy === val}
                          onChange={() => setClaimStrategy(val)}
                        />
                        {lbl}
                      </label>
                    ))}
                  </div>
                </div>
              )}

              <div className="actions">
                <button
                  type="button"
                  className="button primary"
                  disabled={claimBusy || claimPreview.evaluation.pricing_unavailable}
                  onClick={() => void handleExecuteClaim()}
                >
                  {claimBusy
                    ? (zh ? "正在处理认领…" : "Claiming draft…")
                    : discontinuedAction === "manual_quote_handoff"
                      ? (zh ? "保留草稿并前往人工询价 →" : "Preserve Draft & Request Manual Quote →")
                      : (zh ? "确认恢复到正式购物车 →" : "Confirm & Restore Into Cart →")}
                </button>
              </div>
            </>
          )}
        </div>
      )}
      {notice && (
        <div className="panel" role="status" style={{ borderColor: "#2e7d32" }}>
          {notice}
        </div>
      )}

      {/* Mobile collapsible summary */}
      <div className="panel mobile-only-summary">
        <button
          type="button"
          className="button sm full ghost"
          onClick={() => setMobileSummaryOpen((v) => !v)}
          aria-expanded={mobileSummaryOpen}
        >
          {mobileSummaryOpen
            ? (zh ? "收起商业摘要" : "Hide Commercial Summary")
            : `${zh ? "查看商业摘要" : "View Commercial Summary"} · ${fmtUsd(displayTotalCents, locale, displayManualQuote)}`}
        </button>
        {mobileSummaryOpen && <div style={{ marginTop: 12 }}>{summaryPanelContent}</div>}
      </div>

      <div className="cart-two-col-layout" style={{ display: "grid", gridTemplateColumns: "minmax(0, 1.65fr) minmax(290px, 1fr)", gap: 16, alignItems: "start" }}>
        <div className="stack">
          {step === 0 && !catalogLoadFailed && (
            <>
              <div id="catalog-selection-panel" className="panel stack-sm">
                <div className="card-head">
                  <h2>{zh ? "从标准商品目录选择" : "Select standard products"}</h2>
                  {Boolean(catalog?.pricing_available && catalog.product_types.length) && (
                    <button
                      type="button"
                      className="button sm"
                      onClick={() => setShowHistoryPicker((v) => !v)}
                    >
                      {zh ? "从历史商品一键加入" : "Reuse from Product History"}
                    </button>
                  )}
                </div>

                {!catalog?.pricing_available ? <div className="notice" role="status">
                  <p>{zh ? "在线报价暂未开放。您可以提交质检需求，由我们核对服务范围和费用。" :
                    "Online quotes are currently unavailable. Send your inspection requirements to request a quote."}</p>
                  <Link className="button primary" href={inquiryPath}>{zh ? "提交质检需求" : "Request a quote"}</Link>
                </div> : !catalog.product_types.length ? <div className="notice" role="status">
                  <p>{zh ? "目前没有可在线选择的商品类型。" : "No product types are currently available to order online."}</p>
                  <Link className="button primary" href={inquiryPath}>{zh ? "提交质检需求" : "Request a quote"}</Link>
                </div> : <>
                {showHistoryPicker && (
                  <div className="card flat stack-xs" style={{ padding: 12 }}>
                    <strong>{zh ? "历史商品（重新按现价计算）" : "Product History (repriced live)"}</strong>
                    {historyItems.length === 0 ? (
                      <p className="muted small">
                        {zh ? "暂无已核实的历史商品。" : "No verified product history items yet."}
                      </p>
                    ) : (
                      historyItems.map((h) => (
                        <div key={h.id} className="row" style={{ justifyContent: "space-between", alignItems: "center" }}>
                          <div>
                            <strong>{h.display_alias || (zh ? h.catalog_name_zh : h.catalog_name_en)}</strong>
                            <span className="muted small"> · {h.catalog_code}</span>
                          </div>
                          <button
                            type="button"
                            className="button sm primary"
                            disabled={busy || !h.current_sellable}
                            onClick={() => void addFromHistory(h.id)}
                          >
                            {h.current_sellable
                              ? (zh ? "加入购物车" : "Add to Cart")
                              : (zh ? "类目未开放" : "Unavailable")}
                          </button>
                        </div>
                      ))
                    )}
                  </div>
                )}

                <div className="cart-config-bar">
                  <label className="stack-xs">
                    <span className="small muted">{zh ? "服务类型" : "Service"}</span>
                    <select
                      ref={servicePicker}
                      value={newServiceType}
                      onChange={(e) => {
                        serviceEdited.current = true;
                        setNewServiceType(e.target.value as "inspection" | "compare" | "reference_match");
                        setCardQtyByProduct({});
                        setDraftPrefillQty(null);
                      }}
                    >
                      <option value="inspection">{zh ? "标准验货" : "Standard Inspection"}</option>
                      <option value="compare">{zh ? "样品横向对比" : "Side-by-Side Compare"}</option>
                      <option value="reference_match">{zh ? "确认样匹配" : "Golden Sample Match"}</option>
                    </select>
                  </label>
                  <label className="cart-batch-toggle">
                    <input
                      type="checkbox"
                      checked={newFullBatch}
                      onChange={(e) => {
                        setNewFullBatch(e.target.checked);
                        if (e.target.checked && newInboundQty < 50) setNewInboundQty(50);
                      }}
                    />
                    <span>{zh ? "整批到仓但仅抽检部分" : "Full batch inbound (inspect partial)"}</span>
                  </label>
                  {newFullBatch && (
                    <label className="stack-xs">
                      <span className="small muted">{zh ? "预计总到仓件数" : "Expected Inbound Qty"}</span>
                      <input
                        type="number"
                        min={defaultQtyForService(newServiceType)}
                        max={100000}
                        value={newInboundQty}
                        onChange={(e) => setNewInboundQty(Math.max(defaultQtyForService(newServiceType), Number(e.target.value || 1)))}
                      />
                    </label>
                  )}
                </div>

                {requestedCategory && <button type="button" className="button sm" onClick={() => setRequestedCategory(undefined)}>
                  {zh ? "查看所有品类" : "Show all categories"}
                </button>}
                {newServiceType === "reference_match" && (
                  <div className="card flat stack-xs" style={{ padding: 12 }}>
                    <strong>{zh ? "选择有效的确认样基准" : "Select an eligible golden sample"}</strong>
                    {!goldenSamples?.reference_match_capability_ready ? (
                      <p className="muted small">
                        {zh
                          ? "当前确认样匹配能力尚未就绪，暂不开放匹配下单。"
                          : "Golden Sample Matching capability is currently unavailable."}
                      </p>
                    ) : goldenSamples.callable_samples.length === 0 ? (
                      <p className="muted small">
                        {zh
                          ? "您账户暂无处于有效已付托管期内的确认样。封存未付、冻结、到期或他人基准均不可调用；请先建立并激活确认样。"
                          : "No active, paid, non-expired Golden Sample exists on your account. Sealed/unpaid, frozen, expired, or external benchmarks cannot be matched."}
                      </p>
                    ) : (
                      <select value={selectedRefId} onChange={(e) => setSelectedRefId(e.target.value)}>
                        {goldenSamples.callable_samples.map((gs) => (
                          <option key={gs.reference_sample_id} value={gs.reference_sample_id}>
                            {gs.item_code} (v{gs.version} · {gs.category_slug}{gs.seal_code ? ` · ${gs.seal_code}` : ""})
                          </option>
                        ))}
                      </select>
                    )}
                    {goldenSamples && goldenSamples.ineligible_samples.length > 0 && (
                      <div className="small muted">
                        {zh ? "不可调用确认样：" : "Ineligible benchmarks:"}{" "}
                        {goldenSamples.ineligible_samples
                          .map((s) => `${s.item_code} (${s.state}: ${s.ineligible_code})`)
                          .join(" · ")}
                      </div>
                    )}
                  </div>
                )}

                <div className="cart-filter-bar">
                  <input
                    type="search"
                    aria-label={zh ? "搜索标准商品" : "Search standard products"}
                    placeholder={zh ? "搜索商品，例如 T 恤、卫衣" : "Search products, e.g. T-shirt or hoodie"}
                    value={search}
                    onChange={(e) => {
                      setSearch(e.target.value);
                      setCatalogPage(1);
                    }}
                  />
                  {!requestedCategory && sellableCategories.length > 0 && (
                    <div className="cart-filter-chips" aria-label={zh ? "品类筛选" : "Product categories"}>
                      <button
                        type="button"
                        className={`button sm ${categoryFilter === "all" ? "primary" : "ghost"}`}
                        onClick={() => {
                          setCategoryFilter("all");
                          setGroupFilter("all");
                          setCatalogPage(1);
                        }}
                      >
                        {zh ? "全部品类" : "All Categories"}
                      </button>
                      {sellableCategories.map((c) => (
                        <button
                          key={c.slug}
                          type="button"
                          className={`button sm ${categoryFilter === c.slug ? "primary" : "ghost"}`}
                          onClick={() => {
                            setCategoryFilter(c.slug);
                            setGroupFilter("all");
                            setCatalogPage(1);
                          }}
                        >
                          {c.labels?.[locale] ?? c.labels?.[zh ? "zh-CN" : "en"] ?? c.slug}
                        </button>
                      ))}
                    </div>
                  )}
                  <div className="cart-filter-chips" aria-label={zh ? "商品分组筛选" : "Product sub-groups"}>
                    <button
                      type="button"
                      className={`button sm ${groupFilter === "all" ? "primary" : "ghost"}`}
                      onClick={() => {
                        setGroupFilter("all");
                        setCatalogPage(1);
                      }}
                    >
                      {zh ? "全部分组" : "All Groups"} ({visibleGroups.reduce((s, g) => s + g.count, 0)})
                    </button>
                    {visibleGroups.map((g) => (
                      <button
                        key={g.group_code}
                        type="button"
                        className={`button sm ${groupFilter === g.group_code ? "primary" : "ghost"}`}
                        onClick={() => {
                          setGroupFilter(g.group_code);
                          setCatalogPage(1);
                        }}
                      >
                        {zh ? g.group_name_zh : g.group_name_en} ({g.count})
                      </button>
                    ))}
                  </div>
                </div>

                <div className="grid cols2">
                  {pagedProducts.map((pt) => {
                    const serviceSupported = pt.available_services.includes(newServiceType);
                    const chosenRef = goldenSamples?.callable_samples.find(
                      (s) => s.reference_sample_id === selectedRefId,
                    );
                    const refCategoryMatch = !chosenRef || chosenRef.category_slug === pt.category_slug;
                    const refBlocked =
                      newServiceType === "reference_match" &&
                      (!goldenSamples?.reference_match_capability_ready || !chosenRef || !refCategoryMatch);
                    const minQty = defaultQtyForService(newServiceType);
                    const cardQty = getCardQty(pt.id);
                    const inCartQty = bundle.service_groups
                      .filter((g) => g.catalog_product_type_id === pt.id && g.service_type === newServiceType)
                      .reduce((sum, g) => sum + g.purchased_base_inspection_qty, 0);
                    return (
                      <div key={pt.id} className="card flat" style={{ padding: 12 }}>
                        <div className="row" style={{ justifyContent: "space-between", alignItems: "start" }}>
                          <div>
                            <strong>{zh ? pt.name_zh : pt.name_en}</strong>
                            <div className="small muted">{zh ? pt.group_name_zh : pt.group_name_en}</div>
                          </div>
                          <div style={{ textAlign: "right" }}>
                            <strong>{pt.conditional_questions?.length
                              ? (zh ? "按结构核价" : "Price depends on construction")
                              : fmtUsd(pt.unit_base_cents, locale, pt.manual_quote_required)}</strong>
                            {!pt.conditional_questions?.length && !pt.manual_quote_required && (
                              <span className="small muted"> {pt.billing_unit === "set" ? (zh ? "/ 套" : "/ set") : (zh ? "/ 件" : "/ pc")}</span>
                            )}
                          </div>
                        </div>
                        {inCartQty > 0 && (
                          <div>
                            <Tag tone="green">{zh ? `已在购物车 · ${inCartQty} 件` : `In cart · ${inCartQty}`}</Tag>
                          </div>
                        )}
                        {pt.conditional_questions?.length > 0 && <StructureQuestions questions={pt.conditional_questions}
                          answers={structureInputs[pt.id] ?? {}} disabled={busy}
                          onChange={answers => setStructureInputs(current => ({ ...current, [pt.id]: answers }))} />}
                        <div className="cart-product-footer">
                          <QtyStepper
                            value={cardQty}
                            min={minQty}
                            disabled={busy || !catalog?.pricing_available || !serviceSupported || refBlocked}
                            zh={zh}
                            label={zh ? `${pt.name_zh} 质检件数` : `${pt.name_en} quantity`}
                            onChange={(next) => setCardQtyByProduct((prev) => ({ ...prev, [pt.id]: next }))}
                          />
                          <button
                            type="button"
                            className="button sm primary"
                            disabled={busy || !catalog?.pricing_available || !serviceSupported || refBlocked}
                            onClick={() => void addCatalogProductToCart(pt)}
                          >
                            {zh ? "+ 加入购物车" : "+ Add to Cart"}
                          </button>
                        </div>
                      </div>
                    );
                  })}
                </div>

                {filteredProducts.length === 0 && <p role="status">{zh ? "没有匹配的商品，请调整搜索或分类。" : "No products match. Change the search or category filter."}</p>}
                {totalCatalogPages > 1 && (
                  <div className="row" style={{ paddingTop: 4 }} aria-label={zh ? "商品目录分页" : "Catalog pagination"}>
                    <button
                      type="button"
                      className="button sm ghost"
                      disabled={safeCatalogPage <= 1}
                      onClick={() => setCatalogPage((p) => Math.max(1, p - 1))}
                    >
                      {zh ? "← 上一页" : "← Previous"}
                    </button>
                    <span className="small muted">
                      {zh
                        ? `第 ${safeCatalogPage} / ${totalCatalogPages} 页（共 ${filteredProducts.length} 个商品）`
                        : `Page ${safeCatalogPage} of ${totalCatalogPages} (${filteredProducts.length} items)`}
                    </span>
                    <button
                      type="button"
                      className="button sm ghost"
                      disabled={safeCatalogPage >= totalCatalogPages}
                      onClick={() => setCatalogPage((p) => Math.min(totalCatalogPages, p + 1))}
                    >
                      {zh ? "下一页 →" : "Next →"}
                    </button>
                  </div>
                )}
                {inactiveCategories.length > 0 && (
                  <p className="small muted">
                    {zh ? "暂未开放自助下单：" : "Online ordering is unavailable for: "}
                    {inactiveCategories.map((c) => c.labels?.[locale] ?? c.labels?.en ?? c.slug).join(zh ? "、" : ", ")}
                  </p>
                )}
                </> }
              </div>

              {bundle.service_groups.length > 0 && (
                <div className="panel stack-sm">
                  <div className="card-head">
                    <h2>{zh ? `当前购物车分组 (${bundle.service_groups.length})` : `Cart Service Groups (${bundle.service_groups.length})`}</h2>
                    <button type="button" className="button primary sm" disabled={hasVariantEdits || busy} onClick={() => setStep(1)}>
                      {zh ? "下一步：配置质检模块 →" : "Next: Configure Inspection →"}
                    </button>
                  </div>
                  {hasVariantEdits && <p className="small" role="status">{zh ? "请先保存或取消变体更改。" : "Save or discard variant changes to continue."}</p>}
                  {bundle.service_groups.map((grp) => {
                    const questions = catalog?.product_types.find(pt => pt.id === grp.catalog_product_type_id)?.conditional_questions ?? [];
                    const variants = (grp.optional_variant_matrix ?? []).filter((row): row is CommerceVariant =>
                      typeof row.variant_id === "string" && typeof row.inspection_qty === "number");
                    return (
                    <div key={grp.id} className="card flat stack-xs" style={{ padding: 12 }}>
                      <div className="row" style={{ justifyContent: "space-between", alignItems: "center", flexWrap: "wrap" }}>
                        <div>
                          <strong>{localizedGroupTitle(grp.id, grp.group_label)}</strong>
                          <span className="muted small"> · {serviceTypeLabel(grp.service_type, zh)}</span>
                        </div>
                        <div className="actions">
                          <button type="button" className="button sm ghost" disabled={busy} onClick={() => void duplicateGroup(grp.id)}>
                            {zh ? "复制分组" : "Duplicate"}
                          </button>
                          <button type="button" className="button sm danger" disabled={busy} onClick={() => void removeGroup(grp.id)}>
                            {zh ? "移除" : "Remove"}
                          </button>
                        </div>
                      </div>
                      <div className="row start" style={{ gap: 12, alignItems: "end" }}>
                        <div className="stack-xs">
                          <span className="small muted">{zh ? "委托检测件数" : "Inspected Qty"}</span>
                          <QtyStepper
                            value={grp.purchased_base_inspection_qty}
                            min={grp.service_type === "compare" ? 2 : 1}
                            max={Math.max(10000, grp.expected_inbound_qty)}
                            disabled={busy || variants.length > 0 || Boolean(variantEdits[grp.id])}
                            zh={zh}
                            label={zh ? "委托检测件数" : "Inspected Qty"}
                            onChange={(nextPurchased) => {
                              const nextInbound = grp.is_full_batch_inbound
                                ? Math.max(grp.expected_inbound_qty, nextPurchased)
                                : nextPurchased;
                              void patchGroup(grp.id, {
                                purchased_base_inspection_qty: nextPurchased,
                                expected_inbound_qty: nextInbound,
                              });
                            }}
                          />
                        </div>
                        <div className="stack-xs">
                          <span className="small muted">{zh ? "预计总到仓件数" : "Expected Inbound Qty"}</span>
                          <QtyStepper
                            value={grp.expected_inbound_qty}
                            min={grp.purchased_base_inspection_qty}
                            max={100000}
                            disabled={busy}
                            zh={zh}
                            label={zh ? "预计总到仓件数" : "Expected Inbound Qty"}
                            onChange={(nextIn) => {
                              void patchGroup(grp.id, {
                                expected_inbound_qty: nextIn,
                                is_full_batch_inbound: nextIn > grp.purchased_base_inspection_qty,
                              });
                            }}
                          />
                        </div>
                      </div>
                      {questions.length > 0 && <StructureQuestions questions={questions} answers={grp.structure_answers ?? {}}
                        disabled={busy} onChange={structure_answers => void patchGroup(grp.id, { structure_answers })} />}
                      {(grp.service_type === "inspection" || variants.length > 0) && <CustomerVariantEditor
                        value={variants} quantity={grp.purchased_base_inspection_qty} busy={busy} zh={zh}
                        onDirty={dirty => setVariantEdits(current => ({ ...current, [grp.id]: dirty }))}
                        onSave={rows => {
                          const inspectionQty = rows.reduce((sum, row) => sum + row.inspection_qty, 0) || grp.purchased_base_inspection_qty;
                          const inboundQty = grp.is_full_batch_inbound ? Math.max(grp.expected_inbound_qty, inspectionQty) : inspectionQty;
                          return patchGroup(grp.id, {
                            optional_variant_matrix: rows,
                            purchased_base_inspection_qty: inspectionQty,
                            expected_inbound_qty: inboundQty,
                            is_full_batch_inbound: inboundQty > inspectionQty,
                          });
                        }}
                      />}
                      <details className="small">
                        <summary>{zh ? "选填补充信息（SKU / 供应商别名 / 采购单 / 对比尺码确认）" : "Optional Info (SKU / Supplier Alias / PO / Compare Size Confirmation)"}</summary>
                        <div className="row start" style={{ gap: 8, marginTop: 8 }}>
                          <input
                            type="text"
                            placeholder={zh ? "选填 SKU" : "Optional SKU"}
                            defaultValue={grp.optional_sku_ref ?? ""}
                            onBlur={(e) => void patchGroup(grp.id, { optional_sku_ref: e.target.value || null })}
                          />
                          <input
                            type="text"
                            placeholder={zh ? "选填供应商别名" : "Optional supplier alias"}
                            defaultValue={grp.optional_supplier_alias ?? ""}
                            onBlur={(e) => void patchGroup(grp.id, { optional_supplier_alias: e.target.value || null })}
                          />
                          <input
                            type="text"
                            placeholder={zh ? "选填采购单号" : "Optional PO ref"}
                            defaultValue={grp.optional_po_ref ?? ""}
                            onBlur={(e) => void patchGroup(grp.id, { optional_po_ref: e.target.value || null })}
                          />
                          {grp.service_type === "compare" && (
                            <label className="row small" style={{ gap: 6 }}>
                              <input
                                type="checkbox"
                                checked={grp.structure_answers?.size_mismatch_confirmed === true}
                                onChange={(e) =>
                                  void patchGroup(grp.id, {
                                    structure_answers: {
                                      ...(grp.structure_answers ?? {}),
                                      size_mismatch_confirmed: e.target.checked,
                                    },
                                  })
                                }
                              />
                              <span>{zh ? "若含不同尺码样品，本人确认仍作横向对比" : "Confirm comparability if samples use differing sizes"}</span>
                            </label>
                          )}
                        </div>
                      </details>
                    </div>
                    );
                  })}
                </div>
              )}
            </>
          )}

          {step === 1 && (
            <div className="panel stack-sm">
              <div className="card-head">
                <h2>{zh ? "配置质检模块和覆盖数量" : "Configure inspection modules and coverage"}</h2>
                <div className="actions">
                  <button type="button" className="button sm ghost" disabled={busy || editingModule !== null} onClick={() => setStep(0)}>
                    ← {zh ? "返回选品" : "Back"}
                  </button>
                  <button
                    type="button"
                    className="button sm primary"
                    disabled={busy || editingModule !== null}
                    onClick={() => void reviewQuote()}
                  >
                    {zh ? "下一步：核对报价 →" : "Next: Review & Pay →"}
                  </button>
                </div>
              </div>

              {err && (
                <div className="notice error" role="alert">
                  <strong>{zh ? "暂时无法更新质检配置：" : "Couldn’t update inspection module:"}</strong> {err}
                </div>
              )}

              {bundle.service_groups.map((grp) => {
                const ptMeta = catalog?.product_types.find((p) => p.id === grp.catalog_product_type_id);
                const applicableSet = new Set(ptMeta?.applicable_module_codes ?? []);
                const eligibleGroupMods = (catalog?.modules ?? []).flatMap(module => {
                  if (module.code === "M01" || !applicableSet.has(module.code)) return [];
                  if (grp.service_type === "inspection" && module.code === "M10") {
                    const options = Object.fromEntries(Object.entries(module.options).filter(([code]) => ptMeta?.video_option_codes?.includes(code)));
                    const defaultOption = options[module.default_option] ? module.default_option : Object.keys(options)[0];
                    return defaultOption ? [{ ...module, options, default_option: defaultOption }] : [];
                  }
                  if (grp.service_type === "inspection") return [module];
                  if (["M09","M10"].includes(module.code)) return [];
                  const options = Object.fromEntries(Object.entries(module.options).filter(([,option]) =>
                    !["per_test_group","per_carton"].includes(option.billing_unit ?? module.billing_unit)));
                  const defaultOption = options[module.default_option] ? module.default_option : Object.keys(options)[0];
                  return defaultOption ? [{...module,options,default_option:defaultOption}] : [];
                });
                const threshold = catalog?.sampling_threshold ?? 20;
                const covVisible =
                  grp.purchased_base_inspection_qty >= threshold || Boolean(expandedCoverageGroups[grp.id]);

                return (
                  <div key={grp.id} className="card flat stack-sm" style={{ padding: 14 }}>
                    <div className="row" style={{ justifyContent: "space-between", alignItems: "center", flexWrap: "wrap" }}>
                      <div>
                        <strong>{localizedGroupTitle(grp.id, grp.group_label)}</strong>
                        <span className="muted small"> · {serviceTypeLabel(grp.service_type, zh)} · {fmtUsd(grp.quoted_total_cents, locale, grp.manual_quote_required)}</span>
                      </div>
                      <div className="actions">
                        {(["basic", "standard"] as const).filter(pKey => pKey === "basic" || Boolean(ptMeta?.standard_preset?.length)).map((pKey) => (
                          <button
                            key={pKey}
                            type="button"
                            className={`button sm ${grp.preset === pKey ? "primary" : "ghost"}`}
                            disabled={busy || editingModule !== null}
                            onClick={() => void applyPreset(grp, pKey)}
                          >
                            {pKey === "basic" ? (zh ? "基础" : "Basic") : zh ? "标准" : "Standard"}
                          </button>
                        ))}
                        {grp.preset === "custom" && <Tag tone="outline">{zh ? "自定义" : "Custom"}</Tag>}
                        {bundle.service_groups.length > 1 && (
                          <button
                            type="button"
                            className="button sm ghost"
                            disabled={busy || editingModule !== null}
                            onClick={() => void previewBatchApply(grp)}
                          >
                            {zh ? "应用至其他分组" : "Apply to All"}
                          </button>
                        )}
                      </div>
                    </div>

                    {grp.purchased_base_inspection_qty < threshold && (
                      <div>
                        <button
                          type="button"
                          className="button sm ghost"
                          disabled={editingModule !== null}
                          onClick={() =>
                            setExpandedCoverageGroups((prev) => ({ ...prev, [grp.id]: !prev[grp.id] }))
                          }
                        >
                          {covVisible
                            ? (zh ? "收起逐模块覆盖件数设置" : "Hide per-module coverage")
                            : (zh ? "自定义加项抽检件数" : "Customize quantity")}
                        </button>
                      </div>
                    )}

                    <div className="stack-xs">
                      {eligibleGroupMods.map((mod) => {
                        const activeCov = grp.module_coverages.find((c) => c.module_code === mod.code);
                        const key = grp.id + ":" + mod.code;
                        const option = mod.options[String(activeCov?.pricing_snapshot?.option_code ?? mod.default_option)];
                        const livePriceSummary = formatModuleLivePriceSummary(
                          mod,
                          catalog?.pricing_book?.currency ?? "USD",
                          locale,
                        );
                        return (
                          <div
                            key={mod.code}
                            className={`stack-xs cart-module-row${editingModule === key ? " is-editing" : ""}`}
                          >
                            <div className="row" style={{ justifyContent: "space-between", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
                              <label className="row" style={{ gap: 8, alignItems: "flex-start", flex: "1 1 280px" }}>
                                <input type="checkbox" checked={Boolean(activeCov)}
                                  disabled={busy || editingModule !== null}
                                  onChange={() => void toggleGroupModule(grp, mod)} />
                                <span>
                                  <strong>
                                    {zh ? mod.name_zh : mod.name_en}
                                    {livePriceSummary ? (zh ? `（${livePriceSummary}）` : ` (${livePriceSummary})`) : ""}
                                  </strong>
                                  {mod.description_zh && <span className="muted small"> · {zh ? mod.description_zh : mod.description_en}</span>}
                                </span>
                              </label>
                              {activeCov && <div className="row small">
                                {option && <span>{zh ? option.label_zh : option.label_en} × {activeCov.coverage_qty} · {fmtUsd(activeCov.subtotal_cents, locale, option.manual_quote)}</span>}
                                {mod.code === "M02" && Number(activeCov.pricing_snapshot?.extra_points) > 0 &&
                                  <span>{zh ? `每件加测 ${activeCov.pricing_snapshot?.extra_points} 点` :
                                    `${activeCov.pricing_snapshot?.extra_points} extra points per item`}</span>}
                                {(covVisible || Object.keys(mod.options ?? {}).length > 1 || ["M02", "M09", "M10"].includes(mod.code)) && editingModule !== key && <button type="button" className="button sm"
                                  disabled={busy || editingModule !== null} onClick={() => setEditingModule(key)}>
                                  {zh ? "调整检测设置" : "Edit inspection settings"}
                                </button>}
                              </div>}
                            </div>
                            {editingModule === key && <ModuleCoverageForm module={mod} product={ptMeta} coverage={activeCov ?? {
                              module_code:mod.code, coverage_qty:mod.code === "M02" ? grp.purchased_base_inspection_qty : 1, overlap_mode:"allow_overlap", unit_cents:0, subtotal_cents:0,
                              pricing_snapshot:{option_code:mod.default_option},
                            }}
                              maxPieces={grp.purchased_base_inspection_qty} canAuthorize={grp.customer_authorized_destructive}
                              variants={grp.service_type === "inspection" ? (grp.optional_variant_matrix ?? []).filter(
                                (row): row is CommerceVariant => typeof row.variant_id === "string" && typeof row.inspection_qty === "number",
                              ) : []}
                              busy={busy} locale={locale} onCancel={() => setEditingModule(null)}
                              onSave={async (updated) => {
                                const coverages = [...grp.module_coverages.filter(c => c.module_code !== mod.code),updated];
                                const saved = await patchGroup(grp.id, { preset: "custom", module_coverages: buildCoveragesPayload(coverages) });
                                if (saved) setEditingModule(null);
                              }} />}
                          </div>
                        );
                      })}
                    </div>

                    {eligibleGroupMods.some(
                      (m) => m.requires_customer_authorization && grp.module_coverages.some((c) => c.module_code === m.code),
                    ) && (
                      <label className="row small" style={{ gap: 6 }}>
                        <input
                          type="checkbox"
                          checked={grp.customer_authorized_destructive}
                          onChange={(e) =>
                            void patchGroup(grp.id, { customer_authorized_destructive: e.target.checked })
                          }
                        />
                        <span>{zh ? "授权对所选抽检件执行破坏性验证" : "Authorize destructive testing on selected units"}</span>
                      </label>
                    )}

                    <CustomerSizeChartPanel
                      locale={locale}
                      serviceGroupId={grp.id}
                      groupLabel={grp.group_label}
                      activeSpec={grp.active_measurement_spec ?? null}
                      purchaseMaterialsCount={grp.purchase_materials_count ?? 0}
                      onUpdated={() => void refreshAll(false, bundle.cart?.id, true)}
                    />
                  </div>
                );
              })}

              {batchPreview && (
                <div className="card flat stack-xs" style={{ padding: 12, borderColor: "#3b82f6" }}>
                  <strong>{zh ? "批量复制模块预览（兼容校验与价格差额）" : "Batch Apply Preview"}</strong>
                  {batchPreview.map((p) => (
                    <div key={p.group_id} className="small">
                      <strong>{p.group_label}</strong>: {zh ? "将应用" : "Applies"} [{p.applied_module_codes.join(", ") || "M01"}] · {zh ? "新小计" : "Next subtotal"} {fmtUsd(p.next_total_cents, locale)}
                      {p.skipped_modules?.length > 0 && (
                        <span className="muted"> ({zh ? "跳过不兼容：" : "Skipped: "} {p.skipped_modules.map((s: any) => s.module_code).join(", ")})</span>
                      )}
                    </div>
                  ))}
                  <div className="actions">
                    <button type="button" className="button sm primary" disabled={busy} onClick={() => void confirmBatchApply()}>
                      {zh ? "确认应用" : "Confirm Apply"}
                    </button>
                    <button type="button" className="button sm ghost" onClick={() => setBatchPreview(null)}>
                      {zh ? "取消" : "Cancel"}
                    </button>
                  </div>
                </div>
              )}
            </div>
          )}

          {step === 2 && (
            <div className="panel stack-sm">
              <div className="card-head">
                <h2>{zh ? "核对报价与付款" : "Review and pay"}</h2>
                <button type="button" className="button sm ghost" onClick={() => setStep(1)}>
                  ← {zh ? "返回配置" : "Back"}
                </button>
              </div>

              {summary?.price_changed && (
                <div className="card flat stack-xs" style={{ padding: 12, borderColor: "#f59e0b" }}>
                  <strong>{zh ? "价格或检测范围已更新" : "Price or inspection scope updated"}</strong>
                  <label className="row small" style={{ gap: 6 }}>
                    <input
                      type="checkbox"
                      checked={confirmPriceChange}
                      onChange={(e) => setConfirmPriceChange(e.target.checked)}
                    />
                    <span>
                      {zh
                        ? `我已核对检测范围和最新合计 ${fmtUsd(summary.total_cents, locale)}`
                        : `I confirm the inspection scope and updated total ${fmtUsd(summary.total_cents, locale)}`}
                    </span>
                  </label>
                </div>
              )}

              <div className="card flat stack-xs" style={{ padding: 12 }}>
                <strong>{zh ? "报告交付语言（与当前界面语言解耦）" : "Report Delivery Language (decoupled from UI language)"}</strong>
                <div className="row start" style={{ gap: 12 }}>
                  {[
                    ["en", "English"],
                    ["zh", "简体中文"],
                    ["both", zh ? "双语各一份 (Both)" : "Both (English + Simplified Chinese)"],
                  ].map(([val, label]) => (
                    <label key={val} className="row small" style={{ gap: 6 }}>
                      <input
                        type="radio"
                        name="report_locale_choice"
                        checked={reportLocaleChoice === val}
                        disabled={busy}
                        onChange={() => void updateReportLocaleChoice(val as "en" | "zh" | "both")}
                      />
                      <span>{label}</span>
                    </label>
                  ))}
                </div>
              </div>

              <div className="card flat stack-xs" style={{ padding: 12 }}>
                <strong>{zh ? "结账前必读确认" : "Required Pre-Checkout Acknowledgements"}</strong>
                {[
                  ["terms_accepted", zh ? "同意平台《服务条款》及退改政策" : "Accept Terms of Service & cancellation rules"],
                  ["scope_limitations_accepted", zh ? "已知悉实际检验按选定样品执行，不含实验室认证" : "Understand inspection scope & non-lab boundaries"],
                  ["storage_policy_accepted", zh ? "已知悉报告发布后享 15 天免费保管及超期计费规则" : "Accept 15-day post-report free storage & overdue rules"],
                  ["no_aql_certification_accepted", zh ? "已知悉样品覆盖率报告不代表全批 AQL 质量认证" : "Acknowledge report verifies only submitted units (not AQL certification)"],
                ].map(([key, label]) => (
                  <label key={key} className="row small" style={{ gap: 6 }}>
                    <input
                      type="checkbox"
                      checked={Boolean(acks[key as keyof typeof acks])}
                      onChange={(e) => setAcks((prev) => ({ ...prev, [key]: e.target.checked }))}
                    />
                    <span>{label}</span>
                  </label>
                ))}
              </div>

              {summary?.manual_quote_required ? (
                <div className="card flat stack-xs" style={{ padding: 12, borderColor: "#d9534f" }}>
                  <strong>{missingStructure
                    ? (zh ? "请确认商品结构后核价" : "Confirm product construction")
                    : (zh ? "需要人工报价" : "Staff quote required")}</strong>
                  {missingStructure && <button type="button" className="button sm" onClick={() => setStep(0)}>
                    {zh ? "返回补充商品结构" : "Enter construction details"}
                  </button>}
                  {!missingStructure && !manualStructure && <p className="small muted">{summary.manual_quote_reasons.join(" · ")}</p>}
                  <Link className="button primary sm" href={zh ? "/zh/contact" : "/contact"}>
                    {zh ? "前往提交人工报价咨询" : "Request Structured Manual Quote"}
                  </Link>
                </div>
              ) : (
                <div className="stack-xs">
                  {!summary && <div className="notice" role="status">
                    {zh ? "需要最新报价才能付款。" : "Refresh the quote before paying."}
                    <div className="actions"><button type="button" className="button" disabled={busy} onClick={() => void reviewQuote()}>
                      {zh ? "重新核价" : "Refresh quote"}
                    </button></div>
                  </div>}
                  {!termsReady && <p className="notice" role="status">{zh ? "当前服务条款尚不可用，暂时无法确认付款。" : "The current service policies are unavailable. Payment is temporarily blocked."}</p>}
                  {!!summary && (paymentLoadFailed || offeredChannels.length === 0) && (
                    <div className="notice" role="status">
                      <p>{paymentLoadFailed
                        ? (zh ? "暂时无法读取付款方式。" : "Payment methods could not be loaded.")
                        : (zh ? "当前没有可用的付款方式，购物车已保存。" : "No payment method is currently available. Your cart is saved.")}</p>
                      <div className="actions">
                        <button type="button" className="button" onClick={async () => {
                          const result = await request("/me/payment-channels").catch(() => null);
                          setPaymentChannels(result?.channels ?? []);
                          setPaymentLoadFailed(result === null);
                        }}>{zh ? "重新检查付款方式" : "Check payment methods again"}</button>
                        <Link className="button" href={inquiryPath}>{zh ? "联系支持" : "Contact support"}</Link>
                      </div>
                    </div>
                  )}
                  {!!summary && offeredChannels.length > 0 && (
                    <fieldset className="form">
                      <legend>{zh ? "付款方式" : "Payment method"}</legend>
                      {offeredChannels.map(channel => (
                        <label className="checkrow" key={channel}>
                          <input type="radio" name="cart_payment_method" value={channel} disabled={busy}
                            checked={selectedPaymentChannel === channel} onChange={() => setPaymentChannel(channel)} />
                          {channel === "stripe"
                            ? (zh ? "银行卡或电子钱包（Stripe）" : "Card or digital wallet (Stripe)")
                            : (zh ? "PayPal 账单（财务核验）" : "PayPal invoice (verified by finance)")}
                        </label>
                      ))}
                    </fieldset>
                  )}
                  {!!summary && offeredChannels.length > 0 && !acknowledged &&
                    <p className="small muted">{zh ? "请确认以上条款后继续付款。" : "Confirm the acknowledgements above to continue."}</p>}
                  {!!summary && offeredChannels.length > 0 && <div className="actions">
                    <button type="button" className="button primary lg" disabled={!canCheckout || !selectedPaymentChannel}
                      onClick={() => void handleCheckoutSubmit()}>
                      {selectedPaymentChannel === "paypal_manual"
                        ? (zh ? "确认报价并前往 PayPal 账单页" : "Confirm quote and continue to PayPal invoice")
                        : (zh ? "确认报价并前往 Stripe 支付" : "Confirm quote and continue to Stripe")}
                    </button>
                  </div>}
                </div>
              )}

              {checkoutResult && (
                <div className="card flat stack-xs" style={{ padding: 12, borderColor: "#2e7d32" }}>
                  <strong>
                    {zh
                      ? `已创建订单 ${checkoutResult.order_public_no ?? ""}（已锁定原商户与商业快照）`
                      : `Order ${checkoutResult.order_public_no ?? ""} Frozen & Assigned to Original Merchant`}
                  </strong>
                  <div className="small muted">
                    {zh ? "合计：" : "Frozen Total: "}
                    {fmtUsd(checkoutResult.commercial_snapshot?.total_cents ?? checkoutResult.payment_handoff?.total_cents, locale)} ·{" "}
                    {checkoutResult.state ?? checkoutResult.payment_handoff?.settlement_status}
                  </div>
                  {(checkoutResult.payment_page_path || (checkoutResult.state === "paid" && checkoutResult.order_public_no)) && (
                    <div className="actions">
                      {checkoutResult.payment_page_path && (
                        <Link className="button sm primary" href={checkoutResult.payment_page_path}>
                          {zh ? "查看订单付款与收据状态" : "View Order Payment & Receipt"}
                        </Link>
                      )}
                      {checkoutResult.state === "paid" && checkoutResult.order_public_no && (
                        <Link className="button sm" href={`/orders/${checkoutResult.order_public_no}/send-items`}>
                          {zh ? "前往寄送样品" : "Go to Send Your Items"}
                        </Link>
                      )}
                    </div>
                  )}
                </div>
              )}
            </div>
          )}
        </div>

        <aside
          className="panel desktop-sticky-summary"
          style={{ position: "sticky", top: 84, maxHeight: "calc(100vh - 104px)", overflowY: "auto" }}
        >
          {summaryPanelContent}
        </aside>
      </div>
    </section>
  );
}
