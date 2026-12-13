import { randomBytes } from "node:crypto";
import { z } from "zod";
import type { DB } from "../db";
import { publicPolicy, requireStaffMfa } from "./auth";
import { BRAND_NAME } from "./brand";
import { audit, guard, hash, isDemo, one, Problem, role, uuid, type Actor } from "./common";
import type { EnabledLocale } from "./locale-contract";
import { resolvePortalRoute } from "./portal-routes";
import { getPublicContactConfig } from "./public-website";
import { requestFieldOrFormTranslation } from "./translation-workflow";
import { partitionTranslationFields } from "./translation-fields";
import { ensureWebsiteCmsSeeded, type CmsStructuredBlock, type CmsStructuredRefs } from "./website-cms-seed";

export const CMS_EDITOR_ROLES = ["super_admin", "template_admin", "reviewer"] as const;
export const CMS_PUBLISHER_ROLES = ["super_admin", "reviewer"] as const;
export const CMS_MEDIA_ROLES = ["super_admin", "template_admin", "reviewer"] as const;

const PROTECTED_CORE_SLUGS = new Set(["/", "/legal", "/legal/terms", "/legal/privacy"]);
const ALLOWED_EXTRA_CTA_ROUTES = new Set([
  "/",
  "/zh",
  "/catalog",
  "/categories",
  "/services/inspection",
  "/services/compare",
  "/services/reference",
  "/how-it-works",
  "/pricing",
  "/report-guide",
  "/faq",
  "/contact",
  "/legal",
  "/legal/terms",
  "/legal/privacy",
  "/legal/restricted-items",
  "/legal/report-notice",
  "/login",
  "/signup",
  "/orders/new",
]);

const UNSAFE_MARKUP_RE =
  /(<\s*\/?\s*(?:script|iframe|object|embed|svg|style|link|meta)\b|javascript\s*:|vbscript\s*:|data\s*:\s*text\/html|\bon[a-z]+\s*=)/i;

export function assertSafePlainText(value: string, fieldName: string): void {
  guard(
    !UNSAFE_MARKUP_RE.test(value),
    "UNSAFE_CMS_CONTENT",
    `Field '${fieldName}' contains disallowed HTML, script tags, or unsafe URI handlers.`,
    422,
  );
}

export function validateSafeCtaHref(href: string | null | undefined, fieldName: string): string | null {
  if (!href) return null;
  const trimmed = href.trim();
  if (!trimmed) return null;
  assertSafePlainText(trimmed, fieldName);
  guard(
    trimmed.startsWith("/") && !trimmed.startsWith("//") && !trimmed.includes("\\") && !/[\u0000-\u001f\u007f]/.test(trimmed),
    "UNSAFE_CTA_HREF",
    `Field '${fieldName}' must be an internal relative path starting with '/'.`,
    422,
  );
  const pathOnly = trimmed.split("?")[0]!.split("#")[0]!;
  const canonicalPath =
    pathOnly === "/zh" || pathOnly === "/zh/"
      ? "/"
      : pathOnly.startsWith("/zh/")
        ? pathOnly.slice(3) || "/"
        : pathOnly;
  const route = resolvePortalRoute(canonicalPath);
  const isAllowed =
    ALLOWED_EXTRA_CTA_ROUTES.has(canonicalPath) ||
    Boolean(route && (route.area === "public" || route.area === "customer"));
  guard(
    isAllowed,
    "BROKEN_CTA_TARGET",
    `Field '${fieldName}' points to an unrecognized or non-public route '${pathOnly}'.`,
    422,
  );
  return trimmed;
}

const blockSchema = z
  .object({
    block_id: z.string().trim().regex(/^[a-z0-9][a-z0-9_-]{1,63}$/),
    block_type: z.enum(["hero", "section_intro", "feature_list", "callout", "media_showcase", "faq_item", "cta_banner"]),
    enabled: z.boolean().default(true),
    sort_order: z.number().int().min(0).max(9999),
    eyebrow_zh: z.string().trim().max(120).nullable().optional(),
    eyebrow_en: z.string().trim().max(120).nullable().optional(),
    heading_zh: z.string().trim().max(240),
    heading_en: z.string().trim().max(240),
    body_zh: z.string().trim().max(3000),
    body_en: z.string().trim().max(3000),
    bullets_zh: z.array(z.string().trim().max(240)).max(12).optional(),
    bullets_en: z.array(z.string().trim().max(240)).max(12).optional(),
    cta_label_zh: z.string().trim().max(80).nullable().optional(),
    cta_label_en: z.string().trim().max(80).nullable().optional(),
    cta_href: z.string().trim().max(240).nullable().optional(),
    secondary_cta_label_zh: z.string().trim().max(80).nullable().optional(),
    secondary_cta_label_en: z.string().trim().max(80).nullable().optional(),
    secondary_cta_href: z.string().trim().max(240).nullable().optional(),
    media_asset_key: z.string().trim().regex(/^[a-z0-9][a-z0-9_-]{1,79}$/).nullable().optional(),
  })
  .strict();

const structuredRefsSchema = z
  .object({
    pricing_book_code: z.string().trim().regex(/^[a-z0-9_]{2,80}$/).nullable().optional(),
    service_type: z.enum(["inspection", "compare", "reference_match"]).nullable().optional(),
    legal_doc_types: z.array(z.enum(["terms", "privacy", "restricted_items", "report_notice"])).max(4).optional(),
    include_contact_config: z.boolean().optional(),
    include_category_catalog: z.boolean().optional(),
    sample_report_demo_notice: z.boolean().optional(),
  })
  .strict();

const cmsReviewedState = {
  expected_revision: z.number().int().min(1).optional(),
  expected_updated_at: z.string().datetime({ offset: true }).optional(),
};

export const updateCmsPageDraftSchema = z
  .object({
    ...cmsReviewedState,
    indexable: z.boolean().optional(),
    nav_group: z.enum(["header", "footer_services", "footer_company", "footer_legal", "none"]),
    nav_order: z.number().int().min(0).max(9999),
    nav_label_zh: z.string().trim().max(80),
    nav_label_en: z.string().trim().max(80),
    seo_title_zh: z.string().trim().max(180),
    seo_title_en: z.string().trim().max(180),
    seo_description_zh: z.string().trim().max(400),
    seo_description_en: z.string().trim().max(400),
    og_image_asset_id: z.string().uuid().nullable().optional(),
    blocks: z.array(blockSchema).min(1).max(24),
    structured_refs: structuredRefsSchema.optional(),
    apply_approved_translations: z.boolean().optional(),
  })
  .strict();

export const cmsSubmitReviewSchema = z
  .object({
    ...cmsReviewedState,
    note: z.string().trim().max(500).optional(),
  })
  .strict();

export const cmsPublishSchema = z
  .object({
    ...cmsReviewedState,
    note: z.string().trim().max(500).optional(),
    effective_from: z.string().datetime().optional(),
  })
  .strict();

export const cmsRollbackSchema = z
  .object({
    ...cmsReviewedState,
    target_version: z.number().int().min(1),
    reason: z.string().trim().min(6).max(500),
  })
  .strict();

export const cmsArchiveSchema = z
  .object({
    ...cmsReviewedState,
    reason: z.string().trim().min(6).max(500),
  })
  .strict();

export const cmsPreviewTokenSchema = z
  .object({
    viewport: z.enum(["desktop", "mobile"]).default("desktop"),
    service_state_sim: z.enum(["live", "paused", "capacity_limited"]).default("live"),
    ttl_minutes: z.number().int().min(5).max(120).default(30),
  })
  .strict();

export const cmsTranslateRequestSchema = z
  .object({
    mode: z.enum(["single_field", "whole_form", "force_retranslate", "auto_missing"]).default("whole_form"),
    expected_revision: z.number().int().min(1).optional(),
    source_locale: z.enum(["zh-CN", "en-US"]).default("zh-CN"),
    target_locale: z.enum(["zh-CN", "en-US"]).default("en-US"),
    fields: z
      .array(
        z
          .object({
            field_key: z.string().trim().min(1).max(80),
            source_text: z.string().trim().min(1).max(4000),
          })
          .strict(),
      )
      .min(1)
      .max(24)
      .optional(),
  })
  .strict();

export const publicMediaCreateSchema = z
  .object({
    asset_key: z.string().trim().regex(/^[a-z0-9][a-z0-9_-]{1,79}$/),
    public_url: z.string().trim().min(5).max(300),
    mime_type: z.enum(["image/webp", "image/png", "image/jpeg", "image/avif"]).default("image/webp"),
    width_px: z.number().int().min(16).max(8192).nullable().optional(),
    height_px: z.number().int().min(16).max(8192).nullable().optional(),
    alt_zh: z.string().trim().min(2).max(300),
    alt_en: z.string().trim().min(2).max(300),
    usage_scope: z.enum(["marketing", "sample_report", "brand", "og_image"]).default("marketing"),
    license_status: z.enum(["owned", "licensed", "synthetic_demo", "authorized_redacted"]).default("owned"),
    demonstration_badge: z.boolean().default(false),
    source_origin: z.string().trim().min(2).max(120).default("internal_studio"),
  })
  .strict();

export const publicMediaUpdateSchema = z
  .object({
    alt_zh: z.string().trim().min(2).max(300),
    alt_en: z.string().trim().min(2).max(300),
    usage_scope: z.enum(["marketing", "sample_report", "brand", "og_image"]),
    license_status: z.enum(["owned", "licensed", "synthetic_demo", "authorized_redacted"]),
    demonstration_badge: z.boolean(),
    source_origin: z.string().trim().min(2).max(120),
  })
  .strict();

export const publicMediaRevokeSchema = z
  .object({
    reason: z.string().trim().min(4).max(500),
    downloaded_copies_note: z.string().trim().max(500).optional(),
  })
  .strict();

export const publicFunnelEventSchema = z
  .object({
    event_type: z.enum([
      "page_view",
      "estimate_started",
      "estimate_succeeded",
      "estimate_manual_quote",
      "inquiry_submitted",
      "cta_checkout_click",
    ]),
    route_path: z
      .string()
      .trim()
      .min(1)
      .max(200)
      .refine(
        (p) => p.startsWith("/") && !p.startsWith("//") && !p.includes("\\") && !p.includes("?") && !p.includes("#"),
        "route_path must be a clean pathname without query strings or hashes.",
      ),
    locale: z.enum(["en-US", "zh-CN"]).default("en-US"),
    source_channel: z.enum(["direct", "organic", "referral", "campaign", "internal"]).default("direct"),
    outcome_code: z.string().trim().regex(/^[A-Z0-9_]{2,64}$/).nullable().optional(),
    service_code: z.string().trim().regex(/^[a-z0-9_]{2,40}$/).nullable().optional(),
  })
  .strict();

const funnelRateBuckets = new Map<string, { windowStart: number; count: number }>();

export function resetFunnelRateLimiter(): void {
  funnelRateBuckets.clear();
}

export function assertPublicFunnelRateLimit(rateKey: string, limit = 120, windowMs = 60_000): void {
  const now = Date.now();
  const entry = funnelRateBuckets.get(rateKey);
  if (!entry || now - entry.windowStart >= windowMs) {
    if (funnelRateBuckets.size > 10_000) funnelRateBuckets.clear();
    funnelRateBuckets.set(rateKey, { windowStart: now, count: 1 });
    return;
  }
  entry.count += 1;
  guard(
    entry.count <= limit,
    "RATE_LIMIT_EXCEEDED",
    "Too many analytics events submitted in a short window.",
    429,
  );
}

function validatePublicMediaUrl(url: string): string {
  const trimmed = url.trim();
  assertSafePlainText(trimmed, "public_url");
  guard(
    !trimmed.includes("..") &&
      !trimmed.includes("\\") &&
      !/(\/api\/|\/private\/|\/orders\/|\/evidence\/)/i.test(trimmed),
    "PRIVATE_PATH_FORBIDDEN",
    "Public media URLs must never reference private evidence, orders, or API endpoints.",
    422,
  );
  guard(
    /^\/(marketing|brand)\/[A-Za-z0-9/_.-]+$/.test(trimmed) || /^https:\/\/[A-Za-z0-9.-]+\/.+$/.test(trimmed),
    "INVALID_PUBLIC_MEDIA_URL",
    "Public media URL must live under /marketing/, /brand/, or an approved https:// CDN path.",
    422,
  );
  return trimmed;
}

function validatePageTextsAndBlocks(input: {
  nav_label_zh: string;
  nav_label_en: string;
  seo_title_zh: string;
  seo_title_en: string;
  seo_description_zh: string;
  seo_description_en: string;
  blocks: CmsStructuredBlock[];
}, allowMissingTranslation = false) {
  const needPair = (zh: string, en: string, name: string, min = 1) => {
    const lengths = [zh, en].map(value => [...value.trim()].length);
    guard(allowMissingTranslation
      ? lengths.every(length => length === 0 || length >= min) && lengths.some(length => length >= min)
      : lengths.every(length => length >= min),
      "CMS_TRANSLATION_REQUIRED", `Required copy is missing for ${name}.`, 422);
  };
  needPair(input.nav_label_zh, input.nav_label_en, "Navigation label");
  needPair(input.seo_title_zh, input.seo_title_en, "SEO title", 2);
  needPair(input.seo_description_zh, input.seo_description_en, "SEO description", 4);
  assertSafePlainText(input.nav_label_zh, "nav_label_zh");
  assertSafePlainText(input.nav_label_en, "nav_label_en");
  assertSafePlainText(input.seo_title_zh, "seo_title_zh");
  assertSafePlainText(input.seo_title_en, "seo_title_en");
  assertSafePlainText(input.seo_description_zh, "seo_description_zh");
  assertSafePlainText(input.seo_description_en, "seo_description_en");

  const seenBlockIds = new Set<string>();
  for (const b of input.blocks) {
    guard(!seenBlockIds.has(b.block_id), "DUPLICATE_BLOCK_ID", `Duplicate block_id '${b.block_id}'.`, 422);
    seenBlockIds.add(b.block_id);
    needPair(b.heading_zh, b.heading_en, `${b.block_id} heading`);
    needPair(b.body_zh, b.body_en, `${b.block_id} body`);
    const bulletCount = Math.max(b.bullets_zh?.length ?? 0, b.bullets_en?.length ?? 0);
    for (let i=0; i<bulletCount; i++) needPair(b.bullets_zh?.[i]??"",b.bullets_en?.[i]??"", `${b.block_id} bullet ${i+1}`);
    if (b.eyebrow_zh) assertSafePlainText(b.eyebrow_zh, `${b.block_id}.eyebrow_zh`);
    if (b.eyebrow_en) assertSafePlainText(b.eyebrow_en, `${b.block_id}.eyebrow_en`);
    assertSafePlainText(b.heading_zh, `${b.block_id}.heading_zh`);
    assertSafePlainText(b.heading_en, `${b.block_id}.heading_en`);
    assertSafePlainText(b.body_zh, `${b.block_id}.body_zh`);
    assertSafePlainText(b.body_en, `${b.block_id}.body_en`);
    for (const item of b.bullets_zh ?? []) assertSafePlainText(item, `${b.block_id}.bullets_zh`);
    for (const item of b.bullets_en ?? []) assertSafePlainText(item, `${b.block_id}.bullets_en`);
    if (b.cta_label_zh) assertSafePlainText(b.cta_label_zh, `${b.block_id}.cta_label_zh`);
    if (b.cta_label_en) assertSafePlainText(b.cta_label_en, `${b.block_id}.cta_label_en`);
    validateSafeCtaHref(b.cta_href, `${b.block_id}.cta_href`);
    if (b.secondary_cta_label_zh) assertSafePlainText(b.secondary_cta_label_zh, `${b.block_id}.secondary_cta_label_zh`);
    if (b.secondary_cta_label_en) assertSafePlainText(b.secondary_cta_label_en, `${b.block_id}.secondary_cta_label_en`);
    validateSafeCtaHref(b.secondary_cta_href, `${b.block_id}.secondary_cta_href`);
  }
}

type CmsDraft = z.infer<typeof updateCmsPageDraftSchema>;
type CmsTranslationField = {
  key: string; source: EnabledLocale; target: EnabledLocale; value: string; limit: number;
  apply: (copy: string) => void;
};

function missingCmsTranslations(draft: CmsDraft): CmsTranslationField[] {
  const fields: CmsTranslationField[] = [];
  const pair = (key: string, zh: unknown, en: unknown, limit: number, set: (side:"zh"|"en", copy:string)=>void) => {
    const z = typeof zh === "string" ? zh.trim() : "";
    const e = typeof en === "string" ? en.trim() : "";
    if (z && !e) fields.push({key,source:"zh-CN",target:"en-US",value:z,limit,apply:copy=>set("en",copy)});
    if (e && !z) fields.push({key,source:"en-US",target:"zh-CN",value:e,limit,apply:copy=>set("zh",copy)});
  };
  for (const [key, max] of [["nav_label",80],["seo_title",180],["seo_description",400]] as const) {
    pair(key,draft[`${key}_zh`],draft[`${key}_en`],max,(side,copy)=>{draft[`${key}_${side}`]=copy;});
  }
  for (const block of draft.blocks) {
    if (!block.enabled) continue;
    const prefix = `block_${hash(block.block_id).slice(0,20)}_`;
    for (const [key,max] of [["eyebrow",120],["heading",240],["body",3000],["cta_label",80],["secondary_cta_label",80]] as const) {
      pair(prefix+key,block[`${key}_zh`],block[`${key}_en`],max,(side,copy)=>{block[`${key}_${side}`]=copy;});
    }
    for (let i=0;i<Math.max(block.bullets_zh?.length??0,block.bullets_en?.length??0);i++) {
      pair(prefix+`bullet_${i+1}`,block.bullets_zh?.[i],block.bullets_en?.[i],240,(side,copy)=>{
        const key=`bullets_${side}` as const;
        const list=block[key]??[];
        while(list.length<=i) list.push("");
        list[i]=copy;
        block[key]=list;
      });
    }
  }
  return fields;
}

async function applyApprovedCmsTranslations(db: DB, pageId: string, revision:number, draft:CmsDraft) {
  const open = missingCmsTranslations(draft);
  if (!open.length) return 0;
  const rows = (await db.query<{
    field_key:string; locale:EnabledLocale; source_locale:EnabledLocale; source_hash:string;
    source_revision:number; status:string; translated_text:string|null;
  }>(`select distinct on (field_key, locale) field_key, locale, source_locale, source_hash,
       source_revision, status, translated_text from i18n_dynamic_translations
       where entity_type = 'cms_page' and entity_id = $1 and field_key = any($2)
       order by field_key, locale, revision desc`,[pageId,open.map(field=>field.key)])).rows;
  const byField = new Map(rows.map(row=>[`${row.field_key}:${row.locale}`,row]));
  let applied=0;
  for(const field of open) {
    const row=byField.get(`${field.key}:${field.target}`);
    const copy=row?.translated_text?.trim();
    if (!copy || !row || !["approved","published"].includes(row.status) || row.source_locale!==field.source ||
        Number(row.source_revision)>revision || row.source_hash!==hash(field.value) ||
        [...copy].length>field.limit) continue;
    assertSafePlainText(copy,field.key);
    field.apply(copy);
    applied++;
  }
  return applied;
}

async function assertReferencesValidForPublish(
  db: Pick<DB, "query">,
  pageSlug: string,
  ogImageAssetId: string | null,
  blocks: CmsStructuredBlock[],
) {
  if (ogImageAssetId) {
    const media = (
      await db.query<{ id: string; license_status: string }>(
        "select id, license_status from public_media_assets where id = $1",
        [ogImageAssetId],
      )
    ).rows[0];
    guard(media, "MEDIA_NOT_FOUND", "Referenced og_image_asset_id does not exist.", 422);
    guard(media.license_status !== "revoked", "MEDIA_REVOKED", "Revoked media assets cannot be published.", 409);
  }

  const mediaKeys = Array.from(
    new Set(blocks.map((b) => b.media_asset_key).filter((k): k is string => Boolean(k))),
  );
  if (mediaKeys.length > 0) {
    const mediaRows = (
      await db.query<{ asset_key: string; license_status: string }>(
        "select asset_key, license_status from public_media_assets where asset_key = any($1)",
        [mediaKeys],
      )
    ).rows;
    const byKey = new Map(mediaRows.map((m) => [m.asset_key, m.license_status]));
    for (const k of mediaKeys) {
      const status = byKey.get(k);
      guard(status, "MEDIA_NOT_FOUND", `Referenced public media key '${k}' does not exist.`, 422);
      guard(status !== "revoked", "MEDIA_REVOKED", `Public media key '${k}' has been revoked and cannot be referenced.`, 409);
    }
  }

  const targetPaths = Array.from(
    new Set(
      blocks
        .filter((b) => b.enabled !== false)
        .flatMap((b) => [b.cta_href, b.secondary_cta_href])
        .filter((h): h is string => Boolean(h))
        .map((h) => h.split("?")[0]!.split("#")[0]!)
        .map((p) => (p === "/zh" || p === "/zh/" ? "/" : p.startsWith("/zh/") ? p.slice(3) || "/" : p)),
    ),
  );

  if (targetPaths.length > 0) {
    const retired = (
      await db.query<{ path: string; http_status: number }>(
        "select path, http_status from public_retired_routes where path = any($1)",
        [targetPaths],
      )
    ).rows;
    guard(
      retired.length === 0,
      "CTA_POINTS_TO_RETIRED_ROUTE",
      `CTA links target retired route '${retired[0]?.path}' (HTTP ${retired[0]?.http_status}).`,
      422,
    );

    const cmsTargets = (
      await db.query<{ slug: string; status: string }>(
        "select slug, status from cms_pages where slug = any($1)",
        [targetPaths],
      )
    ).rows;
    const archived = cmsTargets.filter((t) => t.status === "archived" && t.slug !== pageSlug);
    guard(
      archived.length === 0,
      "CTA_POINTS_TO_ARCHIVED_PAGE",
      `CTA links target archived CMS page '${archived[0]?.slug}'.`,
      422,
    );
  }
}

async function hydrateStructuredRefs(
  db: DB,
  refs: CmsStructuredRefs | undefined | null,
  locale: EnabledLocale,
) {
  const resolved: Record<string, unknown> = {};
  if (!refs) return resolved;

  if (refs.pricing_book_code) {
    const bookRow = (
      await db.query<{
        code: string;
        version: number;
        currency: string;
        publication_scope: string;
        effective_snapshot: Record<string, any>;
        effective_from: string;
      }>(
        `select b.code, v.version, b.currency, v.publication_scope, v.effective_snapshot, v.effective_from
         from pricing_books b
         join pricing_book_versions v on v.book_id = b.id
         where b.code = $1
           and b.status = 'published'
           and v.state = 'PUBLISHED'
           and v.effective_from <= now()
         order by v.version desc
         limit 1`,
        [refs.pricing_book_code],
      )
    ).rows[0];
    if (bookRow) {
      const snap = bookRow.effective_snapshot ?? {};
      const complexity = snap.complexity_rates ?? {};
      const l1Base = Number(complexity?.L1?.unit_cents ?? complexity?.L1?.base_cents ?? 0);
      const serviceRules = snap.service_rules ?? {};
      resolved.pricing_ref = {
        pricing_book_code: bookRow.code,
        version: bookRow.version,
        currency: bookRow.currency,
        publication_scope: bookRow.publication_scope,
        effective_from: bookRow.effective_from,
        inspection_starting_cents: l1Base > 0 ? l1Base : null,
        compare_2_items_cents: Number(serviceRules.compare_2_items_cents ?? 0),
        compare_3_items_cents: Number(serviceRules.compare_3_items_cents ?? 0),
        golden_archive_seal_cents: Number(serviceRules.golden_archive_seal_cents ?? 0),
        golden_match_item_cents: Number(serviceRules.golden_match_item_cents ?? 0),
        free_storage_days_default: Number(serviceRules.free_storage_days_default ?? 15),
        quote_validity_hours: Number(snap.quote_validity_hours ?? 72),
      };
    } else {
      resolved.pricing_ref = { pricing_book_code: refs.pricing_book_code, status: "unavailable" };
    }
  }

  if (refs.legal_doc_types && refs.legal_doc_types.length > 0) {
    const docs: Array<Record<string, unknown>> = [];
    for (const kind of refs.legal_doc_types) {
      try {
        const doc = await publicPolicy(db, kind, null);
        docs.push({
          id: doc.id,
          kind: doc.kind,
          version: doc.version,
          effective_at: doc.effective_at,
        });
      } catch {
        docs.push({ kind, status: "unavailable" });
      }
    }
    resolved.legal_refs = docs;
  }

  if (refs.include_contact_config) {
    resolved.contact_config = await getPublicContactConfig(db);
  }

  if (refs.include_category_catalog) {
    const stats = (
      await db.query<{ live_categories: string; live_product_types: string }>(
        `select
           (select count(*)::text from categories where status = 'published') as live_categories,
           (select count(*)::text from catalog_product_types where status = 'published' and public_sellable = true) as live_product_types`,
      )
    ).rows[0];
    resolved.catalog_summary = {
      live_categories: Number(stats?.live_categories ?? 0),
      live_product_types: Number(stats?.live_product_types ?? 0),
      locale,
    };
  }

  if (refs.sample_report_demo_notice) {
    resolved.demonstration_notice = {
      is_demonstration: true,
      label: locale === "zh-CN" ? "Demonstration / 隔离演示报告样例" : "Demonstration / Illustrative Sample Report",
    };
  }

  return resolved;
}

async function resolvePublicMediaMap(db: Pick<DB, "query">, keys: string[]) {
  if (keys.length === 0) return new Map<string, Record<string, any>>();
  const rows = (
    await db.query<Record<string, any>>(
      `select id, asset_key, public_url, mime_type, width_px, height_px, alt_zh, alt_en,
              usage_scope, license_status, demonstration_badge, version
       from public_media_assets
       where asset_key = any($1) and license_status <> 'revoked'`,
      [keys],
    )
  ).rows;
  return new Map(rows.map((r) => [String(r.asset_key), r]));
}

function buildSnapshotDiff(prevSnap: Record<string, any> | null, nextSnap: Record<string, any>) {
  if (!prevSnap) return { initial: true, changed_fields: Object.keys(nextSnap) };
  const changed: string[] = [];
  for (const key of [
    "indexable",
    "nav_group",
    "nav_order",
    "nav_label_zh",
    "nav_label_en",
    "seo_title_zh",
    "seo_title_en",
    "seo_description_zh",
    "seo_description_en",
    "og_image_asset_id",
    "structured_refs",
  ]) {
    if (JSON.stringify(prevSnap[key] ?? null) !== JSON.stringify(nextSnap[key] ?? null)) {
      changed.push(key);
    }
  }
  const prevBlocks = Array.isArray(prevSnap.blocks) ? (prevSnap.blocks as CmsStructuredBlock[]) : [];
  const nextBlocks = Array.isArray(nextSnap.blocks) ? (nextSnap.blocks as CmsStructuredBlock[]) : [];
  const prevById = new Map(prevBlocks.map((b) => [b.block_id, b]));
  const nextById = new Map(nextBlocks.map((b) => [b.block_id, b]));
  const addedBlocks = nextBlocks.filter((b) => !prevById.has(b.block_id)).map((b) => b.block_id);
  const removedBlocks = prevBlocks.filter((b) => !nextById.has(b.block_id)).map((b) => b.block_id);
  const modifiedBlocks = nextBlocks
    .filter((b) => prevById.has(b.block_id) && JSON.stringify(prevById.get(b.block_id)) !== JSON.stringify(b))
    .map((b) => b.block_id);
  if (addedBlocks.length || removedBlocks.length || modifiedBlocks.length) {
    changed.push("blocks");
  }
  return {
    changed_fields: changed,
    blocks_added: addedBlocks,
    blocks_removed: removedBlocks,
    blocks_modified: modifiedBlocks,
  };
}

export async function getAdminWebsiteOverview(db: DB, actor: Actor) {
  role(actor, ...CMS_EDITOR_ROLES);
  await ensureWebsiteCmsSeeded(db);

  const pageCounts = (
    await db.query<{ status: string; count: string }>(
      "select status, count(*)::text as count from cms_pages group by status",
    )
  ).rows;
  const mediaCounts = (
    await db.query<{ license_status: string; count: string }>(
      "select license_status, count(*)::text as count from public_media_assets group by license_status",
    )
  ).rows;
  const pendingReview = (
    await db.query<Record<string, any>>(
      `select id, slug, page_kind, seo_title_zh, seo_title_en, submitted_by, submitted_at
       from cms_pages
       where status = 'in_review'
       order by submitted_at desc`,
    )
  ).rows;
  const funnelTotal = Number(
    (await db.query<{ c: string }>("select count(*)::text as c from public_funnel_events")).rows[0]?.c ?? 0,
  );

  return {
    page_counts: Object.fromEntries(pageCounts.map((r) => [r.status, Number(r.count)])),
    media_counts: Object.fromEntries(mediaCounts.map((r) => [r.license_status, Number(r.count)])),
    pending_review_pages: pendingReview,
    funnel_event_total: funnelTotal,
  };
}

export async function seedWebsiteCms(db: DB, actor: Actor) {
  role(actor, ...CMS_PUBLISHER_ROLES);
  const res = await ensureWebsiteCmsSeeded(db);
  await audit(db, actor, "cms.seed_init", "cms_page", null, res);
  return res;
}

export async function listCmsPages(db: DB, actor: Actor, filters?: { status?: string; search?: string }) {
  role(actor, ...CMS_EDITOR_ROLES);
  await ensureWebsiteCmsSeeded(db);

  const where: string[] = [];
  const params: unknown[] = [];
  if (filters?.status) {
    params.push(filters.status);
    where.push(`p.status = $${params.length}`);
  }
  if (filters?.search?.trim()) {
    params.push(`%${filters.search.trim().toLowerCase()}%`);
    where.push(
      `(lower(p.slug) like $${params.length} or lower(p.seo_title_en) like $${params.length} or lower(p.seo_title_zh) like $${params.length})`,
    );
  }
  const sqlWhere = where.length ? `where ${where.join(" and ")}` : "";
  const pages = (
    await db.query<Record<string, any>>(
      `select p.id, p.slug, p.page_kind, p.status, p.indexable, p.nav_group, p.nav_order,
              p.nav_label_zh, p.nav_label_en, p.seo_title_zh, p.seo_title_en,
              p.draft_revision, p.active_version_id, v.version as active_version,
              p.submitted_by, p.submitted_at, p.updated_by, p.updated_at,
              jsonb_array_length(p.draft_blocks)::int as block_count
       from cms_pages p
       left join cms_page_versions v on v.id = p.active_version_id
       ${sqlWhere}
       order by p.nav_group asc, p.nav_order asc, p.slug asc`,
      params,
    )
  ).rows;
  return { pages };
}

export async function getCmsPageDetail(db: DB, actor: Actor, pageId: string) {
  role(actor, ...CMS_EDITOR_ROLES);
  await ensureWebsiteCmsSeeded(db);

  const page = await one<Record<string, any>>(
    db,
    `select p.*, v.version as active_version, v.published_at as active_published_at,
            v.snapshot as active_snapshot
     from cms_pages p
     left join cms_page_versions v on v.id = p.active_version_id
     where p.id = $1`,
    [pageId],
  );
  const versions = (
    await db.query<Record<string, any>>(
      `select id, version, state, is_system_seed, diff_summary, rollback_from_version,
              submitted_by, approved_by, effective_from, published_at, revoked_at, revoked_reason,
              (state='PUBLISHED' AND effective_from<=now()) as rollback_eligible
       from cms_page_versions
       where page_id = $1
       order by version desc`,
      [pageId],
    )
  ).rows;
  const translations = (
    await db.query<Record<string, any>>(
      `select field_key, locale, revision, source_text, translated_text, status, human_locked, updated_at
       from i18n_dynamic_translations
       where entity_type = 'cms_page' and entity_id = $1
       order by field_key asc, locale asc, revision desc`,
      [pageId],
    )
  ).rows;

  const mediaAssets = (
    await db.query<Record<string, any>>(
      "select id, asset_key, public_url, alt_zh, alt_en, usage_scope, license_status, demonstration_badge from public_media_assets order by asset_key asc",
    )
  ).rows;

  return { page, versions, translations, media_assets: mediaAssets };
}

export async function saveCmsPageDraft(db: DB, actor: Actor, pageId: string, rawBody: unknown) {
  role(actor, ...CMS_EDITOR_ROLES);
  const input = updateCmsPageDraftSchema.parse(rawBody);
  guard(!input.apply_approved_translations || input.expected_revision!==undefined,"VERSION_CONFLICT",
    "Reload the current draft before applying approved translations.",409);
  const existing = await one<Record<string, any>>(db, "select * from cms_pages where id = $1 for update", [pageId]);
  requireCmsReviewedState(existing,input);
  const appliedTranslations = input.apply_approved_translations
    ? await applyApprovedCmsTranslations(db,pageId,Number(existing.draft_revision),input) : 0;
  validatePageTextsAndBlocks({
    nav_label_zh: input.nav_label_zh,
    nav_label_en: input.nav_label_en,
    seo_title_zh: input.seo_title_zh,
    seo_title_en: input.seo_title_en,
    seo_description_zh: input.seo_description_zh,
    seo_description_en: input.seo_description_en,
    blocks: input.blocks,
  }, true);

  if (input.og_image_asset_id) {
    const media = (
      await db.query<{ id: string; license_status: string }>(
        "select id, license_status from public_media_assets where id = $1",
        [input.og_image_asset_id],
      )
    ).rows[0];
    guard(media, "MEDIA_NOT_FOUND", "Selected OG image asset was not found.", 422);
    guard(media.license_status !== "revoked", "MEDIA_REVOKED", "Revoked media assets cannot be assigned.", 409);
  }

  const nextStatus = existing.status === "archived" ? "draft" : existing.status === "in_review" ? "draft" : existing.status;
  const nextIndexable = nextStatus === "archived" ? false : input.indexable ?? Boolean(existing.indexable);
  const nextRefs = input.structured_refs ?? existing.structured_refs ?? {};

  const updated = await one<Record<string, any>>(
    db,
    `update cms_pages
     set status = $2,
         indexable = $3,
         nav_group = $4,
         nav_order = $5,
         nav_label_zh = $6,
         nav_label_en = $7,
         seo_title_zh = $8,
         seo_title_en = $9,
         seo_description_zh = $10,
         seo_description_en = $11,
         og_image_asset_id = $12,
         draft_blocks = $13::jsonb,
         structured_refs = $14::jsonb,
         draft_revision = draft_revision + 1,
         submitted_by = null,
         submitted_at = null,
         updated_by = $15,
         updated_at = greatest(clock_timestamp(), updated_at + interval '1 millisecond')
     where id = $1
     returning *`,
    [
      pageId,
      nextStatus,
      nextIndexable,
      input.nav_group,
      input.nav_order,
      input.nav_label_zh,
      input.nav_label_en,
      input.seo_title_zh,
      input.seo_title_en,
      input.seo_description_zh,
      input.seo_description_en,
      input.og_image_asset_id ?? null,
      JSON.stringify(input.blocks),
      JSON.stringify(nextRefs),
      actor.id,
    ],
  );

  await audit(db, actor, "cms.page.draft_saved", "cms_page", pageId, {
    slug: updated.slug,
    draft_revision: updated.draft_revision,
    approved_translations_applied: appliedTranslations,
  });
  return { page: updated, approved_translations_applied: appliedTranslations };
}

export async function requestCmsPageTranslation(db: DB, actor: Actor, pageId: string, rawBody: unknown) {
  role(actor, ...CMS_EDITOR_ROLES);
  const input = cmsTranslateRequestSchema.parse(rawBody);
  guard(input.source_locale !== input.target_locale, "INVALID_REQUEST", "Source and target locales must differ.", 422);
  const page = await one<Record<string, any>>(db, "select * from cms_pages where id = $1 for share", [pageId]);
  if (input.expected_revision !== undefined) {
    guard(Number(page.draft_revision)===input.expected_revision,"VERSION_CONFLICT",
      "Page draft has changed; reload the current draft before requesting translations.",409);
  }
  if (input.mode === "auto_missing") {
    guard(input.expected_revision!==undefined,"VERSION_CONFLICT","Supply the saved draft revision when checking missing translations.",409);
    const draft = updateCmsPageDraftSchema.parse({
      nav_group:page.nav_group,nav_order:page.nav_order,
      nav_label_zh:page.nav_label_zh,nav_label_en:page.nav_label_en,
      seo_title_zh:page.seo_title_zh,seo_title_en:page.seo_title_en,
      seo_description_zh:page.seo_description_zh,seo_description_en:page.seo_description_en,
      blocks:page.draft_blocks,
    });
    const missing = missingCmsTranslations(draft);
    const results: Array<Awaited<ReturnType<typeof requestFieldOrFormTranslation>>> = [];
    for(const source of ["zh-CN","en-US"] as const) {
      for(const batch of partitionTranslationFields(missing.filter(field=>field.source===source))) {
        results.push(await requestFieldOrFormTranslation(db,actor,{
          mode:"auto_blur", purpose_code:"CMS_TEMPLATE_TRANSLATION_DRAFT", entity_type:"cms_page",entity_id:pageId,
          source_locale:source,target_locale:source==="zh-CN"?"en-US":"zh-CN",
          fields:batch.map(field=>({field_key:field.key,source_text:field.value,source_revision:Number(page.draft_revision)})),
        }));
      }
    }
    return {eligible:missing.length,queued:results.some(result=>result.queued),
      manual_fallback:results.some(result=>result.manual_fallback)};
  }

  const fields =
    input.fields ??
    [
      {
        field_key: "seo_title",
        source_revision: Number(page.draft_revision),
        source_text: String(input.source_locale === "zh-CN" ? page.seo_title_zh : page.seo_title_en),
      },
      {
        field_key: "seo_description",
        source_revision: Number(page.draft_revision),
        source_text: String(input.source_locale === "zh-CN" ? page.seo_description_zh : page.seo_description_en),
      },
      {
        field_key: "nav_label",
        source_revision: Number(page.draft_revision),
        source_text: String(input.source_locale === "zh-CN" ? page.nav_label_zh : page.nav_label_en),
      },
    ];

  for (const f of fields) {
    assertSafePlainText(f.source_text, f.field_key);
  }

  const result = await requestFieldOrFormTranslation(db, actor, {
    mode: input.mode,
    purpose_code: "CMS_TEMPLATE_TRANSLATION_DRAFT",
    entity_type: "cms_page",
    entity_id: pageId,
    source_locale: input.source_locale,
    target_locale: input.target_locale,
    cost_center: "operating_expense",
    fields: fields.map((f) => ({
      field_key: f.field_key,
      source_revision: Number(page.draft_revision),
      source_text: f.source_text,
      placeholders: [],
    })),
  });

  await audit(db, actor, "cms.page.translation_requested", "cms_page", pageId, {
    source_locale: input.source_locale,
    target_locale: input.target_locale,
    field_count: fields.length,
  });
  return result;
}

export async function createCmsPreviewToken(db: DB, actor: Actor, pageId: string, rawBody: unknown) {
  role(actor, ...CMS_EDITOR_ROLES);
  const input = cmsPreviewTokenSchema.parse(rawBody ?? {});
  const page = await one<Record<string, any>>(db, "select id, slug, draft_revision from cms_pages where id = $1", [pageId]);
  const rawToken = randomBytes(24).toString("base64url");
  const tokenHash = hash(rawToken);
  const expiresAt = new Date(Date.now() + input.ttl_minutes * 60_000).toISOString();

  await db.query(
    `insert into cms_preview_tokens (
       id, page_id, token_hash, draft_revision, viewport, service_state_sim, created_by, expires_at
     ) values ($1, $2, $3, $4, $5, $6, $7, $8)`,
    [uuid(), pageId, tokenHash, page.draft_revision, input.viewport, input.service_state_sim, actor.id, expiresAt],
  );

  await audit(db, actor, "cms.page.preview_token_created", "cms_page", pageId, {
    slug: page.slug,
    viewport: input.viewport,
    service_state_sim: input.service_state_sim,
    expires_at: expiresAt,
  });

  return {
    token: rawToken,
    preview_url: `/admin/website?preview=${rawToken}`,
    viewport: input.viewport,
    service_state_sim: input.service_state_sim,
    expires_at: expiresAt,
    noindex: true,
  };
}

export async function getCmsPreviewByToken(db: DB, actor: Actor, rawToken: string, locale: EnabledLocale = "en-US") {
  role(actor, ...CMS_EDITOR_ROLES);
  const tokenHash = hash(rawToken.trim());
  const row = (
    await db.query<Record<string, any>>(
      `select t.*, p.slug, p.page_kind, p.status, p.indexable, p.nav_group, p.nav_order,
              p.nav_label_zh, p.nav_label_en, p.seo_title_zh, p.seo_title_en,
              p.seo_description_zh, p.seo_description_en, p.og_image_asset_id,
              p.draft_blocks, p.structured_refs, p.draft_revision as current_draft_revision
       from cms_preview_tokens t
       join cms_pages p on p.id = t.page_id
       where t.token_hash = $1`,
      [tokenHash],
    )
  ).rows[0];
  guard(row, "PREVIEW_NOT_FOUND", "Preview token is invalid.", 404);
  guard(!row.revoked_at, "PREVIEW_REVOKED", "Preview token has been revoked.", 410);
  guard(new Date(row.expires_at).getTime() > Date.now(), "PREVIEW_EXPIRED", "Preview token has expired.", 410);

  const blocks = (Array.isArray(row.draft_blocks) ? row.draft_blocks : []) as CmsStructuredBlock[];
  const mediaKeys = blocks.map((b) => b.media_asset_key).filter((k): k is string => Boolean(k));
  const mediaMap = await resolvePublicMediaMap(db, mediaKeys);
  const refs = (row.structured_refs ?? {}) as CmsStructuredRefs;
  const resolvedRefs = await hydrateStructuredRefs(db, refs, locale);

  return {
    preview_watermark: true,
    noindex: true,
    robots: "noindex, nofollow",
    viewport: row.viewport,
    service_state_sim: row.service_state_sim,
    expires_at: row.expires_at,
    page: {
      id: row.page_id,
      slug: row.slug,
      page_kind: row.page_kind,
      status: row.status,
      draft_revision: row.current_draft_revision,
      nav_label_zh: row.nav_label_zh,
      nav_label_en: row.nav_label_en,
      seo_title_zh: row.seo_title_zh,
      seo_title_en: row.seo_title_en,
      seo_description_zh: row.seo_description_zh,
      seo_description_en: row.seo_description_en,
      blocks: blocks.map((b) => ({
        ...b,
        resolved_media: b.media_asset_key ? (mediaMap.get(b.media_asset_key) ?? null) : null,
      })),
    },
    resolved_refs: resolvedRefs,
  };
}

function requireCmsReviewedState(
  page:Record<string,any>, input:{expected_revision?:number;expected_updated_at?:string}, required=false,
) {
  // All callers hold the page lock. Bind publication to both the content
  // and the current submission (resubmitting may leave draft_revision alone).
  const revision = input.expected_revision;
  const timestamp = input.expected_updated_at;
  guard((!required || revision !== undefined && timestamp !== undefined) &&
    (revision === undefined || revision === Number(page.draft_revision)) &&
    (timestamp === undefined || Date.parse(timestamp) === new Date(page.updated_at).getTime()),
    "VERSION_CONFLICT","Reload the CMS page and review the current draft and submission before proceeding.",409);
}

export async function submitCmsPageForReview(db: DB, actor: Actor, pageId: string, rawBody: unknown) {
  role(actor, ...CMS_EDITOR_ROLES);
  const input = cmsSubmitReviewSchema.parse(rawBody ?? {});
  const page = await one<Record<string, any>>(db, "select * from cms_pages where id = $1 for update", [pageId]);
  requireCmsReviewedState(page,input);
  const blocks = (Array.isArray(page.draft_blocks) ? page.draft_blocks : []) as CmsStructuredBlock[];

  validatePageTextsAndBlocks({
    nav_label_zh: String(page.nav_label_zh),
    nav_label_en: String(page.nav_label_en),
    seo_title_zh: String(page.seo_title_zh),
    seo_title_en: String(page.seo_title_en),
    seo_description_zh: String(page.seo_description_zh),
    seo_description_en: String(page.seo_description_en),
    blocks,
  });
  await assertReferencesValidForPublish(db, String(page.slug), page.og_image_asset_id ?? null, blocks);

  const updated = await one<Record<string, any>>(
    db,
    `update cms_pages
     set status = 'in_review',
         submitted_by = $2,
         submitted_at = now(),
         submit_note = $3,
         updated_at = greatest(clock_timestamp(), updated_at + interval '1 millisecond')
     where id = $1
     returning *`,
    [pageId, actor.id, input.note ?? null],
  );
  await audit(db, actor, "cms.page.submitted", "cms_page", pageId, {
    slug: updated.slug,
    draft_revision: updated.draft_revision,
  });
  return { page: updated };
}

export async function publishCmsPage(
  db: DB,
  actor: Actor,
  pageId: string,
  rawBody: unknown,
  sessionHash: string,
) {
  role(actor, ...CMS_PUBLISHER_ROLES);
  await requireStaffMfa(db, actor, sessionHash, 15);
  const input = cmsPublishSchema.parse(rawBody ?? {});

  const page = await one<Record<string, any>>(db, "select * from cms_pages where id = $1 for update", [pageId]);
  guard(
    page.status === "in_review",
    "CMS_PUBLISH_REQUIRES_REVIEW",
    "Page must be submitted for review before publishing.",
    409,
  );
  guard(
    page.submitted_by && actor.id !== page.submitted_by,
    "SOD_CONFLICT",
    "Non-author approval is required: submitter cannot publish their own CMS changes.",
    403,
  );
  guard(
    !page.updated_by || actor.id !== page.updated_by,
    "SOD_CONFLICT",
    "Non-author approval is required: the last draft editor cannot publish their own CMS edit.",
    403,
  );
  requireCmsReviewedState(page,input,true);

  const blocks = (Array.isArray(page.draft_blocks) ? page.draft_blocks : []) as CmsStructuredBlock[];
  validatePageTextsAndBlocks({
    nav_label_zh: String(page.nav_label_zh),
    nav_label_en: String(page.nav_label_en),
    seo_title_zh: String(page.seo_title_zh),
    seo_title_en: String(page.seo_title_en),
    seo_description_zh: String(page.seo_description_zh),
    seo_description_en: String(page.seo_description_en),
    blocks,
  });
  await assertReferencesValidForPublish(db, String(page.slug), page.og_image_asset_id ?? null, blocks);

  const prevVerRow = page.active_version_id
    ? (
        await db.query<{ version: number; snapshot: Record<string, any> }>(
          "select version, snapshot from cms_page_versions where id = $1",
          [page.active_version_id],
        )
      ).rows[0]
    : null;
  const maxVer = Number(
    (await db.query<{ m: string }>("select coalesce(max(version), 0)::text as m from cms_page_versions where page_id = $1", [pageId])).rows[0]
      ?.m ?? 0,
  );
  const nextVersion = maxVer + 1;

  const snapshot = {
    slug: page.slug,
    page_kind: page.page_kind,
    indexable: page.indexable,
    nav_group: page.nav_group,
    nav_order: page.nav_order,
    nav_label_zh: page.nav_label_zh,
    nav_label_en: page.nav_label_en,
    seo_title_zh: page.seo_title_zh,
    seo_title_en: page.seo_title_en,
    seo_description_zh: page.seo_description_zh,
    seo_description_en: page.seo_description_en,
    og_image_asset_id: page.og_image_asset_id ?? null,
    blocks,
    structured_refs: page.structured_refs ?? {},
  };
  const diffSummary = buildSnapshotDiff(prevVerRow?.snapshot ?? null, snapshot);
  const versionId = uuid();
  const effectiveDate = input.effective_from ? new Date(input.effective_from) : new Date();
  const effectiveFrom = effectiveDate.toISOString();
  const isScheduledFuture = effectiveDate.getTime() > Date.now() + 1000;

  const verRow = await one<Record<string, any>>(
    db,
    `insert into cms_page_versions (
       id, page_id, version, state, is_system_seed, snapshot, diff_summary,
       submitted_by, approved_by, effective_from
     ) values ($1, $2, $3, 'PUBLISHED', false, $4::jsonb, $5::jsonb, $6, $7, $8)
     returning *`,
    [
      versionId,
      pageId,
      nextVersion,
      JSON.stringify(snapshot),
      JSON.stringify(diffSummary),
      page.submitted_by,
      actor.id,
      effectiveFrom,
    ],
  );

  const nextActiveVersionId = isScheduledFuture && page.active_version_id ? page.active_version_id : versionId;
  const updatedPage = await one<Record<string, any>>(
    db,
    `update cms_pages
     set status = 'published',
         active_version_id = $2,
         updated_at = greatest(clock_timestamp(), updated_at + interval '1 millisecond')
     where id = $1
     returning *`,
    [pageId, nextActiveVersionId],
  );

  await audit(db, actor, "cms.page.published", "cms_page", pageId, {
    slug: updatedPage.slug,
    version: nextVersion,
    version_id: versionId,
    reviewed_draft_revision: page.draft_revision,
    reviewed_submitted_at: page.submitted_at,
    scheduled_future: isScheduledFuture,
    effective_from: effectiveFrom,
    diff_summary: diffSummary,
    note: input.note ?? null,
  });

  return { page: updatedPage, published_version: verRow, scheduled_future: isScheduledFuture };
}

export async function diffCmsPageVersions(
  db: DB,
  actor: Actor,
  pageId: string,
  fromVersion: number,
  toVersion: number,
) {
  role(actor, ...CMS_EDITOR_ROLES);
  const rows = (
    await db.query<{ version: number; snapshot: Record<string, any>; published_at: string }>(
      "select version, snapshot, published_at from cms_page_versions where page_id = $1 and version = any($2)",
      [pageId, [fromVersion, toVersion]],
    )
  ).rows;
  const fromRow = rows.find((r) => r.version === fromVersion);
  const toRow = rows.find((r) => r.version === toVersion);
  guard(fromRow && toRow, "NOT_FOUND", "Both comparison CMS versions must exist on this page.", 404);
  return {
    page_id: pageId,
    from_version: fromVersion,
    to_version: toVersion,
    diff: buildSnapshotDiff(fromRow.snapshot, toRow.snapshot),
    from_snapshot: fromRow.snapshot,
    to_snapshot: toRow.snapshot,
  };
}

export async function rollbackCmsPageVersion(
  db: DB,
  actor: Actor,
  pageId: string,
  rawBody: unknown,
  sessionHash: string,
) {
  role(actor, ...CMS_PUBLISHER_ROLES);
  await requireStaffMfa(db, actor, sessionHash, 15);
  const input = cmsRollbackSchema.parse(rawBody);

  const page = await one<Record<string, any>>(db, "select * from cms_pages where id = $1 for update", [pageId]);
  requireCmsReviewedState(page,input);
  const targetVer = await one<{ id: string; version: number; rollback_eligible: boolean; snapshot: Record<string, any> }>(
    db,
    `select id,version,snapshot,(state='PUBLISHED' and effective_from<=now()) as rollback_eligible
     from cms_page_versions where page_id=$1 and version=$2`,
    [pageId, input.target_version],
  );
  guard(targetVer.rollback_eligible, "INVALID_VERSION_STATE", "Rollback requires a published version that has already taken effect.", 409);

  const snap = targetVer.snapshot ?? {};
  const blocks = (Array.isArray(snap.blocks) ? snap.blocks : []) as CmsStructuredBlock[];
  await assertReferencesValidForPublish(db, String(page.slug), (snap.og_image_asset_id as string | null) ?? null, blocks);

  const maxVer = Number(
    (await db.query<{ m: string }>("select coalesce(max(version), 0)::text as m from cms_page_versions where page_id = $1", [pageId])).rows[0]
      ?.m ?? 0,
  );
  const nextVersion = maxVer + 1;
  const currentActive = page.active_version_id
    ? (
        await db.query<{ snapshot: Record<string, any> }>(
          "select snapshot from cms_page_versions where id = $1",
          [page.active_version_id],
        )
      ).rows[0]
    : null;

  const diffSummary = {
    ...buildSnapshotDiff(currentActive?.snapshot ?? null, snap),
    rollback_from_version: targetVer.version,
    reason: input.reason,
  };

  const versionId = uuid();
  const verRow = await one<Record<string, any>>(
    db,
    `insert into cms_page_versions (
       id, page_id, version, state, is_system_seed, snapshot, diff_summary,
       rollback_from_version, approved_by
     ) values ($1, $2, $3, 'PUBLISHED', false, $4::jsonb, $5::jsonb, $6, $7)
     returning *`,
    [
      versionId,
      pageId,
      nextVersion,
      JSON.stringify(snap),
      JSON.stringify(diffSummary),
      targetVer.version,
      actor.id,
    ],
  );

  const updatedPage = await one<Record<string, any>>(
    db,
    `update cms_pages
     set status = 'published',
         indexable = $2,
         nav_group = $3,
         nav_order = $4,
         nav_label_zh = $5,
         nav_label_en = $6,
         seo_title_zh = $7,
         seo_title_en = $8,
         seo_description_zh = $9,
         seo_description_en = $10,
         og_image_asset_id = $11,
         draft_blocks = $12::jsonb,
         structured_refs = $13::jsonb,
         draft_revision = draft_revision + 1,
         active_version_id = $14,
         submitted_by = null,
         submitted_at = null,
         updated_by = $15,
         updated_at = greatest(clock_timestamp(), updated_at + interval '1 millisecond')
     where id = $1
     returning *`,
    [
      pageId,
      Boolean(snap.indexable ?? true),
      String(snap.nav_group ?? page.nav_group),
      Number(snap.nav_order ?? page.nav_order),
      String(snap.nav_label_zh ?? page.nav_label_zh),
      String(snap.nav_label_en ?? page.nav_label_en),
      String(snap.seo_title_zh ?? page.seo_title_zh),
      String(snap.seo_title_en ?? page.seo_title_en),
      String(snap.seo_description_zh ?? page.seo_description_zh),
      String(snap.seo_description_en ?? page.seo_description_en),
      (snap.og_image_asset_id as string | null) ?? null,
      JSON.stringify(blocks),
      JSON.stringify(snap.structured_refs ?? {}),
      versionId,
      actor.id,
    ],
  );

  await audit(db, actor, "cms.page.rolled_back", "cms_page", pageId, {
    slug: updatedPage.slug,
    target_version: targetVer.version,
    new_version: nextVersion,
    reason: input.reason,
  });

  return { page: updatedPage, published_version: verRow };
}

export async function archiveCmsPage(
  db: DB,
  actor: Actor,
  pageId: string,
  rawBody: unknown,
  sessionHash: string,
) {
  role(actor, ...CMS_PUBLISHER_ROLES);
  await requireStaffMfa(db, actor, sessionHash, 15);
  const input = cmsArchiveSchema.parse(rawBody);

  const page = await one<Record<string, any>>(db, "select * from cms_pages where id = $1 for update", [pageId]);
  requireCmsReviewedState(page,input);
  guard(
    !PROTECTED_CORE_SLUGS.has(String(page.slug)),
    "CORE_PAGE_PROTECTED",
    `Core route '${page.slug}' cannot be archived.`,
    409,
  );

  const otherPages = (
    await db.query<{ slug: string; status: string; draft_blocks: unknown; live_blocks: unknown }>(
      `select p.slug, p.status, p.draft_blocks, lv.snapshot->'blocks' as live_blocks
       from cms_pages p
       left join lateral (
         select v.snapshot
         from cms_page_versions v
         where v.page_id = p.id and v.state = 'PUBLISHED' and v.effective_from <= now()
         order by v.version desc
         limit 1
       ) lv on true
       where p.id <> $1 and p.status <> 'archived'`,
      [pageId],
    )
  ).rows;
  const targetSlug = String(page.slug);
  const zhTargetSlug = targetSlug === "/" ? "/zh" : `/zh${targetSlug}`;
  const impactedPages: string[] = [];

  for (const op of otherPages) {
    const candidateBlocks = [
      ...(Array.isArray(op.draft_blocks) ? (op.draft_blocks as CmsStructuredBlock[]) : []),
      ...(Array.isArray(op.live_blocks) ? (op.live_blocks as CmsStructuredBlock[]) : []),
    ];
    const linksToTarget = candidateBlocks.some((b) => {
      if (b.enabled === false) return false;
      for (const href of [b.cta_href, b.secondary_cta_href]) {
        if (!href) continue;
        const clean = href.split("?")[0]!.split("#")[0]!;
        if (clean === targetSlug || clean === zhTargetSlug) return true;
      }
      return false;
    });
    if (linksToTarget) impactedPages.push(op.slug);
  }

  guard(
    impactedPages.length === 0,
    "CMS_INBOUND_LINKS_EXIST",
    `Cannot archive '${targetSlug}' while active CTA links exist on: ${impactedPages.join(", ")}.`,
    409,
  );

  const updated = await one<Record<string, any>>(
    db,
    `update cms_pages
     set status = 'archived',
         indexable = false,
         active_version_id = null,
         archived_at = now(),
         archived_by = $2,
         archive_reason = $3,
         updated_at = greatest(clock_timestamp(), updated_at + interval '1 millisecond')
     where id = $1
     returning *`,
    [pageId, actor.id, input.reason],
  );

  await audit(db, actor, "cms.page.archived", "cms_page", pageId, {
    slug: targetSlug,
    reason: input.reason,
  });

  return { page: updated };
}

export async function listPublicMediaAssets(db: DB, actor: Actor) {
  role(actor, ...CMS_MEDIA_ROLES);
  await ensureWebsiteCmsSeeded(db);
  const assets = (
    await db.query<Record<string, any>>("select * from public_media_assets order by created_at desc, asset_key asc")
  ).rows;
  return { assets };
}

export async function createPublicMediaAsset(db: DB, actor: Actor, rawBody: unknown) {
  role(actor, ...CMS_MEDIA_ROLES);
  const input = publicMediaCreateSchema.parse(rawBody);
  const safeUrl = validatePublicMediaUrl(input.public_url);
  assertSafePlainText(input.alt_zh, "alt_zh");
  assertSafePlainText(input.alt_en, "alt_en");
  assertSafePlainText(input.source_origin, "source_origin");

  const dup = (
    await db.query<{ id: string }>("select id from public_media_assets where asset_key = $1", [input.asset_key])
  ).rows[0];
  guard(!dup, "DUPLICATE_ASSET_KEY", `Public media key '${input.asset_key}' already exists.`, 409);

  const isRedacted = input.license_status === "authorized_redacted";
  const created = await one<Record<string, any>>(
    db,
    `insert into public_media_assets (
       id, asset_key, public_url, mime_type, width_px, height_px,
       alt_zh, alt_en, usage_scope, license_status, demonstration_badge, source_origin,
       redaction_reviewed_by, redaction_reviewed_at, created_by, updated_by
     ) values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $15)
     returning *`,
    [
      uuid(),
      input.asset_key,
      safeUrl,
      input.mime_type,
      input.width_px ?? null,
      input.height_px ?? null,
      input.alt_zh,
      input.alt_en,
      input.usage_scope,
      input.license_status,
      input.license_status === "synthetic_demo" ? true : input.demonstration_badge,
      input.source_origin,
      isRedacted ? actor.id : null,
      isRedacted ? new Date().toISOString() : null,
      actor.id,
    ],
  );

  await audit(db, actor, "cms.media.created", "public_media_asset", String(created.id), {
    asset_key: input.asset_key,
    license_status: input.license_status,
    usage_scope: input.usage_scope,
  });
  return { asset: created };
}

export async function updatePublicMediaAsset(db: DB, actor: Actor, assetId: string, rawBody: unknown) {
  role(actor, ...CMS_MEDIA_ROLES);
  const input = publicMediaUpdateSchema.parse(rawBody);
  assertSafePlainText(input.alt_zh, "alt_zh");
  assertSafePlainText(input.alt_en, "alt_en");
  assertSafePlainText(input.source_origin, "source_origin");

  const existing = await one<Record<string, any>>(db, "select * from public_media_assets where id = $1 for update", [assetId]);
  guard(existing.license_status !== "revoked", "MEDIA_REVOKED", "Revoked media assets cannot be reactivated; upload a replacement asset.", 409);

  const isRedacted = input.license_status === "authorized_redacted";
  const updated = await one<Record<string, any>>(
    db,
    `update public_media_assets
     set alt_zh = $2,
         alt_en = $3,
         usage_scope = $4,
         license_status = $5,
         demonstration_badge = $6,
         source_origin = $7,
         redaction_reviewed_by = case when $5 = 'authorized_redacted' then coalesce(redaction_reviewed_by, $8) else redaction_reviewed_by end,
         redaction_reviewed_at = case when $5 = 'authorized_redacted' then coalesce(redaction_reviewed_at, now()) else redaction_reviewed_at end,
         version = version + 1,
         updated_by = $8,
         updated_at = now()
     where id = $1
     returning *`,
    [
      assetId,
      input.alt_zh,
      input.alt_en,
      input.usage_scope,
      input.license_status,
      input.license_status === "synthetic_demo" ? true : input.demonstration_badge,
      input.source_origin,
      actor.id,
    ],
  );
  if (isRedacted) {
    await audit(db, actor, "cms.media.redaction_confirmed", "public_media_asset", assetId, {
      asset_key: updated.asset_key,
    });
  }
  return { asset: updated };
}

export async function revokePublicMediaAsset(
  db: DB,
  actor: Actor,
  assetId: string,
  rawBody: unknown,
  sessionHash: string,
) {
  role(actor, ...CMS_PUBLISHER_ROLES);
  await requireStaffMfa(db, actor, sessionHash, 15);
  const input = publicMediaRevokeSchema.parse(rawBody);
  assertSafePlainText(input.reason, "reason");

  const existing = await one<Record<string, any>>(db, "select * from public_media_assets where id = $1 for update", [assetId]);
  const downloadedNote =
    input.downloaded_copies_note?.trim() ||
    "Public media cache & CMS projections have been unlinked; previously downloaded copies outside platform control cannot be remotely deleted.";

  const updated = await one<Record<string, any>>(
    db,
    `update public_media_assets
     set license_status = 'revoked',
         revoked_at = now(),
         revoked_by = $2,
         revoked_reason = $3,
         downloaded_copies_note = $4,
         version = version + 1,
         updated_by = $2,
         updated_at = now()
     where id = $1
     returning *`,
    [assetId, actor.id, input.reason, downloadedNote],
  );

  // The live projection hides revoked assets immediately. Unlink draft OG
  // references separately and invalidate any review of the previous draft.
  await db.query(
    `update cms_pages
     set og_image_asset_id = null,
         draft_revision = draft_revision + 1,
         status = case when status = 'in_review' then 'draft' else status end,
         submitted_by = null,
         submitted_at = null,
         submit_note = null,
         updated_at = greatest(clock_timestamp(), updated_at + interval '1 millisecond')
     where og_image_asset_id = $1`,
    [assetId],
  );
  const pages = (await db.query<{ slug: string; draft_blocks: unknown }>("select slug, draft_blocks from cms_pages")).rows;
  const impactedPages: string[] = [];
  for (const p of pages) {
    const blocks = Array.isArray(p.draft_blocks) ? (p.draft_blocks as CmsStructuredBlock[]) : [];
    if (blocks.some((b) => b.media_asset_key === existing.asset_key)) {
      impactedPages.push(p.slug);
    }
  }

  await audit(db, actor, "cms.media.revoked", "public_media_asset", assetId, {
    asset_key: existing.asset_key,
    reason: input.reason,
    impacted_pages: impactedPages,
    downloaded_copies_note: downloadedNote,
  });

  return {
    asset: updated,
    impacted_pages: impactedPages,
    downloaded_copies_note: downloadedNote,
  };
}

export async function getPublicCmsNavigation(db: DB, locale: EnabledLocale = "en-US") {
  await ensureWebsiteCmsSeeded(db);
  const rows = (
    await db.query<{
      slug: string;
      page_kind: string;
      nav_group: string;
      nav_order: number;
      nav_label_zh: string;
      nav_label_en: string;
    }>(
      `select p.slug,
              p.page_kind,
              coalesce(v.snapshot->>'nav_group', 'none') as nav_group,
              coalesce((v.snapshot->>'nav_order')::int, 100) as nav_order,
              coalesce(v.snapshot->>'nav_label_zh', p.nav_label_zh) as nav_label_zh,
              coalesce(v.snapshot->>'nav_label_en', p.nav_label_en) as nav_label_en
       from cms_pages p
       join lateral (
         select v1.snapshot
         from cms_page_versions v1
         where v1.page_id = p.id
           and v1.state = 'PUBLISHED'
           and v1.effective_from <= now()
         order by v1.version desc
         limit 1
       ) v on true
       where p.status <> 'archived'
         and coalesce(v.snapshot->>'nav_group', 'none') <> 'none'
       order by nav_group asc, nav_order asc, p.slug asc`,
    )
  ).rows;

  const groups: Record<string, Array<{ slug: string; label: string; label_zh: string; label_en: string }>> = {
    header: [],
    footer_services: [],
    footer_company: [],
    footer_legal: [],
  };
  for (const r of rows) {
    const list = groups[r.nav_group];
    if (!list) continue;
    list.push({
      slug: r.slug,
      label: locale === "zh-CN" ? r.nav_label_zh : r.nav_label_en,
      label_zh: r.nav_label_zh,
      label_en: r.nav_label_en,
    });
  }
  return { locale, navigation: groups };
}

export async function getPublicCmsPage(db: DB, rawPath: string, locale: EnabledLocale = "en-US") {
  await ensureWebsiteCmsSeeded(db);
  const clean = (rawPath.trim().split("?")[0]!.split("#")[0]!) || "/";
  const baseSlug = clean === "/zh" || clean === "/zh/" ? "/" : clean.startsWith("/zh/") ? clean.slice(3) || "/" : clean;

  const retired = (
    await db.query<{ path: string; http_status: number; redirect_to: string | null }>(
      "select path, http_status, redirect_to from public_retired_routes where path = $1",
      [baseSlug],
    )
  ).rows[0];
  guard(
    !retired,
    "ROUTE_RETIRED",
    retired?.http_status === 301 && retired.redirect_to
      ? `Route '${baseSlug}' has moved permanently to '${retired.redirect_to}'.`
      : `Route '${baseSlug}' has been retired (410).`,
    410,
  );

  const row = (
    await db.query<{
      page_id: string;
      slug: string;
      page_kind: string;
      version: number;
      published_at: string;
      snapshot: Record<string, any>;
    }>(
      `select p.id as page_id, p.slug, p.page_kind,
              v.version, v.published_at, v.snapshot
       from cms_pages p
       join lateral (
         select v1.version, v1.published_at, v1.snapshot
         from cms_page_versions v1
         where v1.page_id = p.id
           and v1.state = 'PUBLISHED'
           and v1.effective_from <= now()
         order by v1.version desc
         limit 1
       ) v on true
       where p.slug = $1 and p.status <> 'archived'`,
      [baseSlug],
    )
  ).rows[0];
  guard(row, "NOT_FOUND", `No published CMS page exists for '${baseSlug}'.`, 404);

  const snap = row.snapshot ?? {};
  const liveIndexable = snap.indexable === undefined ? true : Boolean(snap.indexable);
  const blocks = (Array.isArray(snap.blocks) ? snap.blocks : []) as CmsStructuredBlock[];
  const enabledBlocks = blocks.filter((b) => b.enabled !== false).sort((a, b) => a.sort_order - b.sort_order);
  const mediaKeys = enabledBlocks.map((b) => b.media_asset_key).filter((k): k is string => Boolean(k));
  const mediaMap = await resolvePublicMediaMap(db, mediaKeys);

  let ogAsset: Record<string, any> | null = null;
  if (snap.og_image_asset_id) {
    ogAsset =
      (
        await db.query<Record<string, any>>(
          `select id, asset_key, public_url, alt_zh, alt_en, license_status, demonstration_badge
           from public_media_assets where id = $1 and license_status <> 'revoked'`,
          [snap.og_image_asset_id],
        )
      ).rows[0] ?? null;
  }

  const refs = (snap.structured_refs ?? {}) as CmsStructuredRefs;
  const resolvedRefs = await hydrateStructuredRefs(db, refs, locale);

  return {
    page: {
      id: row.page_id,
      slug: row.slug,
      page_kind: row.page_kind,
      version: row.version,
      published_at: row.published_at,
      indexable: liveIndexable,
      locale,
      nav_label: String(locale === "zh-CN" ? snap.nav_label_zh : snap.nav_label_en),
      seo: {
        title: String(locale === "zh-CN" ? snap.seo_title_zh : snap.seo_title_en),
        description: String(locale === "zh-CN" ? snap.seo_description_zh : snap.seo_description_en),
        og_image: ogAsset?.public_url ? String(ogAsset.public_url) : null,
      },
      blocks: enabledBlocks.map((b) => {
        const asset = b.media_asset_key ? (mediaMap.get(b.media_asset_key) ?? null) : null;
        return {
          block_id: b.block_id,
          block_type: b.block_type,
          eyebrow: locale === "zh-CN" ? (b.eyebrow_zh ?? null) : (b.eyebrow_en ?? null),
          heading: locale === "zh-CN" ? b.heading_zh : b.heading_en,
          body: locale === "zh-CN" ? b.body_zh : b.body_en,
          bullets: locale === "zh-CN" ? (b.bullets_zh ?? []) : (b.bullets_en ?? []),
          cta_label: locale === "zh-CN" ? (b.cta_label_zh ?? null) : (b.cta_label_en ?? null),
          cta_href: b.cta_href ?? null,
          secondary_cta_label: locale === "zh-CN" ? (b.secondary_cta_label_zh ?? null) : (b.secondary_cta_label_en ?? null),
          secondary_cta_href: b.secondary_cta_href ?? null,
          media: asset,
        };
      }),
    },
    resolved_refs: resolvedRefs,
  };
}

export async function listIndexableCmsSitemapRoutes(db: Pick<DB, "query">): Promise<
  Array<{ slug: string; page_kind: string; updated_at: string }>
> {
  await ensureWebsiteCmsSeeded(db);
  return (
    await db.query<{ slug: string; page_kind: string; updated_at: string }>(
      `select p.slug, p.page_kind, coalesce(v.published_at, p.updated_at)::text as updated_at
       from cms_pages p
       join lateral (
         select v1.published_at, v1.snapshot
         from cms_page_versions v1
         where v1.page_id = p.id
           and v1.state = 'PUBLISHED'
           and v1.effective_from <= now()
         order by v1.version desc
         limit 1
       ) v on true
       where p.status <> 'archived'
         and coalesce((v.snapshot->>'indexable')::boolean, true) = true
         and not exists (select 1 from public_retired_routes rr where rr.path = p.slug)
       order by coalesce((v.snapshot->>'nav_order')::int, 100) asc, p.slug asc`,
    )
  ).rows;
}

export function buildPublicStructuredData(params: {
  origin: string;
  canonicalBasePath: string;
  locale: EnabledLocale;
  pageTitle: string;
  pageDescription: string;
  pageKind?: string;
}) {
  const { origin, canonicalBasePath, locale, pageTitle, pageDescription } = params;
  const isZh = locale === "zh-CN";
  const prefix = isZh ? "/zh" : "";
  const localizedUrl = canonicalBasePath === "/" ? (isZh ? `${origin}/zh` : origin) : `${origin}${prefix}${canonicalBasePath}`;

  const graph: Array<Record<string, unknown>> = [
    {
      "@type": "Organization",
      "@id": `${origin}/#organization`,
      name: BRAND_NAME,
      url: origin,
      logo: `${origin}/brand/app-icon-512.png`,
      contactPoint: {
        "@type": "ContactPoint",
        contactType: "customer support",
        url: `${origin}${prefix}/contact`,
        availableLanguage: ["English", "Chinese"],
      },
    },
    {
      "@type": "Service",
      "@id": `${origin}/#service`,
      name: isZh ? "中国独立商品实物检验与供应商样品对比服务" : "Independent Product Inspection & Sample Comparison in China",
      provider: { "@id": `${origin}/#organization` },
      serviceType: [
        "Piece-by-Piece Product Inspection",
        "Supplier Sample Comparison",
        "Golden Sample Reference Matching",
      ],
      areaServed: "Worldwide",
      description: pageDescription,
      url: `${origin}${prefix}/catalog`,
    },
  ];

  if (canonicalBasePath !== "/") {
    graph.push({
      "@type": "BreadcrumbList",
      itemListElement: [
        {
          "@type": "ListItem",
          position: 1,
          name: isZh ? "首页" : "Home",
          item: isZh ? `${origin}/zh` : origin,
        },
        {
          "@type": "ListItem",
          position: 2,
          name: pageTitle,
          item: localizedUrl,
        },
      ],
    });
  }

  return {
    "@context": "https://schema.org",
    "@graph": graph,
  };
}

export async function recordPublicFunnelEvent(db: Pick<DB, "query">, rawBody: unknown) {
  const input = publicFunnelEventSchema.parse(rawBody);
  const id = uuid();
  await db.query(
    `insert into public_funnel_events (
       id, event_type, route_path, locale, source_channel, outcome_code, service_code
     ) values ($1, $2, $3, $4, $5, $6, $7)`,
    [
      id,
      input.event_type,
      input.route_path,
      input.locale,
      input.source_channel,
      input.outcome_code ?? null,
      input.service_code ?? null,
    ],
  );
  return { recorded: true, id };
}

export async function getAdminWebsiteFunnelSummary(db: DB, actor: Actor, daysRaw = 30) {
  role(actor, ...CMS_EDITOR_ROLES);
  const days = Math.max(1, Math.min(365, Math.trunc(Number(daysRaw) || 30)));

  const totals = (
    await db.query<{ event_type: string; count: string }>(
      `select event_type, count(*)::text as count
       from public_funnel_events
       where occurred_at >= now() - ($1 || ' days')::interval
       group by event_type`,
      [String(days)],
    )
  ).rows;
  const byChannel = (
    await db.query<{ source_channel: string; count: string }>(
      `select source_channel, count(*)::text as count
       from public_funnel_events
       where occurred_at >= now() - ($1 || ' days')::interval
       group by source_channel
       order by count(*) desc`,
      [String(days)],
    )
  ).rows;
  const byLocale = (
    await db.query<{ locale: string; count: string }>(
      `select locale, count(*)::text as count
       from public_funnel_events
       where occurred_at >= now() - ($1 || ' days')::interval
       group by locale`,
      [String(days)],
    )
  ).rows;
  const failureOutcomes = (
    await db.query<{ outcome_code: string; count: string }>(
      `select outcome_code, count(*)::text as count
       from public_funnel_events
       where occurred_at >= now() - ($1 || ' days')::interval
         and outcome_code is not null
       group by outcome_code
       order by count(*) desc
       limit 10`,
      [String(days)],
    )
  ).rows;

  const counts: Record<string, number> = {
    page_view: 0,
    estimate_started: 0,
    estimate_succeeded: 0,
    estimate_manual_quote: 0,
    inquiry_submitted: 0,
    cta_checkout_click: 0,
  };
  for (const r of totals) counts[r.event_type] = Number(r.count);
  const totalEvents = Object.values(counts).reduce((acc, n) => acc + n, 0);

  return {
    window_days: days,
    privacy_mode: "server_side_anonymized_no_pii",
    third_party_scripts_loaded: false,
    has_data: totalEvents > 0,
    total_events: totalEvents,
    counts,
    conversion_rates: {
      estimate_completion_rate:
        counts.estimate_started > 0 ? Number((counts.estimate_succeeded / counts.estimate_started).toFixed(4)) : null,
      cta_after_estimate_rate:
        counts.estimate_succeeded > 0 ? Number((counts.cta_checkout_click / counts.estimate_succeeded).toFixed(4)) : null,
      inquiry_per_view_rate:
        counts.page_view > 0 ? Number((counts.inquiry_submitted / counts.page_view).toFixed(4)) : null,
    },
    by_channel: byChannel.map((r) => ({ source_channel: r.source_channel, count: Number(r.count) })),
    by_locale: byLocale.map((r) => ({ locale: r.locale, count: Number(r.count) })),
    top_outcomes: failureOutcomes.map((r) => ({ outcome_code: r.outcome_code, count: Number(r.count) })),
  };
}

export async function getAdminWebsiteSeoAudit(db: DB, actor: Actor) {
  role(actor, ...CMS_EDITOR_ROLES);
  await ensureWebsiteCmsSeeded(db);

  const pages = (
    await db.query<Record<string, any>>(
      `select p.id, p.slug, p.status, p.indexable, p.seo_title_zh, p.seo_title_en,
              p.seo_description_zh, p.seo_description_en, p.og_image_asset_id,
              m.license_status as og_media_status, p.draft_blocks,
              lv.version as live_version, lv.snapshot as live_snapshot
       from cms_pages p
       left join public_media_assets m on m.id = p.og_image_asset_id
       left join lateral (
         select v1.version, v1.snapshot
         from cms_page_versions v1
         where v1.page_id = p.id
           and v1.state = 'PUBLISHED'
           and v1.effective_from <= now()
         order by v1.version desc
         limit 1
       ) lv on true
       order by p.nav_order asc, p.slug asc`,
    )
  ).rows;
  const retiredSet = new Set(
    (await db.query<{ path: string }>("select path from public_retired_routes")).rows.map((r) => r.path),
  );
  const revokedKeys = new Set(
    (await db.query<{ asset_key: string }>("select asset_key from public_media_assets where license_status = 'revoked'")).rows.map(
      (r) => r.asset_key,
    ),
  );

  const items = pages.map((p) => {
    const warnings: string[] = [];
    if (String(p.seo_title_en).length > 75) warnings.push("en_title_over_75_chars");
    if (String(p.seo_description_en).length > 165) warnings.push("en_desc_over_165_chars");
    if (retiredSet.has(String(p.slug))) warnings.push("slug_conflicts_with_retired_route");
    if (p.og_media_status === "revoked") warnings.push("og_image_revoked");
    const blocks = Array.isArray(p.draft_blocks) ? (p.draft_blocks as CmsStructuredBlock[]) : [];
    for (const b of blocks) {
      if (b.media_asset_key && revokedKeys.has(b.media_asset_key)) {
        warnings.push(`revoked_media:${b.media_asset_key}`);
      }
    }
    const hasLiveVersion = p.live_version !== null && p.live_version !== undefined;
    const liveIndexable = p.live_snapshot?.indexable === undefined ? true : Boolean(p.live_snapshot.indexable);
    return {
      id: p.id,
      slug: p.slug,
      status: p.status,
      indexable: Boolean(p.indexable),
      live_version: p.live_version ?? null,
      sitemap_included: p.status !== "archived" && hasLiveVersion && liveIndexable && !retiredSet.has(String(p.slug)),
      warnings,
      mode: isDemo() ? "demo" : "standard",
    };
  });

  return {
    total_pages: items.length,
    sitemap_included_count: items.filter((i) => i.sitemap_included).length,
    pages_with_warnings: items.filter((i) => i.warnings.length > 0).length,
    items,
  };
}
