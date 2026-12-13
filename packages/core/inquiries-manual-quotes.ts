import { specialInspectionCheckSchema } from "./special-inspection";
import { createHmac, randomBytes, randomInt, timingSafeEqual } from "node:crypto";
import { z } from "zod";
import type { DB } from "../db";
import { appOrigin, decryptSecret, encryptSecret, requireStaffMfa } from "./auth";
import {
  audit,
  code,
  guard,
  hash,
  isDemo,
  lock,
  one,
  organization,
  Problem,
  revision as assertRevision,
  role,
  uuid,
  type Actor,
} from "./common";
import { emitCommunicationEvent } from "./communications";
import { pepper } from "./crypto";
import { maskEmail } from "./email";
import { submitEmail } from "./email-transport";
import { emailSettings } from "./integrations";
import { resolveCurrentEffectiveVersion } from "./pricing-engine";
import { lockManualQuoteParent, requireClearedManualQuotePredecessor } from "./manual-quote-conversion-state";

const INQUIRY_VERIFY_TTL_MINUTES = 15;
const INQUIRY_RATE_LIMIT_PER_HOUR = 5;
const INQUIRY_DEDUPE_WINDOW_MINUTES = 10;

export const INQUIRY_STAFF_READ_ROLES = ["super_admin", "support", "reviewer"] as const;
export const INQUIRY_STAFF_APPROVE_ROLES = ["super_admin", "reviewer"] as const;

export const INQUIRY_TYPES = [
  "general",
  "pre_sales_custom",
  "over_online_limit",
  "complex_scope",
  "special_testing",
  "freight_or_bulk",
  "after_sales",
  "account_recovery",
] as const;

export const INQUIRY_STATUSES = [
  "new",
  "awaiting_verification",
  "assigned",
  "clarification_needed",
  "quote_drafting",
  "quote_sent",
  "accepted",
  "declined",
  "expired",
  "converted",
  "closed",
] as const;

export const MANUAL_QUOTE_STATUSES = [
  "draft",
  "in_review",
  "sent",
  "declined",
  "expired",
  "superseded",
  "withdrawn",
  "claimed",
] as const;

const UNSAFE_MARKUP_RE = /<\s*(script|iframe|object|embed|style)\b|javascript\s*:|\bon[a-z]+\s*=/i;

function assertSafePlainText(value: string, fieldName: string) {
  guard(
    !UNSAFE_MARKUP_RE.test(value),
    "UNSAFE_TEXT_CONTENT",
    `Field '${fieldName}' contains disallowed script or markup content.`,
    422,
  );
}

const safeText = (min: number, max: number, fieldName: string) =>
  z
    .string()
    .trim()
    .min(min)
    .max(max)
    .superRefine((val, ctx) => {
      if (UNSAFE_MARKUP_RE.test(val)) {
        ctx.addIssue({
          code: "custom",
          message: `${fieldName} contains disallowed script or unsafe markup.`,
        });
      }
    });

export const guestVerifyStartSchema = z
  .object({
    email: z.string().trim().toLowerCase().pipe(z.email().max(254)),
    locale: z.enum(["en-US", "zh-CN"]).default("en-US"),
  })
  .strict();

export const guestVerifyConfirmSchema = z
  .object({
    challenge_id: z.string().uuid(),
    code: z.string().trim().regex(/^\d{6}$/, "Verification code must be 6 digits."),
  })
  .strict();

const inquiryServiceGroupSchema = z
  .object({
    group_id: z.string().trim().min(1).max(64),
    service_type: z.enum(["inspection", "compare", "reference_match"]).default("inspection"),
    product_type_code: z.string().trim().min(1).max(80),
    base_qty: z.number().int().min(1).max(100_000),
    modules: z.array(z.string().trim().min(1).max(40)).max(20).default([]),
    note: safeText(0, 300, "group_note").optional(),
  })
  .strict();

export const structuredInquirySubmitSchema = z
  .object({
    email: z.string().trim().toLowerCase().pipe(z.email().max(254)),
    category_id: z.string().uuid().optional(),
    inquiry_type: z.enum(INQUIRY_TYPES).default("pre_sales_custom"),
    subject: safeText(2, 150, "subject"),
    description: safeText(4, 2000, "description"),
    sample_count: z.number().int().min(1).max(1_000_000).default(1),
    contact_company: safeText(1, 120, "contact_company").optional(),
    preferred_timezone: z.string().trim().max(64).optional(),
    preferred_contact_window: safeText(1, 120, "preferred_contact_window").optional(),
    source_route: z
      .string()
      .trim()
      .min(1)
      .max(200)
      .refine(
        (v) => v.startsWith("/") && !v.startsWith("//") && !v.includes("\\"),
        "source_route must be a safe relative path.",
      )
      .default("/contact"),
    locale: z.enum(["en-US", "zh-CN"]).default("en-US"),
    anonymous_draft_token: z
      .string()
      .trim()
      .regex(/^[A-Za-z0-9_-]{32,128}$/)
      .optional(),
    service_groups: z.array(inquiryServiceGroupSchema).max(20).optional(),
    verification_challenge_id: z.string().uuid().optional(),
  })
  .strict();

export const adminInquiryUpdateSchema = z
  .object({
    expected_revision: z.number().int().positive(),
    status: z.enum(INQUIRY_STATUSES).optional(),
    priority: z.enum(["low", "normal", "high", "urgent"]).optional(),
    assignee_id: z.string().uuid().nullable().optional(),
    due_at: z.iso.datetime({ offset: true }).nullable().optional(),
    internal_notes: safeText(0, 4000, "internal_notes").nullable().optional(),
    closed_reason: safeText(2, 500, "closed_reason").optional(),
    merge_into_inquiry_id: z.string().uuid().optional(),
  })
  .strict();

export const manualQuoteLineItemSchema = z
  .object({
    code: z.string().trim().min(1).max(64),
    group_id: z.string().trim().max(64).optional(),
    service_type: z.enum(["inspection", "compare", "reference_match", "custom_manual"]).default("inspection"),
    product_type_code: z.string().trim().max(80).optional(),
    label_en: safeText(1, 200, "label_en"),
    label_zh: safeText(1, 200, "label_zh"),
    quantity: z.number().int().min(1).max(1_000_000),
    unit_cents: z.number().int().min(0).max(100_000_000),
    amount_cents: z.number().int().min(0).max(1_000_000_000),
    fulfillment_checks: z.array(specialInspectionCheckSchema).min(1).max(20).optional(),
    is_manual_override: z.boolean().default(false),
    override_reason: safeText(4, 300, "override_reason").optional(),
  })
  .strict()
  .superRefine((val, ctx) => {
    if (val.fulfillment_checks && !["inspection","custom_manual"].includes(val.service_type)) {
      ctx.addIssue({code:"custom",path:["fulfillment_checks"],message:"Per-item special checks require a standard or custom inspection."});
    }
    if (val.amount_cents !== val.quantity * val.unit_cents) {
      ctx.addIssue({
        code: "custom",
        path: ["amount_cents"],
        message: "amount_cents must equal quantity * unit_cents.",
      });
    }
    if (val.is_manual_override && (!val.override_reason || val.override_reason.trim().length < 4)) {
      ctx.addIssue({
        code: "custom",
        path: ["override_reason"],
        message: "override_reason (min 4 chars) is required when is_manual_override is true.",
      });
    }
  });

type QuoteProduct = {
  product_id: string; product_code: string; product_version: number;
  name_en: string; name_zh: string; category_id: string; service_type: "inspection" | "compare";
  offer_id: string; template_version_id: string; enabled: boolean; specificity: number;
};

// A manual amount is approved separately. It is not permission to substitute
// another product, attach an unrelated offer, or fabricate a reference sample.
// Issuance, read-only preview and initial conversion use the same resolution.
// Hold shared locks until the surrounding transaction commits, including on
// the approval and capability rows, not just the customer or quote.
export async function resolveManualQuoteProducts(
  db: DB, inquiryId: string, lines: Array<Record<string, unknown>>,
) {
  const inquiry = await one<{ service_groups_snapshot: unknown }>(db,
    "SELECT service_groups_snapshot FROM inquiry_requests WHERE id=$1", [inquiryId]);
  const groups = inquiry.service_groups_snapshot;
  if (!Array.isArray(groups) || !lines.length || (groups.length && groups.length !== lines.length)) return null;
  const seen = new Set<string>();
  const lineCodes = new Set<string>();
  const products: QuoteProduct[] = [];
  const bindings: unknown[] = [];
  for (const line of lines) {
    const code = line.product_type_code;
    const service = line.service_type === "custom_manual" ? "inspection" : line.service_type;
    if (typeof code !== "string" || !code || typeof line.code !== "string" || !line.code ||
        lineCodes.has(line.code) || (service !== "inspection" && service !== "compare")) return null;
    if (service === "compare" && line.quantity !== 2 && line.quantity !== 3) return null;
    lineCodes.add(line.code);
    const group = line.group_id;
    if (groups.length || group != null) {
      if (typeof group !== "string" || !group || seen.has(group)) return null;
      seen.add(group);
      if (groups.length) {
        const source = groups.find(item => item?.group_id === group);
        if (!source || source.product_type_code !== code || source.service_type !== service) return null;
      }
    }
    const { rows } = await db.query<QuoteProduct>(
      `SELECT pt.id AS product_id, pt.code AS product_code, pt.version AS product_version,
              pt.name_en, pt.name_zh, c.id AS category_id, st.code AS service_type,
              so.id AS offer_id, tv.id AS template_version_id, so.enabled,
              CASE WHEN tv.content->>'subcategory' = pt.code THEN 0 ELSE 1 END AS specificity
         FROM catalog_product_types pt
         JOIN categories c ON c.id=pt.category_id AND c.slug=pt.category_slug
         JOIN service_types st ON st.code=$2
         JOIN template_versions tv ON tv.category_id=c.id AND tv.service_type_id=st.id
         JOIN offer_templates ot ON ot.category_id=c.id AND ot.service_type_id=st.id AND ot.template_version_id=tv.id
         JOIN service_offers so ON so.id=ot.offer_id AND so.service_type_id=st.id
        WHERE pt.code=$1 AND pt.status='published' AND pt.public_sellable AND pt.capability_status='ready'
          AND c.status='ACTIVE' AND tv.state='PUBLISHED'
          AND tv.content->>'subcategory' IN (pt.code, pt.group_code)
          -- Migrations 008/009 bind a separate comparison offer to each
          -- quantity. This is an execution bridge, not a SKU price source.
          AND (st.code <> 'compare' OR so.sku_code =
               c.slug || '-sub-' || (tv.content->>'subcategory') || '-compare-' || $3::text)
        ORDER BY specificity, tv.version DESC, tv.id, so.id
        FOR SHARE OF pt, c, st, tv, ot, so`, [code, service, line.quantity]);
    const product = rows[0];
    if (!product?.enabled || rows[1]?.specificity === product.specificity) return null;
    const caps = (await db.query<{id:string; approved:boolean}>(
      `SELECT c.id, (c.approved_by IS NOT NULL AND c.revoked_at IS NULL) AS approved
         FROM template_capabilities tc JOIN capabilities c ON c.id=tc.capability_id
        WHERE tc.template_version_id=$1 ORDER BY c.id FOR SHARE OF tc,c`, [product.template_version_id])).rows;
    if (!caps.length || caps.some(cap => !cap.approved)) return null;
    products.push(product);
    bindings.push([line.code, group ?? null, line.service_type, code, product.product_id,
      product.product_version, product.category_id, product.offer_id, product.template_version_id, caps.map(c => c.id)]);
  }
  return { products, digest: hash(JSON.stringify(bindings)) };
}

export const manualQuoteDraftSchema = z
  .object({
    quote_id: z.string().uuid().optional(),
    expected_revision: z.number().int().positive().optional(),
    currency: z.enum(["USD", "CNY"]).default("USD"),
    locale: z.enum(["en-US", "zh-CN"]).default("en-US"),
    pricing_book_id: z.string().uuid().nullable().optional(),
    pricing_book_version: z.number().int().positive().nullable().optional(),
    line_items: z.array(manualQuoteLineItemSchema).min(1).max(50),
    discount_cents: z.number().int().min(0).max(1_000_000_000).default(0),
    manual_price_justification: safeText(4, 1000, "manual_price_justification").optional(),
    scope_summary_en: safeText(4, 2000, "scope_summary_en"),
    scope_summary_zh: safeText(2, 2000, "scope_summary_zh"),
    executable_capabilities: z.array(safeText(1, 120, "capability")).max(30).default([]),
    exclusions_en: safeText(0, 2000, "exclusions_en").default(""),
    exclusions_zh: safeText(0, 2000, "exclusions_zh").default(""),
    turnaround_business_days: z.number().int().min(1).max(120).nullable().optional(),
    terms_conditions_en: safeText(0, 3000, "terms_conditions_en").default(""),
    terms_conditions_zh: safeText(0, 3000, "terms_conditions_zh").default(""),
    internal_cost_note: safeText(0, 2000, "internal_cost_note").nullable().optional(),
    valid_until: z.iso.datetime({ offset: true }),
  })
  .strict();

export const manualQuoteActionSchema = z
  .object({
    expected_revision: z.number().int().positive(),
    note: safeText(0, 1000, "note").optional(),
  })
  .strict();

export const manualQuoteWithdrawSchema = z
  .object({
    expected_revision: z.number().int().positive(),
    reason: safeText(4, 1000, "reason"),
  })
  .strict();

export const guestQuoteTokenSchema = z
  .string()
  .trim()
  .regex(/^[A-Za-z0-9_-]{32,128}$/, "Invalid quote access token.");

export const guestQuoteDeclineSchema = z
  .object({
    reason: safeText(2, 1000, "reason"),
  })
  .strict();

function makeHighEntropyToken(): string {
  return randomBytes(32).toString("base64url");
}

function verifyCodeHmac(challengeId: string, otp: string): string {
  return createHmac("sha256", pepper()).update(`${challengeId}:inquiry_verify:${otp}`).digest("hex");
}

export async function supportQueueRecipients(db: DB, assigneeId: string | null) {
  if (assigneeId) return [{ userId: assigneeId, kind: "staff" as const }];
  const { rows } = await db.query<{ user_id: string }>(
    `select distinct sr.user_id
     from staff_roles sr
     join users u on u.id = sr.user_id
     where sr.role in ('support', 'super_admin') and u.status = 'active'`,
  );
  return rows.map((r) => ({ userId: r.user_id, kind: "staff" as const }));
}

// ---------- 1. Guest Visitor Identity Verification (§99.1) ----------

export async function startGuestInquiryVerification(
  db: DB,
  browserSessionKey: string,
  rawInput: unknown,
) {
  const input = guestVerifyStartSchema.parse(rawInput);
  guard(browserSessionKey.trim().length >= 8, "SESSION_BINDING_REQUIRED", "Browser session binding is required.", 422);

  const email = input.email;
  const emailHash = hash(email);
  const browserHash = hash(browserSessionKey);

  await lock(db, `inquiry-verify:${emailHash}`);
  await lock(db, `inquiry-verify-browser:${browserHash}`);

  const budget = await one<{ by_email: number; by_browser: number }>(
    db,
    `select
       count(*) filter (where email_hash = $1)::int as by_email,
       count(*) filter (where browser_binding_hash = $2)::int as by_browser
     from inquiry_verification_challenges
     where created_at >= now() - interval '1 hour'
       and (email_hash = $1 or browser_binding_hash = $2)`,
    [emailHash, browserHash],
  );
  guard(
    budget.by_email < INQUIRY_RATE_LIMIT_PER_HOUR && budget.by_browser < 20,
    "RATE_LIMITED",
    "Too many verification requests. Please wait before requesting another code.",
    429,
  );

  // Invalidate previous unconsumed challenges for same browser + email
  await db.query(
    `update inquiry_verification_challenges
     set consumed_at = now()
     where email_hash = $1 and browser_binding_hash = $2 and consumed_at is null`,
    [emailHash, browserHash],
  );

  const challengeId = uuid();
  const otp = randomInt(0, 1_000_000).toString().padStart(6, "0");
  const codeHmac = verifyCodeHmac(challengeId, otp);

  await db.query(
    `insert into inquiry_verification_challenges (
       id, email_hash, browser_binding_hash, code_hmac, attempts, max_attempts, expires_at
     ) values ($1, $2, $3, $4, 0, 5, now() + make_interval(mins => $5))`,
    [challengeId, emailHash, browserHash, codeHmac, INQUIRY_VERIFY_TTL_MINUTES],
  );

  const demo = isDemo();
  const mail = await emailSettings(db);
  if (!demo && mail.enabled) {
    const subject =
      input.locale === "zh-CN"
        ? "QC Warehouse 询价邮箱验证码"
        : "QC Warehouse Inquiry Email Verification Code";
    const text =
      input.locale === "zh-CN"
        ? `您的询价邮箱验证码为 ${otp}，${INQUIRY_VERIFY_TTL_MINUTES} 分钟内有效。如非本人操作请忽略。`
        : `Your QC Warehouse inquiry verification code is ${otp}. It expires in ${INQUIRY_VERIFY_TTL_MINUTES} minutes.`;
    await submitEmail(mail, {
      recipient: email,
      subject,
      text,
      idempotencyKey: `inquiry-verify-${challengeId}`,
    }).catch(() => undefined);
  }

  return {
    challenge_id: challengeId,
    masked_email: maskEmail(email),
    expires_in_seconds: INQUIRY_VERIFY_TTL_MINUTES * 60,
    resend_after: 60,
    ...(demo ? { demo_code: otp } : {}),
  };
}

export async function confirmGuestInquiryVerification(
  db: DB,
  browserSessionKey: string,
  rawInput: unknown,
) {
  const input = guestVerifyConfirmSchema.parse(rawInput);
  guard(browserSessionKey.trim().length >= 8, "OTP_INVALID", "That code is incorrect, expired, or has already been used.", 400);
  const browserHash = hash(browserSessionKey);

  const target = (
    await db.query<{
      id: string;
      email_hash: string;
      browser_binding_hash: string;
      code_hmac: string;
      attempts: number;
      max_attempts: number;
      valid: boolean;
      verified_at: Date | null;
      consumed_at: Date | null;
    }>(
      `select id, email_hash, browser_binding_hash, code_hmac, attempts, max_attempts,
              expires_at > now() as valid, verified_at, consumed_at
       from inquiry_verification_challenges
       where id = $1
       for update`,
      [input.challenge_id],
    )
  ).rows[0];

  guard(
    target &&
      target.browser_binding_hash === browserHash &&
      target.consumed_at === null &&
      target.valid &&
      target.attempts < target.max_attempts,
    "OTP_INVALID",
    "That code is incorrect, expired, or has already been used.",
    400,
  );

  if (target.verified_at) {
    return {
      challenge_id: target.id,
      verified: true,
      verified_at: target.verified_at.toISOString(),
    };
  }

  const candidate = Buffer.from(verifyCodeHmac(target.id, input.code), "hex");
  const expected = Buffer.from(target.code_hmac, "hex");
  if (candidate.length !== expected.length || !timingSafeEqual(candidate, expected)) {
    const nextAttempts = target.attempts + 1;
    const exhausted = nextAttempts >= target.max_attempts;
    await db.query(
      `update inquiry_verification_challenges
       set attempts = $2, consumed_at = case when $3 then now() else consumed_at end
       where id = $1`,
      [target.id, nextAttempts, exhausted],
    );
    throw new Problem("OTP_INVALID", "That code is incorrect, expired, or has already been used.", 400);
  }

  const updated = await one<{ verified_at: Date }>(
    db,
    `update inquiry_verification_challenges
     set verified_at = now()
     where id = $1
     returning verified_at`,
    [target.id],
  );

  return {
    challenge_id: target.id,
    verified: true,
    verified_at: updated.verified_at.toISOString(),
  };
}

// ---------- 2. Structured Public Inquiry Submission (§99.1) ----------

export async function submitStructuredInquiry(
  db: DB,
  actor: Actor | null,
  browserSessionKey: string,
  rawInput: unknown,
) {
  const input = structuredInquirySubmitSchema.parse(rawInput);
  guard(browserSessionKey.trim().length >= 8, "SESSION_BINDING_REQUIRED", "Browser session binding is required.", 422);

  const customer = actor?.kind === "customer" ? actor : null;
  const orgId = customer ? organization(customer) : null;

  const normalizedEmail = input.email;
  const emailHash = hash(normalizedEmail);
  const browserHash = hash(browserSessionKey);

  // Optional category check
  let categoryLabels: Record<string, string> | null = null;
  if (input.category_id) {
    const cat = (
      await db.query<{ labels: Record<string, string> }>(
        `select labels from categories where id = $1 and status in ('ACTIVE', 'PLANNED')`,
        [input.category_id],
      )
    ).rows[0];
    guard(cat, "INQUIRY_CATEGORY_UNAVAILABLE", "Select an available category.", 422);
    categoryLabels = cat.labels;
  }

  // Optional anonymous estimate draft linkage (never exposes other browser sessions' drafts)
  let anonymousDraftId: string | null = null;
  let serviceGroupsSnapshot: unknown[] = input.service_groups ?? [];
  let estimateSummarySnapshot: Record<string, unknown> | null = null;
  let effectiveSampleCount = input.sample_count;

  if (input.anonymous_draft_token) {
    const draft = (
      await db.query<{
        id: string;
        status: string;
        draft_payload: { service_groups?: unknown[] };
        last_estimate_snapshot: Record<string, unknown> | null;
      }>(
        `select id, status, draft_payload, last_estimate_snapshot
         from anonymous_estimate_drafts
         where token_hash = $1 and session_binding_hash = $2 and status in ('active', 'expired')`,
        [hash(input.anonymous_draft_token), browserHash],
      )
    ).rows[0];
    if (draft) {
      anonymousDraftId = draft.id;
      if (Array.isArray(draft.draft_payload?.service_groups) && draft.draft_payload.service_groups.length > 0) {
        serviceGroupsSnapshot = draft.draft_payload.service_groups;
      }
      if (draft.last_estimate_snapshot) {
        estimateSummarySnapshot = draft.last_estimate_snapshot;
        const totalQty = Number(draft.last_estimate_snapshot.total_base_qty ?? 0);
        if (Number.isInteger(totalQty) && totalQty > 0) {
          effectiveSampleCount = totalQty;
        }
      }
    }
  }

  // Duplicate-submission protection fingerprint (prevents duplicate tickets/inquiries)
  const dedupeFingerprint = hash(
    JSON.stringify({
      email_hash: emailHash,
      inquiry_type: input.inquiry_type,
      subject: input.subject.toLowerCase(),
      description: input.description.toLowerCase(),
      sample_count: effectiveSampleCount,
      service_groups: serviceGroupsSnapshot,
    }),
  );

  await lock(db, `inquiry-dedupe:${dedupeFingerprint}`);

  const existingDuplicate = (
    await db.query<{
      id: string;
      public_no: string;
      ticket_id: string;
      ticket_public_no: string;
      status: string;
      verification_status: string;
    }>(
      `select ir.id, ir.public_no, ir.ticket_id, t.public_no as ticket_public_no,
              ir.status, ir.verification_status
       from inquiry_requests ir
       join tickets t on t.id = ir.ticket_id
       where ir.dedupe_fingerprint = $1
         and ir.status <> 'closed'
         and ir.created_at >= now() - make_interval(mins => $2)
       order by ir.created_at desc
       limit 1`,
      [dedupeFingerprint, INQUIRY_DEDUPE_WINDOW_MINUTES],
    )
  ).rows[0];

  if (existingDuplicate) {
    return {
      inquiry_id: existingDuplicate.id,
      public_no: existingDuplicate.public_no,
      ticket_public_no: existingDuplicate.ticket_public_no,
      status: existingDuplicate.status,
      verification_status: existingDuplicate.verification_status,
      deduplicated: true,
      is_formal_quote: false,
      is_order_created: false,
      next_steps_en:
        "We already received this identical inquiry. Use your reference number above while our team reviews your scope.",
      next_steps_zh:
        "我们已收到这条相同的咨询请求，无需重复提交。请保留上方回执编号等待客服审核。",
    };
  }

  // Rate limit per email & browser
  await lock(db, `public-inquiry:email:${emailHash}`);
  await lock(db, `public-inquiry:browser:${browserHash}`);
  const rate = await one<{ by_email: number; by_browser: number }>(
    db,
    `select
       count(*) filter (where contact_email_hash = $1)::int as by_email,
       count(*) filter (where ticket_id in (
         select id from tickets where details->>'browser_key' = $2 and created_at >= now() - interval '1 hour'
       ))::int as by_browser
     from inquiry_requests
     where created_at >= now() - interval '1 hour'`,
    [emailHash, browserHash],
  );
  guard(
    rate.by_email < INQUIRY_RATE_LIMIT_PER_HOUR && rate.by_browser < INQUIRY_RATE_LIMIT_PER_HOUR * 2,
    "INQUIRY_RATE_LIMIT",
    "Too many inquiries submitted recently. Please wait before submitting another.",
    429,
  );

  // Determine verification status (never auto-bind guest email to existing customer accounts!)
  let verificationStatus: "unverified" | "verified_guest_email" | "authenticated_customer" = "unverified";
  let inquiryStatus: "new" | "awaiting_verification" = "awaiting_verification";
  let verifiedAt: string | null = null;
  let consumedChallengeId: string | null = null;

  if (customer) {
    verificationStatus = "authenticated_customer";
    inquiryStatus = "new";
    verifiedAt = new Date().toISOString();
  } else if (input.verification_challenge_id) {
    const ch = (
      await db.query<{
        id: string;
        email_hash: string;
        browser_binding_hash: string;
        verified_at: Date | null;
        consumed_at: Date | null;
        fresh: boolean;
      }>(
        `select id, email_hash, browser_binding_hash, verified_at, consumed_at,
                verified_at > now() - interval '30 minutes' as fresh
         from inquiry_verification_challenges
         where id = $1
         for update`,
        [input.verification_challenge_id],
      )
    ).rows[0];
    guard(
      ch &&
        ch.email_hash === emailHash &&
        ch.browser_binding_hash === browserHash &&
        ch.verified_at !== null &&
        ch.consumed_at === null &&
        ch.fresh,
      "VERIFICATION_INVALID",
      "Email verification has expired or does not match this inquiry. Request a new code.",
      422,
    );
    await db.query("update inquiry_verification_challenges set consumed_at = now() where id = $1", [ch.id]);
    verificationStatus = "verified_guest_email";
    inquiryStatus = "new";
    verifiedAt = ch.verified_at.toISOString();
    consumedChallengeId = ch.id;
  }

  const ticketId = uuid();
  const ticketPublicNo = code("C-");
  const inquiryId = uuid();
  const inquiryPublicNo = code("INQ-");

  await db.query(
    `insert into tickets (
       id, public_no, org_id, category, subject, details, next_action_at, original_locale, source_channel
     ) values (
       $1, $2, $3, 'non_standard_quote', $4, $5::jsonb, now() + interval '24 hours', $6, 'public_inquiry'
     )`,
    [
      ticketId,
      ticketPublicNo,
      orgId,
      input.subject,
      JSON.stringify({
        public_inquiry: true,
        structured_inquiry_id: inquiryId,
        inquiry_public_no: inquiryPublicNo,
        inquiry_type: input.inquiry_type,
        contact_email: normalizedEmail,
        category_id: input.category_id ?? null,
        category_labels: categoryLabels,
        sample_count: effectiveSampleCount,
        email_key: emailHash,
        browser_key: browserHash,
        verification_status: verificationStatus,
      }),
      input.locale,
    ],
  );

  await db.query(
    `insert into ticket_events (id, ticket_id, actor_type, actor_id, kind, body, media_ids, original_locale)
     values ($1, $2, 'customer', $3, 'message', $4, '{}', $5)`,
    [uuid(), ticketId, customer?.id ?? null, input.description, input.locale],
  );

  await db.query(
    `insert into inquiry_requests (
       id, public_no, ticket_id, org_id, submitter_user_id, anonymous_draft_id,
       inquiry_type, status, priority, source_route, locale,
       contact_email_encrypted, contact_email_masked, contact_email_hash,
       contact_company, preferred_timezone, preferred_contact_window,
       verification_status, verification_challenge_id, verified_at,
       subject, description, service_groups_snapshot, estimate_summary_snapshot,
       sample_count, dedupe_fingerprint
     ) values (
       $1, $2, $3, $4, $5, $6,
       $7, $8, 'normal', $9, $10,
       $11, $12, $13,
       $14, $15, $16,
       $17, $18, $19::timestamptz,
       $20, $21, $22::jsonb, $23::jsonb,
       $24, $25
     )`,
    [
      inquiryId,
      inquiryPublicNo,
      ticketId,
      orgId,
      customer?.id ?? null,
      anonymousDraftId,
      input.inquiry_type,
      inquiryStatus,
      input.source_route,
      input.locale,
      encryptSecret(normalizedEmail),
      maskEmail(normalizedEmail),
      emailHash,
      input.contact_company ?? null,
      input.preferred_timezone ?? null,
      input.preferred_contact_window ?? null,
      verificationStatus,
      consumedChallengeId,
      verifiedAt,
      input.subject,
      input.description,
      JSON.stringify(serviceGroupsSnapshot),
      estimateSummarySnapshot ? JSON.stringify(estimateSummarySnapshot) : null,
      effectiveSampleCount,
      dedupeFingerprint,
    ],
  );

  const staffRecipients = await supportQueueRecipients(db, null);
  if (staffRecipients.length > 0) {
    await emitCommunicationEvent(db, {
      sourceKind: "auto_event",
      eventType: "ticket.created",
      entityType: "tickets",
      entityId: ticketId,
      dedupeKey: `ticket.created:${ticketId}`,
      metadata: {
        ticket_id: ticketId,
        inquiry_id: inquiryId,
        public_no: inquiryPublicNo,
        inquiry_type: input.inquiry_type,
        verification_status: verificationStatus,
      },
      createdBy: customer?.id ?? null,
      channels: ["in_app"],
      recipients: staffRecipients,
    });
  }

  await audit(db, customer, "create_structured_inquiry", "inquiry_requests", inquiryId, {
    public_no: inquiryPublicNo,
    ticket_public_no: ticketPublicNo,
    inquiry_type: input.inquiry_type,
    verification_status: verificationStatus,
    has_estimate_draft: Boolean(anonymousDraftId),
  });

  return {
    inquiry_id: inquiryId,
    public_no: inquiryPublicNo,
    ticket_public_no: ticketPublicNo,
    status: inquiryStatus,
    verification_status: verificationStatus,
    deduplicated: false,
    is_formal_quote: false,
    is_order_created: false,
    next_steps_en:
      verificationStatus === "unverified"
        ? "Your inquiry is queued pending email confirmation. Submitting an inquiry does not create an order or charge."
        : "Your verified inquiry is in our support & quoting queue. We will respond by email and send a structured quote link if custom pricing applies.",
    next_steps_zh:
      verificationStatus === "unverified"
        ? "您的咨询已进入待确认队列（未验证邮箱不会自动关联账户）。提交咨询不代表已报价或已下单收费。"
        : "您的已验证咨询已进入客服与报价队列。如需定制人工报价，我们将向您发送受控报价查看链接。",
  };
}

// ---------- 3. Admin PAGE-M49 Inquiry & Structured Manual Quote Operations (§99.2) ----------

export async function listAdminInquiries(
  db: DB,
  actor: Actor,
  filters: {
    status?: string;
    verification_status?: string;
    inquiry_type?: string;
    assignee?: string;
    q?: string;
  } = {},
) {
  role(actor, ...INQUIRY_STAFF_READ_ROLES);

  const summary = await one<{
    total: number;
    awaiting_verification: number;
    open_queue: number;
    quote_drafting: number;
    quote_sent: number;
    declined_or_expired: number;
  }>(
    db,
    `select
       count(*)::int as total,
       count(*) filter (where status = 'awaiting_verification')::int as awaiting_verification,
       count(*) filter (where status in ('new', 'assigned', 'clarification_needed'))::int as open_queue,
       count(*) filter (where status = 'quote_drafting')::int as quote_drafting,
       count(*) filter (where status = 'quote_sent')::int as quote_sent,
       count(*) filter (where status in ('declined', 'expired'))::int as declined_or_expired
     from inquiry_requests`,
  );

  const search = filters.q?.trim() ?? "";
  const { rows } = await db.query(
    `select
       ir.id, ir.public_no, ir.ticket_id, t.public_no as ticket_public_no,
       ir.org_id, ir.inquiry_type, ir.status, ir.priority, ir.source_route, ir.locale,
       ir.contact_email_masked, ir.contact_company, ir.verification_status,
       ir.subject, ir.sample_count, ir.assignee_id, u.display_name as assignee_name,
       ir.due_at, ir.revision, ir.created_at, ir.updated_at,
       lq.id as latest_quote_id,
       lq.quote_no as latest_quote_no,
       case
         when lq.status = 'sent' and lq.valid_until is not null and lq.valid_until <= now() then 'expired'
         else lq.status
       end as latest_quote_status,
       lq.current_version as latest_quote_version,
       lq.currency as latest_quote_currency,
       lq.total_cents as latest_quote_total_cents,
       lq.valid_until as latest_quote_valid_until,
       lq.converted_order_public_no as latest_order_public_no,
       lq.claim_payment_status as latest_claim_payment_status
     from inquiry_requests ir
     join tickets t on t.id = ir.ticket_id
     left join users u on u.id = ir.assignee_id
     left join lateral (
       select q.id, q.quote_no, q.status, q.current_version, q.currency, q.total_cents, q.valid_until,
              o.public_no as converted_order_public_no, smqc.payment_status as claim_payment_status
       from structured_manual_quotes q
       left join structured_manual_quote_claims smqc on smqc.quote_id = q.id
       left join orders o on o.id = coalesce(smqc.converted_order_id, q.converted_order_id)
       where q.inquiry_id = ir.id
       order by q.created_at desc, q.id desc
       limit 1
     ) lq on true
     where ($1::text is null or ir.status = $1)
       and ($2::text is null or ir.verification_status = $2)
       and ($3::text is null or ir.inquiry_type = $3)
       and ($4::text is null
         or ($4 = 'mine' and ir.assignee_id = $5::uuid)
         or ($4 = 'unassigned' and ir.assignee_id is null)
         or ($4 not in ('mine', 'unassigned') and ir.assignee_id::text = $4))
       and ($6 = '' or ir.public_no ilike '%' || $6 || '%'
         or t.public_no ilike '%' || $6 || '%'
         or ir.subject ilike '%' || $6 || '%'
         or ir.contact_email_masked ilike '%' || $6 || '%'
         or coalesce(ir.contact_company, '') ilike '%' || $6 || '%')
     order by ir.updated_at desc, ir.id desc
     limit 100`,
    [
      filters.status || null,
      filters.verification_status || null,
      filters.inquiry_type || null,
      filters.assignee || null,
      actor.id,
      search,
    ],
  );

  return { summary, inquiries: rows };
}

export async function getAdminInquiryDetail(db: DB, actor: Actor, inquiryId: string) {
  role(actor, ...INQUIRY_STAFF_READ_ROLES);
  const canReadContactEmail = actor.roles.includes("super_admin") || actor.roles.includes("support");

  const inquiry = await one<{
    id: string;
    public_no: string;
    ticket_id: string;
    ticket_public_no: string;
    org_id: string | null;
    submitter_user_id: string | null;
    anonymous_draft_id: string | null;
    inquiry_type: string;
    status: string;
    priority: string;
    source_route: string;
    locale: string;
    contact_email_encrypted: Buffer;
    contact_email_masked: string;
    contact_company: string | null;
    preferred_timezone: string | null;
    preferred_contact_window: string | null;
    verification_status: string;
    verified_at: Date | null;
    subject: string;
    description: string;
    service_groups_snapshot: unknown[];
    estimate_summary_snapshot: Record<string, unknown> | null;
    sample_count: number;
    merged_into_inquiry_id: string | null;
    assignee_id: string | null;
    assignee_name: string | null;
    due_at: Date | null;
    closed_reason: string | null;
    internal_notes: string | null;
    revision: number;
    created_at: Date;
    updated_at: Date;
  }>(
    db,
    `select ir.*, t.public_no as ticket_public_no, u.display_name as assignee_name
     from inquiry_requests ir
     join tickets t on t.id = ir.ticket_id
     left join users u on u.id = ir.assignee_id
     where ir.id = $1`,
    [inquiryId],
  );

  const { rows: quotes } = await db.query(
    `select
       q.id, q.quote_no, q.inquiry_id, q.ticket_id, q.org_id,
       case
         when q.status = 'sent' and q.valid_until is not null and q.valid_until <= now() then 'expired'
         else q.status
       end as status,
       q.status as stored_status,
       q.current_version, q.currency, q.locale,
       q.pricing_book_id, q.pricing_book_version,
       q.line_items, q.subtotal_cents, q.discount_cents, q.total_cents,
       q.requires_manual_price_approval, q.manual_price_justification,
       q.scope_summary_en, q.scope_summary_zh, q.executable_capabilities,
       q.exclusions_en, q.exclusions_zh, q.turnaround_business_days,
       q.terms_conditions_en, q.terms_conditions_zh, q.internal_cost_note,
       q.valid_until, q.access_token_issued_at,
       q.created_by, q.updated_by, q.submitted_by, q.submitted_at,
       q.approved_by, q.approved_at, q.sent_at,
       q.declined_at, q.declined_reason, q.withdrawn_at, q.withdrawn_reason,
       q.superseded_by_quote_id, q.claimed_by_user_id, q.claimed_at,
       coalesce(smqc.converted_order_id, q.converted_order_id) as converted_order_id,
       o.public_no as converted_order_public_no,
       o.state as converted_order_state,
       smqc.payment_status as claim_payment_status,
       smqc.paid_at as claim_paid_at,
       q.revision, q.created_at, q.updated_at
     from structured_manual_quotes q
     left join structured_manual_quote_claims smqc on smqc.quote_id = q.id
     left join orders o on o.id = coalesce(smqc.converted_order_id, q.converted_order_id)
     where q.inquiry_id = $1
     order by q.created_at desc, q.id desc`,
    [inquiryId],
  );

  const { rows: versions } = await db.query(
    `select v.id, v.quote_id, q.quote_no, v.version, v.snapshot, v.snapshot_hash,
            v.currency, v.total_cents, v.valid_until, v.approved_by, v.sent_at, v.created_at
     from structured_manual_quote_versions v
     join structured_manual_quotes q on q.id = v.quote_id
     where q.inquiry_id = $1
     order by v.sent_at desc, v.version desc`,
    [inquiryId],
  );

  const { contact_email_encrypted, ...safeInquiry } = inquiry;

  return {
    inquiry: {
      ...safeInquiry,
      ...(canReadContactEmail ? { contact_email: decryptSecret(contact_email_encrypted) } : {}),
    },
    quotes,
    versions,
  };
}

export async function updateAdminInquiry(
  db: DB,
  actor: Actor,
  inquiryId: string,
  rawInput: unknown,
) {
  role(actor, ...INQUIRY_STAFF_READ_ROLES);
  const input = adminInquiryUpdateSchema.parse(rawInput);

  const cur = await one<{
    id: string;
    status: string;
    priority: string;
    assignee_id: string | null;
    due_at: Date | null;
    internal_notes: string | null;
    closed_reason: string | null;
    merged_into_inquiry_id: string | null;
    revision: number;
  }>(db, "select * from inquiry_requests where id = $1 for update", [inquiryId]);

  assertRevision(cur.revision, input.expected_revision);

  if (input.assignee_id) {
    const staff = (
      await db.query(
        `select u.id from users u join staff_roles sr on sr.user_id = u.id
         where u.id = $1 and u.status = 'active' and sr.role in ('super_admin', 'support', 'reviewer')
         limit 1`,
        [input.assignee_id],
      )
    ).rows[0];
    guard(staff, "ASSIGNEE_INVALID", "Assignee must be an active support, reviewer, or super_admin staff member.", 422);
  }

  let nextStatus = input.status ?? cur.status;
  let nextMergedInto = cur.merged_into_inquiry_id;
  let nextClosedReason = input.closed_reason ?? cur.closed_reason;

  if (input.merge_into_inquiry_id) {
    guard(input.merge_into_inquiry_id !== inquiryId, "INVALID_MERGE_TARGET", "Cannot merge an inquiry into itself.", 422);
    const target = (
      await db.query<{ id: string; status: string }>(
        "select id, status from inquiry_requests where id = $1",
        [input.merge_into_inquiry_id],
      )
    ).rows[0];
    guard(target && target.status !== "closed", "INVALID_MERGE_TARGET", "Target inquiry must exist and remain open.", 409);
    nextMergedInto = target.id;
    nextStatus = "closed";
    nextClosedReason = input.closed_reason ?? `Merged duplicate into inquiry ${target.id}`;
  }

  if (nextStatus === "closed") {
    guard(Boolean(nextClosedReason && nextClosedReason.trim().length >= 2), "CLOSED_REASON_REQUIRED", "Provide a closed_reason when closing an inquiry.", 422);
  }

  const updated = await one(
    db,
    `update inquiry_requests set
       status = $2,
       priority = $3,
       assignee_id = $4,
       due_at = $5::timestamptz,
       internal_notes = $6,
       closed_reason = $7,
       merged_into_inquiry_id = $8,
       revision = revision + 1,
       updated_at = now()
     where id = $1
     returning id, public_no, status, priority, assignee_id, due_at, closed_reason, merged_into_inquiry_id, revision, updated_at`,
    [
      inquiryId,
      nextStatus,
      input.priority ?? cur.priority,
      input.assignee_id !== undefined ? input.assignee_id : cur.assignee_id,
      input.due_at !== undefined ? input.due_at : cur.due_at,
      input.internal_notes !== undefined ? input.internal_notes : cur.internal_notes,
      nextClosedReason,
      nextMergedInto,
    ],
  );

  await audit(db, actor, "update_inquiry_request", "inquiry_requests", inquiryId, {
    from_status: cur.status,
    to_status: nextStatus,
    merged_into: nextMergedInto,
  });

  return updated;
}

function validateValidUntilFuture(isoDate: string) {
  const dt = new Date(isoDate);
  guard(!Number.isNaN(dt.getTime()), "INVALID_VALID_UNTIL", "valid_until must be a valid ISO timestamp.", 422);
  const now = Date.now();
  guard(
    dt.getTime() > now + 5 * 60_000,
    "INVALID_VALID_UNTIL",
    "Quote validity deadline (valid_until) must be at least 5 minutes in the future.",
    422,
  );
  guard(
    dt.getTime() <= now + 90 * 86_400_000,
    "INVALID_VALID_UNTIL",
    "Quote validity deadline (valid_until) cannot exceed 90 days.",
    422,
  );
  return dt;
}

export async function saveStructuredManualQuoteDraft(
  db: DB,
  actor: Actor,
  inquiryId: string,
  rawInput: unknown,
) {
  role(actor, ...INQUIRY_STAFF_READ_ROLES);
  const input = manualQuoteDraftSchema.parse(rawInput);

  const inquiry = await one<{ id: string; ticket_id: string; org_id: string | null; status: string }>(
    db,
    "select id, ticket_id, org_id, status from inquiry_requests where id = $1 for update",
    [inquiryId],
  );
  guard(inquiry.status !== "closed" && inquiry.status !== "converted", "INQUIRY_CLOSED", "Cannot draft a manual quote for a closed or converted inquiry.", 409);

  validateValidUntilFuture(input.valid_until);

  const subtotalCents = input.line_items.reduce((sum, item) => sum + item.amount_cents, 0);
  guard(input.discount_cents <= subtotalCents, "DISCOUNT_EXCEEDS_SUBTOTAL", "Discount cannot exceed quote subtotal.", 422);
  const totalCents = subtotalCents - input.discount_cents;
  const requiresManualPriceApproval =
    input.discount_cents > 0 || input.line_items.some((li) => li.is_manual_override);

  if (requiresManualPriceApproval) {
    guard(
      Boolean(input.manual_price_justification && input.manual_price_justification.trim().length >= 4),
      "MANUAL_PRICE_JUSTIFICATION_REQUIRED",
      "Manual price overrides or discounts require a written manual_price_justification.",
      422,
    );
  }

  let saved;
  if (input.quote_id) {
    const {rows: [existing]} = await db.query<{ id: string; status: string; revision: number }>(
      "select id, status, revision from structured_manual_quotes where id = $1 and inquiry_id = $2 and ticket_id = $3 for update",
      [input.quote_id, inquiry.id, inquiry.ticket_id],
    );
    guard(existing, "NOT_FOUND", "Manual quote does not belong to this inquiry.", 404);
    guard(
      existing.status === "draft",
      "QUOTE_IMMUTABLE",
      `Manual quote in status '${existing.status}' cannot be edited in place; create a new version draft instead.`,
      409,
    );
    if (input.expected_revision !== undefined) {
      assertRevision(existing.revision, input.expected_revision);
    }

    saved = await one(
      db,
      `update structured_manual_quotes set
         currency = $2,
         locale = $3,
         pricing_book_id = $4,
         pricing_book_version = $5,
         line_items = $6::jsonb,
         subtotal_cents = $7,
         discount_cents = $8,
         total_cents = $9,
         requires_manual_price_approval = $10,
         manual_price_justification = $11,
         scope_summary_en = $12,
         scope_summary_zh = $13,
         executable_capabilities = $14::jsonb,
         exclusions_en = $15,
         exclusions_zh = $16,
         turnaround_business_days = $17,
         terms_conditions_en = $18,
         terms_conditions_zh = $19,
         internal_cost_note = $20,
         valid_until = $21::timestamptz,
         updated_by = $22,
         revision = revision + 1,
         updated_at = now()
       where id = $1
       returning *`,
      [
        existing.id,
        input.currency,
        input.locale,
        input.pricing_book_id ?? null,
        input.pricing_book_version ?? null,
        JSON.stringify(input.line_items),
        subtotalCents,
        input.discount_cents,
        totalCents,
        requiresManualPriceApproval,
        input.manual_price_justification ?? null,
        input.scope_summary_en,
        input.scope_summary_zh,
        JSON.stringify(input.executable_capabilities),
        input.exclusions_en,
        input.exclusions_zh,
        input.turnaround_business_days ?? null,
        input.terms_conditions_en,
        input.terms_conditions_zh,
        input.internal_cost_note ?? null,
        input.valid_until,
        actor.id,
      ],
    );
  } else {
    const nextVerRow = await one<{ next_ver: number }>(
      db,
      "select coalesce(max(current_version), 0)::int + 1 as next_ver from structured_manual_quotes where inquiry_id = $1",
      [inquiryId],
    );
    const quoteId = uuid();
    const quoteNo = code("MQ-");

    saved = await one(
      db,
      `insert into structured_manual_quotes (
         id, quote_no, inquiry_id, ticket_id, org_id, status, current_version,
         currency, locale, pricing_book_id, pricing_book_version,
         line_items, subtotal_cents, discount_cents, total_cents,
         requires_manual_price_approval, manual_price_justification,
         scope_summary_en, scope_summary_zh, executable_capabilities,
         exclusions_en, exclusions_zh, turnaround_business_days,
         terms_conditions_en, terms_conditions_zh, internal_cost_note,
         valid_until, created_by, updated_by
       ) values (
         $1, $2, $3, $4, $5, 'draft', $6,
         $7, $8, $9, $10,
         $11::jsonb, $12, $13, $14,
         $15, $16,
         $17, $18, $19::jsonb,
         $20, $21, $22,
         $23, $24, $25,
         $26::timestamptz, $27, $27
       )
       returning *`,
      [
        quoteId,
        quoteNo,
        inquiryId,
        inquiry.ticket_id,
        inquiry.org_id,
        nextVerRow.next_ver,
        input.currency,
        input.locale,
        input.pricing_book_id ?? null,
        input.pricing_book_version ?? null,
        JSON.stringify(input.line_items),
        subtotalCents,
        input.discount_cents,
        totalCents,
        requiresManualPriceApproval,
        input.manual_price_justification ?? null,
        input.scope_summary_en,
        input.scope_summary_zh,
        JSON.stringify(input.executable_capabilities),
        input.exclusions_en,
        input.exclusions_zh,
        input.turnaround_business_days ?? null,
        input.terms_conditions_en,
        input.terms_conditions_zh,
        input.internal_cost_note ?? null,
        input.valid_until,
        actor.id,
      ],
    );
  }

  if (["new", "assigned", "clarification_needed", "declined", "expired"].includes(inquiry.status)) {
    await db.query(
      "update inquiry_requests set status = 'quote_drafting', revision = revision + 1, updated_at = now() where id = $1",
      [inquiryId],
    );
  }

  await audit(db, actor, "save_structured_manual_quote_draft", "structured_manual_quotes", saved.id, {
    inquiry_id: inquiryId,
    quote_no: saved.quote_no,
    version: saved.current_version,
    total_cents: totalCents,
    currency: input.currency,
  });

  return { quote: saved };
}

export async function submitStructuredManualQuote(
  db: DB,
  actor: Actor,
  quoteId: string,
  rawInput: unknown,
) {
  role(actor, ...INQUIRY_STAFF_READ_ROLES);
  const input = manualQuoteActionSchema.parse(rawInput);

  const parent = await lockManualQuoteParent(db, {quoteId});
  const cur = await one<{
    id: string;
    quote_no: string;
    inquiry_id: string;
    status: string;
    revision: number;
    valid_until: Date | null;
    line_items: unknown[];
  }>(db, "select id, quote_no, inquiry_id, status, revision, valid_until, line_items from structured_manual_quotes where id = $1 and inquiry_id = $2 and ticket_id = $3 for update",
    [quoteId, parent.inquiry_id, parent.ticket_id]);

  assertRevision(cur.revision, input.expected_revision);
  guard(cur.status === "draft", "INVALID_STATE", `Only 'draft' quotes can be submitted for review (current: '${cur.status}').`, 409);
  guard(Array.isArray(cur.line_items) && cur.line_items.length > 0, "EMPTY_QUOTE_LINES", "Quote must contain at least one line item.", 422);
  guard(cur.valid_until && cur.valid_until.getTime() > Date.now() + 5 * 60_000, "INVALID_VALID_UNTIL", "Quote valid_until must be in the future before submitting.", 422);

  const updated = await one(
    db,
    `update structured_manual_quotes set
       status = 'in_review',
       submitted_by = $2,
       submitted_at = now(),
       revision = revision + 1,
       updated_at = now()
     where id = $1
     returning *`,
    [quoteId, actor.id],
  );

  await audit(db, actor, "submit_structured_manual_quote", "structured_manual_quotes", quoteId, {
    quote_no: cur.quote_no,
    inquiry_id: cur.inquiry_id,
    note: input.note ?? null,
  });

  return { quote: updated };
}

export async function approveAndSendStructuredManualQuote(
  db: DB,
  actor: Actor,
  quoteId: string,
  rawInput: unknown,
  sessionHash: string,
) {
  role(actor, ...INQUIRY_STAFF_APPROVE_ROLES);
  await requireStaffMfa(db, actor, sessionHash, 15);
  const input = manualQuoteActionSchema.parse(rawInput);

  const parent = await lockManualQuoteParent(db, {quoteId});
  const cur = await one<{
    id: string;
    quote_no: string;
    inquiry_id: string;
    ticket_id: string;
    org_id: string | null;
    status: string;
    current_version: number;
    currency: string;
    locale: string;
    pricing_book_id: string | null;
    pricing_book_version: number | null;
    line_items: Array<Record<string, unknown>>;
    subtotal_cents: number;
    discount_cents: number;
    total_cents: number;
    requires_manual_price_approval: boolean;
    manual_price_justification: string | null;
    scope_summary_en: string;
    scope_summary_zh: string;
    executable_capabilities: string[];
    exclusions_en: string;
    exclusions_zh: string;
    turnaround_business_days: number | null;
    terms_conditions_en: string;
    terms_conditions_zh: string;
    valid_until: Date | null;
    created_by: string;
    updated_by: string;
    submitted_by: string | null;
    revision: number;
  }>(db, "select * from structured_manual_quotes where id = $1 and inquiry_id = $2 and ticket_id = $3 for update",
    [quoteId, parent.inquiry_id, parent.ticket_id]);

  // Waiting on the inquiry can outlast either the session or its MFA window.
  await requireStaffMfa(db, actor, sessionHash, 15, "statement");
  assertRevision(cur.revision, input.expected_revision);
  guard(cur.status === "in_review", "INVALID_STATE", `Only 'in_review' quotes can be approved and sent (current: '${cur.status}').`, 409);

  // Strict Non-Author Separation of Duties
  guard(
    cur.submitted_by !== actor.id && cur.updated_by !== actor.id,
    "SELF_REVIEW_FORBIDDEN",
    "Separation of duties forbids approving and sending a manual quote that you authored or submitted.",
    403,
  );

  guard(
    cur.valid_until && cur.valid_until.getTime() > Date.now() + 5 * 60_000,
    "INVALID_VALID_UNTIL",
    "Quote valid_until must be in the future at approval time.",
    422,
  );

  const inquiry = await one<{
    id: string;
    public_no: string;
    status: string;
    contact_email_encrypted: Buffer;
    contact_email_masked: string;
    locale: string;
    has_service_groups: boolean;
  }>(db, `select id, public_no, status, contact_email_encrypted, contact_email_masked, locale,
                service_groups_snapshot <> '[]'::jsonb as has_service_groups
           from inquiry_requests where id = $1`, [parent.inquiry_id]);

  guard(inquiry.status !== "closed" && inquiry.status !== "converted", "INQUIRY_CLOSED", "Cannot send quote for a closed or converted inquiry.", 409);
  // The locked inquiry serializes this check with conversion across quote versions.
  await requireClearedManualQuotePredecessor(db, cur.inquiry_id);

  // Pin the pricing source at independent approval, never at customer checkout.
  // A consultation can still be sent without an active book, but cannot create
  // a receivable without a newly approved, version-bound quote.
  const pricing = await resolveCurrentEffectiveVersion(db);
  guard((cur.pricing_book_id == null || cur.pricing_book_id === pricing?.book_id)
    && (cur.pricing_book_version == null || cur.pricing_book_version === pricing?.version),
    "QUOTE_STALE", "The draft pricing source has changed. Review the current price book before sending.");

  // Legacy consultations without a binding remain readable and reviewable.
  // They cannot become payable by a subsequent catalog change.
  const binding = await resolveManualQuoteProducts(db, cur.inquiry_id, cur.line_items);

  // An original structured inquiry cannot be downgraded to an unbound
  // consultation by omitting all group IDs from a replacement draft.
  if (inquiry.has_service_groups || cur.line_items.some(line => line.group_id != null)) {
    guard(binding, "QUOTE_PRODUCT_UNVERIFIED",
      "Verify the requested groups, active products and matching templates before issuing this version.");
    const days = cur.turnaround_business_days;
    guard(days != null && Number.isSafeInteger(days) && days >= 1 && days <= 120,
      "QUOTE_TURNAROUND_UNVERIFIED", "Confirm the turnaround before issuing this version.");
  }

  // Supersede any existing active 'sent' quote on the same inquiry (guarantees only 1 active sent quote)
  const supersededRows = (
    await db.query<{ id: string; quote_no: string }>(
      `update structured_manual_quotes set
         status = 'superseded',
         superseded_by_quote_id = $2,
         revision = revision + 1,
         updated_at = now()
       where inquiry_id = $1 and status = 'sent' and id <> $2
       returning id, quote_no`,
      [cur.inquiry_id, cur.id],
    )
  ).rows;

  const rawToken = makeHighEntropyToken();
  const tokenHash = hash(rawToken);

  // The binding digest stays inside the version; expose names, not internal IDs.
  const guestSafeSnapshot = {
    quote_no: cur.quote_no,
    inquiry_public_no: inquiry.public_no,
    version: cur.current_version,
    currency: cur.currency,
    locale: cur.locale,
    pricing_book_version: pricing?.version ?? null,
    pricing_source_hash: pricing ? hash(pricing.book_id + ":" + pricing.version_id) : null,
    product_binding_hash: binding?.digest ?? null,
    line_items: cur.line_items.map((li, index) => ({
      ...(binding ? { product_name_en: binding.products[index].name_en, product_name_zh: binding.products[index].name_zh } : {}),
      code: li.code,
      group_id: li.group_id ?? null,
      service_type: li.service_type,
      product_type_code: li.product_type_code ?? null,
      label_en: li.label_en,
      label_zh: li.label_zh,
      quantity: li.quantity,
      unit_cents: li.unit_cents,
      amount_cents: li.amount_cents,
      ...(li.fulfillment_checks ? { fulfillment_checks:li.fulfillment_checks } : {}),
    })),
    subtotal_cents: cur.subtotal_cents,
    discount_cents: cur.discount_cents,
    total_cents: cur.total_cents,
    scope_summary_en: cur.scope_summary_en,
    scope_summary_zh: cur.scope_summary_zh,
    executable_capabilities: cur.executable_capabilities,
    exclusions_en: cur.exclusions_en,
    exclusions_zh: cur.exclusions_zh,
    turnaround_business_days: cur.turnaround_business_days,
    terms_conditions_en: cur.terms_conditions_en,
    terms_conditions_zh: cur.terms_conditions_zh,
    valid_until: cur.valid_until.toISOString(),
  };
  const snapshotJson = JSON.stringify(guestSafeSnapshot);
  const snapshotHash = hash(snapshotJson);

  const versionRow = await one<{ id: string; version: number; sent_at: Date }>(
    db,
    `insert into structured_manual_quote_versions (
       id, quote_id, version, snapshot, snapshot_hash, currency, total_cents, valid_until, approved_by
     ) values ($1, $2, $3, $4::jsonb, $5, $6, $7, $8::timestamptz, $9)
     returning id, version, sent_at`,
    [
      uuid(),
      cur.id,
      cur.current_version,
      snapshotJson,
      snapshotHash,
      cur.currency,
      cur.total_cents,
      cur.valid_until.toISOString(),
      actor.id,
    ],
  );

  const updated = await one(
    db,
    `update structured_manual_quotes set
       status = 'sent',
       pricing_book_id = $5,
       pricing_book_version = $6,
       access_token_hash = $2,
       access_token_issued_at = now(),
       approved_by = $3,
       approved_at = now(),
       sent_at = $4::timestamptz,
       revision = revision + 1,
       updated_at = now()
     where id = $1
     returning *`,
    [cur.id, tokenHash, actor.id, versionRow.sent_at.toISOString(), pricing?.book_id ?? null, pricing?.version ?? null],
  );

  await db.query(
    "update inquiry_requests set status = 'quote_sent', revision = revision + 1, updated_at = now() where id = $1",
    [cur.inquiry_id],
  );

  // Append internal/customer-visible audit note on linked ticket (never log raw token!)
  await db.query(
    `insert into ticket_events (id, ticket_id, actor_type, actor_id, kind, body, media_ids, original_locale)
     values ($1, $2, 'staff', $3, 'internal_note', $4, '{}', 'en-US')`,
    [
      uuid(),
      cur.ticket_id,
      actor.id,
      `Structured manual quote ${cur.quote_no} v${cur.current_version} approved and sent (${cur.currency} ${(cur.total_cents / 100).toFixed(2)}, valid until ${cur.valid_until.toISOString()}).`,
    ],
  );

  const guestViewPath = `/quotes/manual/${rawToken}`;
  const guestViewUrl = `${appOrigin()}${guestViewPath}`;

  // Optional real transactional email delivery (when not demo and email provider configured)
  let emailDispatchState: "demo_simulated" | "submitted" | "deferred" = "demo_simulated";
  if (!isDemo()) {
    const mail = await emailSettings(db);
    if (mail.enabled) {
      const recipientEmail = decryptSecret(inquiry.contact_email_encrypted);
      const isZh = inquiry.locale === "zh-CN";
      const outcome = await submitEmail(mail, {
        recipient: recipientEmail,
        subject: isZh
          ? `QC Warehouse 结构化人工报价单 ${cur.quote_no} (v${cur.current_version})`
          : `QC Warehouse Structured Quote ${cur.quote_no} (v${cur.current_version})`,
        text: isZh
          ? `您的咨询 ${inquiry.public_no} 已出具正式结构化报价 ${cur.quote_no}（版本 v${cur.current_version}），有效期至 ${cur.valid_until.toISOString()}。请通过安全只读链接查看：${guestViewUrl}`
          : `Your inquiry ${inquiry.public_no} has a structured quote ${cur.quote_no} (v${cur.current_version}), valid until ${cur.valid_until.toISOString()}. Review your quote safely here: ${guestViewUrl}`,
        idempotencyKey: `manual-quote-send-${cur.id}-v${cur.current_version}`,
      }).catch(() => ({ kind: "deferred" as const }));
      emailDispatchState = outcome.kind === "submitted" ? "submitted" : "deferred";
    } else {
      emailDispatchState = "deferred";
    }
  }

  await audit(db, actor, "approve_and_send_structured_manual_quote", "structured_manual_quotes", cur.id, {
    quote_no: cur.quote_no,
    inquiry_id: cur.inquiry_id,
    version: cur.current_version,
    total_cents: cur.total_cents,
    currency: cur.currency,
    snapshot_hash: snapshotHash,
    superseded_quote_ids: supersededRows.map((r) => r.id),
    email_dispatch_state: emailDispatchState,
  });

  return {
    quote: updated,
    version_snapshot: {
      id: versionRow.id,
      version: versionRow.version,
      snapshot_hash: snapshotHash,
      sent_at: versionRow.sent_at.toISOString(),
    },
    superseded_quotes: supersededRows,
    guest_view_token: rawToken,
    guest_view_path: guestViewPath,
    guest_view_url: guestViewUrl,
    email_dispatch_state: emailDispatchState,
  };
}

export async function withdrawStructuredManualQuote(
  db: DB,
  actor: Actor,
  quoteId: string,
  rawInput: unknown,
) {
  role(actor, ...INQUIRY_STAFF_READ_ROLES);
  const input = manualQuoteWithdrawSchema.parse(rawInput);

  const parent = await lockManualQuoteParent(db, {quoteId});
  const cur = await one<{
    id: string;
    quote_no: string;
    inquiry_id: string;
    ticket_id: string;
    status: string;
    revision: number;
  }>(db, "select id, quote_no, inquiry_id, ticket_id, status, revision from structured_manual_quotes where id = $1 and inquiry_id = $2 and ticket_id = $3 for update",
    [quoteId, parent.inquiry_id, parent.ticket_id]);

  assertRevision(cur.revision, input.expected_revision);
  guard(
    ["draft", "in_review", "sent"].includes(cur.status),
    "INVALID_STATE",
    `Quote in status '${cur.status}' cannot be withdrawn.`,
    409,
  );

  const updated = await one(
    db,
    `update structured_manual_quotes set
       status = 'withdrawn',
       withdrawn_at = now(),
       withdrawn_reason = $2,
       revision = revision + 1,
       updated_at = now()
     where id = $1
     returning *`,
    [quoteId, input.reason],
  );

  if (cur.status === "sent") {
    await db.query(
      "update inquiry_requests set status = 'clarification_needed', revision = revision + 1, updated_at = now() where id = $1 and status = 'quote_sent'",
      [cur.inquiry_id],
    );
  }

  await audit(db, actor, "withdraw_structured_manual_quote", "structured_manual_quotes", quoteId, {
    quote_no: cur.quote_no,
    previous_status: cur.status,
    reason: input.reason,
  });

  return { quote: updated };
}

// ---------- 4. Guest Read-Only Quote View (GET Zero Side Effects) & Explicit POST Decline (§99.3 first half) ----------

export async function getPublicManualQuoteByToken(db: DB, rawToken: string) {
  const token = guestQuoteTokenSchema.parse(rawToken);
  const tokenHash = hash(token);

  // STRICT READ-ONLY QUERY: zero INSERT/UPDATE/DELETE, zero token consumption on GET prefetch!
  const row = (
    await db.query<{
      id: string;
      quote_no: string;
      inquiry_public_no: string;
      contact_email_masked: string;
      status: string;
      current_version: number;
      currency: string;
      locale: string;
      line_items: Array<Record<string, unknown>>;
      subtotal_cents: number;
      discount_cents: number;
      total_cents: number;
      scope_summary_en: string;
      scope_summary_zh: string;
      executable_capabilities: string[];
      exclusions_en: string;
      exclusions_zh: string;
      turnaround_business_days: number | null;
      terms_conditions_en: string;
      terms_conditions_zh: string;
      valid_until: Date | null;
      sent_at: Date | null;
      declined_at: Date | null;
      declined_reason: string | null;
      withdrawn_at: Date | null;
      version_snapshot: Record<string, unknown> | null;
      snapshot_hash: string | null;
    }>(
      `select
         q.id, q.quote_no, ir.public_no as inquiry_public_no, ir.contact_email_masked,
         q.status, q.current_version, q.currency, q.locale,
         q.line_items, q.subtotal_cents, q.discount_cents, q.total_cents,
         q.scope_summary_en, q.scope_summary_zh, q.executable_capabilities,
         q.exclusions_en, q.exclusions_zh, q.turnaround_business_days,
         q.terms_conditions_en, q.terms_conditions_zh,
         q.valid_until, q.sent_at, q.declined_at, q.declined_reason, q.withdrawn_at,
         v.snapshot as version_snapshot, v.snapshot_hash
       from structured_manual_quotes q
       join inquiry_requests ir on ir.id = q.inquiry_id
       left join structured_manual_quote_versions v
         on v.quote_id = q.id and v.version = q.current_version
       where q.access_token_hash = $1
         and q.status in ('sent', 'declined', 'expired', 'superseded', 'withdrawn', 'claimed')`,
      [tokenHash],
    )
  ).rows[0];

  guard(row, "NOT_FOUND", "Quote link not found or no longer available.", 404);

  const isExpired =
    row.status === "expired" ||
    (row.status === "sent" && row.valid_until !== null && row.valid_until.getTime() <= Date.now());
  const effectiveStatus = isExpired ? "expired" : row.status;

  // Prefer immutable version snapshot when present
  const snap = row.version_snapshot ?? {};
  const sanitizedLines = Array.isArray(snap.line_items)
    ? snap.line_items
    : row.line_items.map((li) => ({
        code: li.code,
        group_id: li.group_id ?? null,
        service_type: li.service_type,
        product_type_code: li.product_type_code ?? null,
        label_en: li.label_en,
        label_zh: li.label_zh,
        quantity: li.quantity,
        unit_cents: li.unit_cents,
        amount_cents: li.amount_cents,
      }));

  return {
    quote_no: row.quote_no,
    inquiry_public_no: row.inquiry_public_no,
    contact_email_masked: row.contact_email_masked,
    version: row.current_version,
    status: effectiveStatus,
    can_decline: effectiveStatus === "sent",
    can_claim_into_order: false,
    claim_handoff_note_en:
      "Sign in with the receiving email to review this quote and check whether you can accept it. Opening this link does not place an order or charge you.",
    claim_handoff_note_zh:
      "请使用接收报价的邮箱登录，核对报价并查看能否接受。仅打开链接不会下单或扣款。",
    is_formal_order: false,
    payment_required_now: false,
    currency: String(snap.currency ?? row.currency),
    locale: String(snap.locale ?? row.locale),
    line_items: sanitizedLines,
    subtotal_cents: Number(snap.subtotal_cents ?? row.subtotal_cents),
    discount_cents: Number(snap.discount_cents ?? row.discount_cents),
    total_cents: Number(snap.total_cents ?? row.total_cents),
    scope_summary_en: String(snap.scope_summary_en ?? row.scope_summary_en),
    scope_summary_zh: String(snap.scope_summary_zh ?? row.scope_summary_zh),
    executable_capabilities: Array.isArray(snap.executable_capabilities)
      ? snap.executable_capabilities
      : row.executable_capabilities,
    exclusions_en: String(snap.exclusions_en ?? row.exclusions_en),
    exclusions_zh: String(snap.exclusions_zh ?? row.exclusions_zh),
    turnaround_business_days:
      (snap.turnaround_business_days as number | null | undefined) ?? row.turnaround_business_days,
    terms_conditions_en: String(snap.terms_conditions_en ?? row.terms_conditions_en),
    terms_conditions_zh: String(snap.terms_conditions_zh ?? row.terms_conditions_zh),
    valid_until: row.valid_until?.toISOString() ?? null,
    sent_at: row.sent_at?.toISOString() ?? null,
    declined_at: row.declined_at?.toISOString() ?? null,
    declined_reason: row.declined_reason,
    withdrawn_at: row.withdrawn_at?.toISOString() ?? null,
    snapshot_hash: row.snapshot_hash,
  };
}

export async function declinePublicManualQuoteByToken(
  db: DB,
  rawToken: string,
  rawInput: unknown,
) {
  const token = guestQuoteTokenSchema.parse(rawToken);
  const input = guestQuoteDeclineSchema.parse(rawInput);
  const tokenHash = hash(token);

  const parent = await lockManualQuoteParent(db, {tokenHash}, "Quote link not found or no longer available.");
  const cur = (
    await db.query<{
      id: string;
      quote_no: string;
      inquiry_id: string;
      ticket_id: string;
      status: string;
      valid_until: Date | null;
      assignee_id: string | null;
    }>(
      `select q.id, q.quote_no, q.inquiry_id, q.ticket_id, q.status, q.valid_until, ir.assignee_id
       from structured_manual_quotes q
       join inquiry_requests ir on ir.id = q.inquiry_id
       where q.access_token_hash = $1 and q.id = $2 and q.inquiry_id = $3 and q.ticket_id = $4
       for update of q`,
      [tokenHash, parent.quote_id, parent.inquiry_id, parent.ticket_id],
    )
  ).rows[0];

  guard(cur, "NOT_FOUND", "Quote link not found or no longer available.", 404);

  if (cur.status === "sent" && cur.valid_until && cur.valid_until.getTime() <= Date.now()) {
    throw new Problem("QUOTE_EXPIRED", "This quote has expired and can no longer be declined.", 409);
  }

  guard(
    cur.status === "sent",
    "QUOTE_NOT_ACTIONABLE",
    `This quote is currently '${cur.status}' and cannot be declined.`,
    409,
  );

  const updated = await one<{ declined_at: Date }>(
    db,
    `update structured_manual_quotes set
       status = 'declined',
       declined_at = now(),
       declined_reason = $2,
       revision = revision + 1,
       updated_at = now()
     where id = $1
     returning declined_at`,
    [cur.id, input.reason],
  );

  await db.query(
    `update inquiry_requests set
       status = 'declined',
       revision = revision + 1,
       updated_at = now()
     where id = $1`,
    [cur.inquiry_id],
  );

  await db.query(
    `insert into ticket_events (id, ticket_id, actor_type, actor_id, kind, body, media_ids, original_locale)
     values ($1, $2, 'customer', null, 'message', $3, '{}', 'en-US')`,
    [uuid(), cur.ticket_id, `Guest declined manual quote ${cur.quote_no}. Reason: ${input.reason}`],
  );

  const staffRecipients = await supportQueueRecipients(db, cur.assignee_id);
  if (staffRecipients.length > 0) {
    await emitCommunicationEvent(db, {
      sourceKind: "auto_event",
      eventType: "ticket.customer_replied",
      entityType: "tickets",
      entityId: cur.ticket_id,
      dedupeKey: `manual_quote.declined:${cur.id}`,
      metadata: {
        ticket_id: cur.ticket_id,
        inquiry_id: cur.inquiry_id,
        quote_no: cur.quote_no,
        action: "guest_declined_manual_quote",
      },
      createdBy: null,
      channels: ["in_app"],
      recipients: staffRecipients,
    });
  }

  await audit(db, null, "guest_decline_structured_manual_quote", "structured_manual_quotes", cur.id, {
    quote_no: cur.quote_no,
    inquiry_id: cur.inquiry_id,
    reason_length: input.reason.length,
  });

  return {
    quote_no: cur.quote_no,
    status: "declined" as const,
    declined_at: updated.declined_at.toISOString(),
    declined_reason: input.reason,
  };
}
