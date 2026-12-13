import { specialInspectionCheckSchema, type SpecialInspectionCheck } from "./special-inspection";
import { z } from "zod";
import { transaction, type DB } from "../db";
import { requireCustomerActive } from "./auth";
import {
  audit,
  guard,
  hash,
  idempotent,
  isDemo,
  lock,
  one,
  orderCode,
  organization,
  Problem,
  uuid,
  type Actor,
} from "./common";
import { assertOrgCommerceActive, CART_SUPPORTED_LOCALES, cartAcknowledgementsSchema } from "./commerce-cart";
import { assertSiteAcceptingOrders } from "./global-config-inventory";
import { requireProductionCommerce } from "./production-commerce";
import {
  resolveFrozenMerchantBinding,
  validateAndResolveCheckoutTerms,
} from "./commerce-checkout";
import { emitCommunicationEvent } from "./communications";
import { resolveManualQuoteProducts, supportQueueRecipients } from "./inquiries-manual-quotes";
import { buildLockedOrderStoragePolicySnapshot } from "./ordinary-storage";
import { resolveMerchantStripeCredentials } from "./payment-merchants";
import { listCustomerPaymentChannels } from "./payment-providers";
import { lockManualQuoteParent, manualQuotePredecessorCode, requireClearedManualQuotePredecessor } from "./manual-quote-conversion-state";
import { checkout } from "./payments";

const localeEnum = z.enum(CART_SUPPORTED_LOCALES);

export const acceptManualQuoteSchema = z
  .object({
    token: z.string().trim().min(32).max(128).optional(),
    quote_id: z.string().uuid().optional(),
    expected_version: z.number().int().positive(),
    acknowledgements: cartAcknowledgementsSchema,
    terms_version_id: z.string().uuid().nullable().optional(),
    terms_version_ids: z.array(z.string().uuid()).max(10).optional(),
    report_locale_set: z.array(localeEnum).min(1).max(2).optional(),
    primary_report_locale: localeEnum.optional(),
    existing_cart_choice: z.enum(["keep_existing_separate", "clear_existing_draft", "none"]).optional(),
    channel: z.enum(["stripe", "paypal_manual"]).default("stripe"),
    customer_notes: z.string().trim().max(500).optional(),
    initiate_payment: z.boolean().default(true),
  })
  .strict()
  .superRefine((val, ctx) => {
    const hasToken = Boolean(val.token);
    const hasQuoteId = Boolean(val.quote_id);
    if (hasToken === hasQuoteId) {
      ctx.addIssue({
        code: "custom",
        message: "Provide either 'token' or 'quote_id' (exactly one).",
      });
    }
  });

export const declineMyManualQuoteSchema = z
  .object({
    reason: z.string().trim().min(2).max(1000),
  })
  .strict();

type AuthorizedQuoteContext = {
  orgId: string;
  verifiedEmailHashes: string[];
  matchedEmailHash: string;
  quote: {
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
    line_items: Array<Record<string, any>>;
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
    valid_until: string | null;
    sent_at: string | null;
    declined_at: string | null;
    declined_reason: string | null;
    withdrawn_at: string | null;
    claimed_by_user_id: string | null;
    claimed_at: string | null;
    converted_order_id: string | null;
    converted_cart_id: string | null;
  };
  inquiry: {
    id: string;
    public_no: string;
    org_id: string | null;
    submitter_user_id: string | null;
    status: string;
    contact_email_masked: string;
    contact_email_hash: string;
    verification_status: string;
  };
  versionRow: {
    id: string;
    version: number;
    snapshot: Record<string, any>;
    snapshot_hash: string;
    total_cents: number;
    currency: string;
    valid_until: string;
    sent_at: string;
  } | null;
};

async function loadVerifiedUserEmailHashes(db: Pick<DB, "query">, userId: string): Promise<string[]> {
  const rows = (
    await db.query<{ normalized_email: string }>(
      `SELECT normalized_email::text AS normalized_email
       FROM user_emails
       WHERE user_id = $1 AND verified_at IS NOT NULL`,
      [userId],
    )
  ).rows;
  return [...new Set(rows.map((r) => hash(r.normalized_email.trim().toLowerCase())))];
}

function effectiveManualQuoteStatus(storedStatus: string, validUntilIso: string | null): string {
  if (storedStatus === "sent" && validUntilIso && Date.parse(validUntilIso) <= Date.now()) {
    return "expired";
  }
  return storedStatus;
}

async function loadAuthorizedQuoteContext(
  db: DB,
  actor: Actor,
  selector: { token?: string; quoteId?: string; quoteNo?: string },
  forUpdate?: Pick<AuthorizedQuoteContext["quote"], "id" | "inquiry_id" | "ticket_id">,
): Promise<AuthorizedQuoteContext> {
  const orgId = organization(actor);
  if (forUpdate) {
    const missing = "Structured manual quote not found.";
    const parent = await lockManualQuoteParent(db, {quoteId: forUpdate.id}, missing);
    guard(parent.inquiry_id === forUpdate.inquiry_id && parent.ticket_id === forUpdate.ticket_id,
      "NOT_FOUND", missing, 404);
    await requireCustomerActive(db, actor);
  }
  const verifiedEmailHashes = await loadVerifiedUserEmailHashes(db, actor.id);

  let whereClause = "";
  let param: string;
  if (selector.token) {
    whereClause = "q.access_token_hash = $1";
    param = hash(selector.token);
  } else if (selector.quoteId) {
    whereClause = "q.id = $1";
    param = selector.quoteId;
  } else if (selector.quoteNo) {
    whereClause = "q.quote_no = $1";
    param = selector.quoteNo;
  } else {
    throw new Problem("INVALID_REQUEST", "Missing quote identifier.", 422);
  }

  const lockSuffix = forUpdate ? "AND q.id = $2 AND q.inquiry_id = $3 AND q.ticket_id = $4 FOR UPDATE OF q" : "";
  const row = (
    await db.query<Record<string, any>>(
      `SELECT
         q.id, q.quote_no, q.inquiry_id, q.ticket_id, q.org_id, q.status,
         q.current_version, q.currency, q.locale, q.pricing_book_id, q.pricing_book_version,
         q.line_items, q.subtotal_cents, q.discount_cents, q.total_cents,
         q.scope_summary_en, q.scope_summary_zh, q.executable_capabilities,
         q.exclusions_en, q.exclusions_zh, q.turnaround_business_days,
         q.terms_conditions_en, q.terms_conditions_zh,
         q.valid_until, q.sent_at, q.declined_at, q.declined_reason, q.withdrawn_at,
         q.claimed_by_user_id, q.claimed_at, q.converted_order_id, q.converted_cart_id,
         ir.public_no AS ir_public_no, ir.org_id AS ir_org_id, ir.submitter_user_id AS ir_submitter_user_id,
         ir.status AS ir_status, ir.contact_email_masked AS ir_email_masked,
         ir.contact_email_hash AS ir_email_hash, ir.verification_status AS ir_verification_status
       FROM structured_manual_quotes q
       JOIN inquiry_requests ir ON ir.id = q.inquiry_id
       WHERE ${whereClause}
         AND q.status IN ('sent', 'declined', 'expired', 'superseded', 'withdrawn', 'claimed')
       ${lockSuffix}`,
      forUpdate ? [param, forUpdate.id, forUpdate.inquiry_id, forUpdate.ticket_id] : [param],
    )
  ).rows[0];

  guard(row, "NOT_FOUND", "Structured manual quote not found.", 404);

  const boundOrgId = (row.org_id ?? row.ir_org_id) ? String(row.org_id ?? row.ir_org_id) : null;
  if (boundOrgId) {
    if (boundOrgId !== orgId) {
      if (selector.token) {
        throw new Problem(
          "MANUAL_QUOTE_IDENTITY_MISMATCH",
          "This quote is bound to a different customer organization and cannot be claimed by your account.",
          403,
        );
      }
      throw new Problem("NOT_FOUND", "Structured manual quote not found.", 404);
    }
  } else {
    const emailMatches = verifiedEmailHashes.includes(String(row.ir_email_hash));
    if (!emailMatches) {
      if (selector.token || selector.quoteNo) {
        throw new Problem(
          "MANUAL_QUOTE_IDENTITY_MISMATCH",
          "Sign in with the verified contact email used for this inquiry to view or claim the quote.",
          403,
        );
      }
      throw new Problem("NOT_FOUND", "Structured manual quote not found.", 404);
    }
  }

  const versionRow = (
    await db.query<{
      id: string;
      version: number;
      snapshot: Record<string, any>;
      snapshot_hash: string;
      total_cents: number;
      currency: string;
      valid_until: string;
      sent_at: string;
    }>(
      `SELECT id, version, snapshot, snapshot_hash, total_cents, currency, valid_until, sent_at
       FROM structured_manual_quote_versions
       WHERE quote_id = $1 AND version = $2`,
      [row.id, row.current_version],
    )
  ).rows[0] ?? null;

  return {
    orgId,
    verifiedEmailHashes,
    matchedEmailHash: verifiedEmailHashes.includes(String(row.ir_email_hash))
      ? String(row.ir_email_hash)
      : (verifiedEmailHashes[0] ?? String(row.ir_email_hash)),
    quote: {
      id: String(row.id),
      quote_no: String(row.quote_no),
      inquiry_id: String(row.inquiry_id),
      ticket_id: String(row.ticket_id),
      org_id: row.org_id ? String(row.org_id) : null,
      status: String(row.status),
      current_version: Number(row.current_version),
      currency: String(row.currency),
      locale: String(row.locale),
      pricing_book_id: row.pricing_book_id ? String(row.pricing_book_id) : null,
      pricing_book_version: row.pricing_book_version != null ? Number(row.pricing_book_version) : null,
      line_items: Array.isArray(row.line_items) ? row.line_items : [],
      subtotal_cents: Number(row.subtotal_cents),
      discount_cents: Number(row.discount_cents),
      total_cents: Number(row.total_cents),
      scope_summary_en: String(row.scope_summary_en ?? ""),
      scope_summary_zh: String(row.scope_summary_zh ?? ""),
      executable_capabilities: Array.isArray(row.executable_capabilities) ? row.executable_capabilities : [],
      exclusions_en: String(row.exclusions_en ?? ""),
      exclusions_zh: String(row.exclusions_zh ?? ""),
      turnaround_business_days: row.turnaround_business_days != null ? Number(row.turnaround_business_days) : null,
      terms_conditions_en: String(row.terms_conditions_en ?? ""),
      terms_conditions_zh: String(row.terms_conditions_zh ?? ""),
      valid_until: row.valid_until ? new Date(row.valid_until).toISOString() : null,
      sent_at: row.sent_at ? new Date(row.sent_at).toISOString() : null,
      declined_at: row.declined_at ? new Date(row.declined_at).toISOString() : null,
      declined_reason: row.declined_reason ? String(row.declined_reason) : null,
      withdrawn_at: row.withdrawn_at ? new Date(row.withdrawn_at).toISOString() : null,
      claimed_by_user_id: row.claimed_by_user_id ? String(row.claimed_by_user_id) : null,
      claimed_at: row.claimed_at ? new Date(row.claimed_at).toISOString() : null,
      converted_order_id: row.converted_order_id ? String(row.converted_order_id) : null,
      converted_cart_id: row.converted_cart_id ? String(row.converted_cart_id) : null,
    },
    inquiry: {
      id: String(row.inquiry_id),
      public_no: String(row.ir_public_no),
      org_id: row.ir_org_id ? String(row.ir_org_id) : null,
      submitter_user_id: row.ir_submitter_user_id ? String(row.ir_submitter_user_id) : null,
      status: String(row.ir_status),
      contact_email_masked: String(row.ir_email_masked),
      contact_email_hash: String(row.ir_email_hash),
      verification_status: String(row.ir_verification_status),
    },
    versionRow,
  };
}

function allocateProportionallyCents(amounts: number[], targetTotal: number): number[] {
  if (amounts.length === 0) return [];
  const rawSum = amounts.reduce((a, b) => a + b, 0);
  if (rawSum === targetTotal) return amounts.map((a) => a);
  if (rawSum <= 0) {
    const base = Math.floor(targetTotal / amounts.length);
    const rem = targetTotal - base * amounts.length;
    return amounts.map((_, i) => base + (i < rem ? 1 : 0));
  }
  const exact = amounts.map((a) => (a * targetTotal) / rawSum);
  const floors = exact.map((e) => Math.floor(e));
  let remainder = targetTotal - floors.reduce((a, b) => a + b, 0);
  const ranked = exact
    .map((e, i) => ({ i, frac: e - floors[i] }))
    .sort((a, b) => b.frac - a.frac || a.i - b.i);
  for (let idx = 0; idx < ranked.length && remainder > 0; idx++) {
    floors[ranked[idx].i] += 1;
    remainder -= 1;
  }
  return floors;
}

export async function listMyManualQuotes(db: DB, actor: Actor) {
  await requireCustomerActive(db, actor);
  const orgId = organization(actor);
  const emailHashes = await loadVerifiedUserEmailHashes(db, actor.id);

  const rows = (
    await db.query<Record<string, any>>(
      `SELECT
         q.id AS quote_id, q.quote_no, q.inquiry_id, ir.public_no AS inquiry_public_no,
         ir.subject AS inquiry_subject, ir.contact_email_masked,
         q.status AS stored_status,
         CASE
           WHEN q.status = 'sent' AND q.valid_until IS NOT NULL AND q.valid_until <= now() THEN 'expired'
           ELSE q.status
         END AS status,
         q.current_version AS version, q.currency, q.subtotal_cents, q.discount_cents, q.total_cents,
         q.scope_summary_en, q.scope_summary_zh, q.valid_until, q.sent_at, q.declined_at, q.declined_reason,
         c.id AS claim_id, c.converted_order_id, o.public_no AS order_public_no,
         o.state AS order_state, o.paid_at AS order_paid_at,
         c.payment_status AS claim_payment_status, c.paid_at AS claim_paid_at,
         c.initial_charge_item_id
       FROM structured_manual_quotes q
       JOIN inquiry_requests ir ON ir.id = q.inquiry_id
       LEFT JOIN structured_manual_quote_claims c ON c.quote_id = q.id AND c.org_id = $1
       LEFT JOIN orders o ON o.id = c.converted_order_id AND o.org_id = $1
       WHERE q.status IN ('sent', 'declined', 'expired', 'superseded', 'withdrawn', 'claimed')
         AND (
           q.org_id = $1
           OR ir.org_id = $1
           OR (q.org_id IS NULL AND ir.org_id IS NULL AND ir.contact_email_hash = ANY($2::text[]))
         )
       ORDER BY (q.status = 'sent' AND (q.valid_until IS NULL OR q.valid_until > now())) DESC, q.updated_at DESC, q.id DESC`,
      [orgId, emailHashes],
    )
  ).rows;

  return { quotes: rows };
}

// A sent manual offer has a separately approved amount. Resolve its own
// immutable source, never re-price it against a newer book or attach one later.
async function newClaimSource(db: DB, ctx: Awaited<ReturnType<typeof loadAuthorizedQuoteContext>>) {
  await assertSiteAcceptingOrders(db);
  await assertOrgCommerceActive(db, ctx.orgId);
  const snap = ctx.versionRow?.snapshot;
  const source = ctx.quote.pricing_book_id && ctx.quote.pricing_book_version && snap?.pricing_source_hash
    ? (await db.query<{id:string; book_id:string; version:number}>(
        "SELECT id, book_id, version FROM pricing_book_versions WHERE book_id=$1 AND version=$2",
        [ctx.quote.pricing_book_id, ctx.quote.pricing_book_version],
      )).rows[0] : null;
  guard(source && source.version === snap?.pricing_book_version
    && hash(source.book_id + ":" + source.id) === snap.pricing_source_hash,
    "QUOTE_SOURCE_UNVERIFIED", "Ask support to reissue this quote with a verified price book.");
  const lines: Array<Record<string, any>> = Array.isArray(snap.line_items) ? snap.line_items : [];
  const binding = await resolveManualQuoteProducts(db, ctx.inquiry.id, lines);
  guard(binding && binding.digest === snap.product_binding_hash, "QUOTE_PRODUCT_UNVERIFIED",
    "The quoted products or their service templates cannot be confirmed. Ask support to verify the groups and reissue the quote.");
  const days = snap.turnaround_business_days;
  guard(Number.isSafeInteger(days) && days > 0 && days <= 120 && days === ctx.quote.turnaround_business_days,
    "QUOTE_TURNAROUND_UNVERIFIED", "Ask support to confirm the turnaround and issue a corrected quote.");
  return { pricing: source, lines, products: binding.products, days };
}

export async function getMyManualQuotePreview(
  db: DB,
  actor: Actor,
  selector: { token?: string; quoteId?: string; quoteNo?: string },
) {
  await requireCustomerActive(db, actor);
  const ctx = await loadAuthorizedQuoteContext(db, actor, selector);
  const effStatus = effectiveManualQuoteStatus(ctx.quote.status, ctx.quote.valid_until);
  const snap = ctx.versionRow?.snapshot ?? {};

  const existingClaim = (
    await db.query<Record<string, any>>(
      `SELECT c.id AS claim_id, c.quote_version, c.converted_order_id, c.converted_cart_id,
              c.initial_charge_item_id, c.payment_status, c.paid_at, c.created_at,
              o.public_no AS order_public_no, o.state AS order_state, o.paid_at AS order_paid_at
       FROM structured_manual_quote_claims c
       JOIN orders o ON o.id = c.converted_order_id AND o.org_id = c.org_id
       WHERE c.quote_id = $1 AND c.org_id = $2`,
      [ctx.quote.id, ctx.orgId],
    )
  ).rows[0] ?? null;

  const existingDraftCart = (
    await db.query<{ id: string; group_count: number; updated_at: string }>(
      `SELECT c.id, count(g.id)::int AS group_count, c.updated_at
       FROM commerce_carts c
       JOIN commerce_service_groups g ON g.cart_id = c.id AND g.org_id = c.org_id
       WHERE c.org_id = $1 AND c.status IN ('draft', 'quoted') AND c.converted_order_id IS NULL AND c.source_manual_quote_id IS NULL
       GROUP BY c.id, c.updated_at
       ORDER BY c.updated_at DESC
       LIMIT 1`,
      [ctx.orgId],
    )
  ).rows[0] ?? null;

  let acceptanceBlock: string | null = null;
  if (effStatus === "sent" && !existingClaim) {
    try {
      await requireClearedManualQuotePredecessor(db, ctx.inquiry.id);
      await newClaimSource(db, ctx);
    } catch (e) {
      if (!(e instanceof Problem) || ![manualQuotePredecessorCode, "SITE_NOT_ACCEPTING_ORDERS", "ACCOUNT_SERVICE_RESTRICTED", "QUOTE_SOURCE_UNVERIFIED", "QUOTE_PRODUCT_UNVERIFIED", "QUOTE_TURNAROUND_UNVERIFIED"].includes(e.code)) throw e;
      acceptanceBlock = e.code;
    }
  }
  const channels = await listCustomerPaymentChannels(db);
  let primaryTerms: { primaryTermsId: string | null; termsVersionIds: string[]; snapshot: Array<{ id: string; doc_type: string; version: string }> } | null = null;
  try {
    primaryTerms = await validateAndResolveCheckoutTerms(db);
  } catch {
    primaryTerms = null;
  }

  return {
    quote: {
      id: ctx.quote.id,
      quote_no: ctx.quote.quote_no,
      inquiry_id: ctx.quote.inquiry_id,
      inquiry_public_no: ctx.inquiry.public_no,
      contact_email_masked: ctx.inquiry.contact_email_masked,
      version: ctx.quote.current_version,
      stored_status: ctx.quote.status,
      status: effStatus,
      can_accept: effStatus === "sent" && !existingClaim && !acceptanceBlock,
      acceptance_block: acceptanceBlock,
      can_decline: effStatus === "sent" && !existingClaim,
      currency: String(snap.currency ?? ctx.quote.currency),
      locale: String(snap.locale ?? ctx.quote.locale),
      line_items: Array.isArray(snap.line_items) ? snap.line_items : ctx.quote.line_items,
      subtotal_cents: Number(snap.subtotal_cents ?? ctx.quote.subtotal_cents),
      discount_cents: Number(snap.discount_cents ?? ctx.quote.discount_cents),
      total_cents: Number(snap.total_cents ?? ctx.quote.total_cents),
      scope_summary_en: String(snap.scope_summary_en ?? ctx.quote.scope_summary_en),
      scope_summary_zh: String(snap.scope_summary_zh ?? ctx.quote.scope_summary_zh),
      executable_capabilities: Array.isArray(snap.executable_capabilities)
        ? snap.executable_capabilities
        : ctx.quote.executable_capabilities,
      exclusions_en: String(snap.exclusions_en ?? ctx.quote.exclusions_en),
      exclusions_zh: String(snap.exclusions_zh ?? ctx.quote.exclusions_zh),
      turnaround_business_days:
        (snap.turnaround_business_days as number | null | undefined) ?? ctx.quote.turnaround_business_days,
      terms_conditions_en: String(snap.terms_conditions_en ?? ctx.quote.terms_conditions_en),
      terms_conditions_zh: String(snap.terms_conditions_zh ?? ctx.quote.terms_conditions_zh),
      valid_until: ctx.quote.valid_until,
      sent_at: ctx.quote.sent_at,
      declined_at: ctx.quote.declined_at,
      declined_reason: ctx.quote.declined_reason,
      withdrawn_at: ctx.quote.withdrawn_at,
      snapshot_hash: ctx.versionRow?.snapshot_hash ?? null,
    },
    existing_claim: existingClaim
      ? {
          ...existingClaim,
          payment_page_path: `/orders/${existingClaim.order_public_no}/payment`,
          send_items_path: `/orders/${existingClaim.order_public_no}/send-items`,
        }
      : null,
    existing_draft_cart: existingDraftCart,
    available_channels: channels,
    terms: primaryTerms,
  };
}

export async function executeAcceptManualQuote(
  actor: Actor,
  rawInput: unknown,
  request: { scope: string; key: string },
) {
  const input = acceptManualQuoteSchema.parse(rawInput);
  const orgId = organization(actor);

  const txResult = await transaction(async (db) => {
    await requireCustomerActive(db, actor);
    const initialCtx = await loadAuthorizedQuoteContext(
      db,
      actor,
      { token: input.token, quoteId: input.quote_id },
    );
    await lock(db, `org:${orgId}`);
    await lock(db, `manual_quote:${initialCtx.quote.id}`);
    const ctx = await loadAuthorizedQuoteContext(
      db,
      actor,
      { token: input.token, quoteId: input.quote_id },
      initialCtx.quote,
    );

    const existingClaim = (
      await db.query<{
        id: string;
        org_id: string;
        quote_version: number;
        converted_order_id: string;
        initial_charge_item_id: string;
        payment_status: string;
        order_public_no: string;
        order_state: string;
        paid_at: string | null;
        merchant_instance_id: string | null;
        legal_entity_id: string | null;
        commercial_snapshot: Record<string, any> | null;
      }>(
        `SELECT c.id, c.org_id, c.quote_version, c.converted_order_id, c.initial_charge_item_id,
                c.payment_status, o.public_no AS order_public_no, o.state AS order_state,
                o.paid_at, o.merchant_instance_id, o.legal_entity_id, o.commercial_snapshot
         FROM structured_manual_quote_claims c
         JOIN orders o ON o.id = c.converted_order_id
         WHERE c.quote_id = $1`,
        [ctx.quote.id],
      )
    ).rows[0];

    if (existingClaim) {
      if (existingClaim.org_id !== orgId) {
        throw new Problem(
          "MANUAL_QUOTE_IDENTITY_MISMATCH",
          "This manual quote has already been claimed by another organization.",
          403,
        );
      }
      // The immutable claim, not any newer draft or current catalog, owns
      // this replay. Reject a different requested version before checkout.
      guard(existingClaim.quote_version === input.expected_version, "QUOTE_VERSION_MISMATCH",
        "The requested version does not match the quote accepted for this order.", 409);
      if (existingClaim.payment_status === "cancelled" || existingClaim.order_state === "cancelled") {
        throw new Problem(
          "QUOTE_NOT_ACTIONABLE",
          "The order converted from this quote was cancelled. Request a refreshed manual quote to proceed.",
          409,
        );
      }
      const iq = await one<{ revision: number }>(
        db,
        `SELECT q.revision
         FROM inspection_quotes q
         JOIN charge_items c ON c.inspection_quote_id = q.id
         WHERE c.id = $1`,
        [existingClaim.initial_charge_item_id],
      );
      return {
        alreadyClaimed: true,
        alreadyPaid: Boolean(existingClaim.paid_at),
        claimId: existingClaim.id,
        orderId: existingClaim.converted_order_id,
        orderPublicNo: existingClaim.order_public_no,
        orderState: existingClaim.order_state,
        chargeId: existingClaim.initial_charge_item_id,
        quoteRevision: iq.revision,
        merchantInstanceId: existingClaim.merchant_instance_id,
        legalEntityId: existingClaim.legal_entity_id,
        commercialSnapshot: existingClaim.commercial_snapshot,
        channel: input.channel,
      };
    }

    // Strict lifecycle & state guards (PUB-12)
    const effStatus = effectiveManualQuoteStatus(ctx.quote.status, ctx.quote.valid_until);
    if (effStatus === "superseded") {
      throw new Problem(
        "QUOTE_SUPERSEDED",
        "This manual quote version has been superseded by a newer revision.",
        409,
      );
    }
    if (effStatus === "declined") {
      throw new Problem(
        "QUOTE_DECLINED",
        "This manual quote has been declined and can no longer be accepted.",
        409,
      );
    }
    if (effStatus === "withdrawn") {
      throw new Problem(
        "QUOTE_WITHDRAWN",
        "This manual quote has been withdrawn and can no longer be accepted.",
        409,
      );
    }
    if (effStatus === "expired") {
      throw new Problem(
        "QUOTE_EXPIRED",
        "This manual quote has passed its validity deadline and can no longer be accepted.",
        409,
      );
    }
    guard(
      ctx.quote.status === "sent",
      "QUOTE_NOT_ACTIONABLE",
      `This manual quote is currently '${ctx.quote.status}' and cannot be accepted.`,
      409,
    );
    guard(
      ctx.quote.current_version === input.expected_version,
      "QUOTE_VERSION_MISMATCH",
      `Expected quote version v${input.expected_version}, but current active version is v${ctx.quote.current_version}.`,
      409,
    );
    guard(
      ctx.inquiry.status !== "closed" && ctx.inquiry.status !== "converted",
      "INQUIRY_ALREADY_CONVERTED",
      "This inquiry has already been converted or closed.",
      409,
    );
    guard(
      ctx.versionRow,
      "QUOTE_NOT_ACTIONABLE",
      "Quote version snapshot is missing and cannot be accepted.",
      409,
    );

    // Keep same-quote replay above, then gate every NEW conversion while the
    // inquiry row is locked, before any cart/charge/provider work.
    await requireClearedManualQuotePredecessor(db, ctx.inquiry.id);
    const { pricing, lines: rawLines, products, days } = await newClaimSource(db, ctx);
    const snap = ctx.versionRow.snapshot;
    const currency = String(snap.currency ?? ctx.quote.currency).toUpperCase();
    guard(
      currency === "USD",
      "MANUAL_QUOTE_CURRENCY_UNSUPPORTED",
      `Currency '${currency}' is not enabled for online settlement.`,
      422,
    );
    const totalCents = Number(snap.total_cents ?? ctx.quote.total_cents);
    guard(totalCents > 0, "VALIDATION_FAILED", "Accepted quote total must be positive.", 422);

    // Check existing draft carts to enforce explicit merge/separate choice
    const activeDraftCart = (
      await db.query<{ id: string }>(
        `SELECT c.id
         FROM commerce_carts c
         JOIN commerce_service_groups g ON g.cart_id = c.id AND g.org_id = c.org_id
         WHERE c.org_id = $1 AND c.status IN ('draft', 'quoted') AND c.converted_order_id IS NULL AND c.source_manual_quote_id IS NULL
         GROUP BY c.id
         LIMIT 1`,
        [orgId],
      )
    ).rows[0];

    const cartChoice = input.existing_cart_choice ?? "none";
    if (activeDraftCart && cartChoice === "none") {
      throw new Problem(
        "EXISTING_CART_CHOICE_REQUIRED",
        "You have an active draft cart with pending items. Choose whether to keep it separate or clear it before converting this manual quote.",
        409,
      );
    }
    const termsInfo = await validateAndResolveCheckoutTerms(db, input.terms_version_id, input.terms_version_ids);
    // Existing API clients may omit the array. An explicit version set
    // must match the checkout documents exactly, including non-primary ones.
    if (input.terms_version_ids !== undefined) {
      const ids = new Set(input.terms_version_ids);
      guard(ids.size === input.terms_version_ids.length && ids.size === termsInfo.termsVersionIds.length &&
        termsInfo.termsVersionIds.every(id => ids.has(id)), "TERMS_VERSION_STALE",
        "Review the current terms and accept them again before ordering.", 409);
    }
    if (activeDraftCart && cartChoice === "clear_existing_draft") {
      await db.query(
        `UPDATE commerce_carts SET status = 'abandoned', revision = revision + 1, updated_at = now()
         WHERE org_id = $1 AND status IN ('draft', 'quoted') AND converted_order_id IS NULL AND source_manual_quote_id IS NULL`,
        [orgId],
      );
    }

    const channels = await listCustomerPaymentChannels(db);
    const chosenChannel = channels.find((c) => c.provider_key === input.channel);
    guard(
      chosenChannel && chosenChannel.available,
      "CHANNEL_DISABLED",
      chosenChannel?.unavailable_reason ?? `Payment channel '${input.channel}' is not available.`,
      409,
    );

    const binding = await resolveFrozenMerchantBinding(db, input.channel);
    const publication = binding.environment === "live" && !isDemo()
      ? await requireProductionCommerce(db, pricing.id) : null;
    const pricingSource = {
      book_id: pricing.book_id,
      book_version_id: pricing.id,
      book_version: pricing.version,
      ...(publication ? { production_publication_id: publication.publication_id, sla_version_id: publication.sla_version_id } : {}),
    };
    if (!isDemo() && input.channel === "stripe") {
      const creds = await resolveMerchantStripeCredentials(db, { forNewCheckout: true });
      guard(
        creds.source !== "unavailable" && creds.available && creds.key && creds.mode && binding.source !== "unavailable",
        "MERCHANT_NOT_CONFIGURED",
        creds.reason ?? "No active Stripe merchant credentials are available for checkout.",
        503,
      );
    }

    const reportLocaleSet = input.report_locale_set?.length
      ? [...new Set(input.report_locale_set)]
      : [ctx.quote.locale === "zh-CN" ? ("zh-CN" as const) : ("en-US" as const)];
    const primaryReportLocale = input.primary_report_locale && reportLocaleSet.includes(input.primary_report_locale)
      ? input.primary_report_locale
      : reportLocaleSet[0];

    await idempotent(
      db,
      request.scope,
      request.key,
      {
        quote_id: ctx.quote.id,
        expected_version: input.expected_version,
        channel: input.channel,
        report_locale_set: reportLocaleSet,
        primary_report_locale: primaryReportLocale,
        existing_cart_choice: cartChoice,
      },
      async () => ({ accepted: true }),
    );

    const cartId = uuid();
    await db.query(
      `INSERT INTO commerce_carts (
         id, org_id, created_by, status, source_manual_quote_id, ui_locale_at_creation,
         report_locale_set, primary_report_locale, selected_legal_entity_id,
         selected_merchant_instance_id, terms_version_id, acknowledgements,
         expires_at
       ) VALUES ($1, $2, $3, 'quoted', $4, $5, $6::text[], $7, $8, $9, $10, $11::jsonb, $12::timestamptz)`,
      [
        cartId,
        orgId,
        actor.id,
        ctx.quote.id,
        ctx.quote.locale === "zh-CN" ? "zh-CN" : "en-US",
        reportLocaleSet,
        primaryReportLocale,
        binding.legalEntityId,
        binding.merchantInstanceId,
        termsInfo.primaryTermsId,
        JSON.stringify(input.acknowledgements),
        ctx.versionRow.valid_until,
      ],
    );

    const groupAllocBase = rawLines.map((li) => Math.max(0, Number(li.amount_cents ?? 0)));
    const allocatedPerGroup = allocateProportionallyCents(groupAllocBase, totalCents);

    const createdGroups: Array<{
      id: string;
      catalog_product_type_id: string;
      service_type: "inspection" | "compare" | "reference_match";
      group_label: string;
      qty: number;
      line_code: string;
      source_service_type: string;
      fulfillment_checks?: SpecialInspectionCheck[];
      allocated_cents: number;
    }> = [];

    for (let i = 0; i < rawLines.length; i++) {
      const li = rawLines[i];
      const rawSvcType = String(li.service_type);
      const { product_id: ptId, product_code, service_type: canonicalSvcType } = products[i];

      const grpId = uuid();
      const qty = Math.max(1, Number(li.quantity ?? 1));
      const label = String(li.label_en || li.label_zh || li.code || `Manual Group ${i + 1}`).slice(0, 160);
      await db.query(
        `INSERT INTO commerce_service_groups (
           id, cart_id, org_id, service_type, group_label, catalog_product_type_id,
           structure_answers, expected_inbound_qty, purchased_base_inspection_qty,
           is_full_batch_inbound, pricing_book_version_id, quoted_total_cents, currency,
           preset, manual_quote_required, manual_quote_reasons, measurement_spec_mode
         ) VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb, $8, $8, false, $11, $9, 'USD', 'custom', true, $10::jsonb, 'record_actual_only')`,
        [
          grpId,
          cartId,
          orgId,
          canonicalSvcType,
          label,
          ptId,
          JSON.stringify({
            manual_quote_id: ctx.quote.id,
            manual_quote_no: ctx.quote.quote_no,
            manual_quote_version: ctx.quote.current_version,
            manual_quote_line_code: String(li.code ?? `MQ-${i + 1}`),
            source_service_type: rawSvcType,
            product_type_code: product_code,
            manual_quote_group_id: li.group_id ?? null,
            unit_cents: Number(li.unit_cents ?? 0),
            amount_cents: Number(li.amount_cents ?? 0),
          }),
          qty,
          allocatedPerGroup[i],
          JSON.stringify([`Structured Manual Quote ${ctx.quote.quote_no} v${ctx.quote.current_version}`]),
          pricing.id,
        ],
      );
      createdGroups.push({
        id: grpId,
        catalog_product_type_id: ptId,
        service_type: canonicalSvcType,
        group_label: label,
        qty,
        line_code: String(li.code ?? `MQ-${i + 1}`),
        source_service_type: rawSvcType,
        ...(li.fulfillment_checks ? {fulfillment_checks:z.array(specialInspectionCheckSchema).min(1).max(20).parse(li.fulfillment_checks)} : {}),
        allocated_cents: allocatedPerGroup[i],
      });
    }

    const allocationPlan = createdGroups.map((g, i) => ({
      allocation_key: `smq_group:${g.id}`,
      allocation_kind: "service_group",
      service_group_id: g.id,
      allocated_cents: g.allocated_cents,
      snapshot_index: i,
    }));

    const lockedStoragePolicySnapshot = await buildLockedOrderStoragePolicySnapshot(db, null);

    const commercialSnapshot = {
      source: "structured_manual_quote" as const,
      ...pricingSource,
      manual_quote_id: ctx.quote.id,
      manual_quote_no: ctx.quote.quote_no,
      manual_quote_version: ctx.quote.current_version,
      manual_quote_snapshot_hash: ctx.versionRow.snapshot_hash,
      inquiry_id: ctx.inquiry.id,
      inquiry_public_no: ctx.inquiry.public_no,
      cart_id: cartId,
      frozen_at: new Date().toISOString(),
      quote_expires_at: ctx.versionRow.valid_until,
      currency: "USD",
      subtotal_cents: Number(snap.subtotal_cents ?? ctx.quote.subtotal_cents),
      discount_cents: Number(snap.discount_cents ?? ctx.quote.discount_cents),
      total_cents: totalCents,
      scope_summary_en: ctx.quote.scope_summary_en,
      scope_summary_zh: ctx.quote.scope_summary_zh,
      report_locale_set: reportLocaleSet,
      primary_report_locale: primaryReportLocale,
      terms_version_id: termsInfo.primaryTermsId,
      terms_version_ids: termsInfo.termsVersionIds,
      terms_snapshot: termsInfo.snapshot,
      acknowledgements: input.acknowledgements,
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
      groups: createdGroups,
    };

    let createdOrder: { id: string; public_no: string } | null = null;
    for (let attemptIdx = 0; attemptIdx < 10; attemptIdx++) {
      const ins = await db.query<{ id: string; public_no: string }>(
        `INSERT INTO orders (
           id, public_no, org_id, created_by, state, customer_notes, is_test,
           price_cents, currency, commerce_cart_id, legal_entity_id, merchant_instance_id,
           commercial_snapshot, structured_manual_quote_id, structured_manual_quote_version
         ) VALUES ($1, $2, $3, $4, 'awaiting_payment', $5, $6, $7, 'USD', $8, $9, $10, $11::jsonb, $12, $13)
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
          ctx.quote.id,
          ctx.quote.current_version,
        ],
      );
      if (ins.rows[0]) {
        createdOrder = ins.rows[0];
        break;
      }
    }
    guard(createdOrder, "ORDER_CODE_EXHAUSTED", "Could not allocate a unique order number.", 503);

    const quoteLinesSnapshot: Array<Record<string, any>> = [];
    for (let i = 0; i < createdGroups.length; i++) {
      const g = createdGroups[i];
      const tpl = products[i];
      const draftItems = Array.from({ length: g.qty }, (_, idx) => ({
        position: idx + 1,
        sample_code: `G${i + 1}-P${String(idx + 1).padStart(2, "0")}`,
        service_group_id: g.id,
        name: g.group_label,
        manual_quote_line_code: g.line_code,
      }));
      const insertedLine = await one<{ id: string }>(
        db,
        `INSERT INTO order_lines (
           order_id, org_id, offer_id, category_id, template_version_id,
           quantity, options, attributes, draft_items
         ) VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb, $8::jsonb, $9::jsonb)
         RETURNING id`,
        [
          createdOrder.id,
          orgId,
          tpl.offer_id,
          tpl.category_id,
          tpl.template_version_id,
          g.qty,
          JSON.stringify({ service_group_id: g.id, manual_quote_id: ctx.quote.id }),
          JSON.stringify({
            service_group_id: g.id,
            group_label: g.group_label,
            expected_inbound_qty: g.qty,
            purchased_base_inspection_qty: g.qty,
            manual_quote_line_code: g.line_code,
            source_service_type: g.source_service_type,
            product_type_code: tpl.product_code,
            manual_quote_group_id: rawLines[i].group_id ?? null,
            ...(g.fulfillment_checks ? {special_inspection_checks:g.fulfillment_checks} : {}),
          }),
          JSON.stringify(draftItems),
        ],
      );
      quoteLinesSnapshot.push({
        order_line_id: insertedLine.id,
        offer_id: tpl.offer_id,
        template_version_id: tpl.template_version_id,
        quantity: g.qty,
        business_days: days,
        service_code: tpl.service_type,
        service_group_id: g.id,
        amount_cents: g.allocated_cents,
      });
    }

    await db.query(
      `UPDATE commerce_service_groups SET converted_order_id = $2, updated_at = now()
       WHERE cart_id = $1 AND org_id = $3`,
      [cartId, createdOrder.id, orgId],
    );

    const insQuote = await one<{ id: string; revision: number; expires_at: string }>(
      db,
      `INSERT INTO inspection_quotes (order_id, revision, line_snapshot, terms_snapshot, amount_cents, currency, expires_at, accepted_at)
       VALUES ($1, 1, $2::jsonb, $3::jsonb, $4, 'USD', $5::timestamptz, now())
       RETURNING id, revision, expires_at`,
      [
        createdOrder.id,
        JSON.stringify(quoteLinesSnapshot),
        JSON.stringify({
          terms: termsInfo.termsVersionIds,
          commerce_cart_id: cartId,
          ...pricingSource,
          structured_manual_quote_id: ctx.quote.id,
          structured_manual_quote_version: ctx.quote.current_version,
        }),
        totalCents,
        ctx.versionRow.valid_until,
      ],
    );

    await db.query(
      `INSERT INTO consents (id, order_id, user_id, terms_version_ids, acknowledgements)
       VALUES ($1, $2, $3, $4, $5::jsonb)`,
      [uuid(), createdOrder.id, actor.id, termsInfo.termsVersionIds, JSON.stringify(input.acknowledgements)],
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
        insQuote.id,
        totalCents,
        binding.legalEntityId,
        binding.merchantInstanceId,
        JSON.stringify({
          channel: input.channel,
          source: "structured_manual_quote",
          order_id: createdOrder.id,
          commerce_cart_id: cartId,
          ...pricingSource,
          structured_manual_quote_id: ctx.quote.id,
          structured_manual_quote_version: ctx.quote.current_version,
          quote_revision: insQuote.revision,
          report_locale_set: reportLocaleSet,
          primary_report_locale: primaryReportLocale,
          merchant_instance_id: binding.merchantInstanceId,
          legal_entity_id: binding.legalEntityId,
          allocation_plan: allocationPlan,
        }),
      ],
    );

    await db.query(`UPDATE orders SET submission_snapshot = $2::jsonb WHERE id = $1`, [
      createdOrder.id,
      JSON.stringify({
        quote_id: insQuote.id,
        lines: quoteLinesSnapshot,
        terms: termsInfo.termsVersionIds,
        report_locale_set: reportLocaleSet,
        primary_report_locale: primaryReportLocale,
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
          reportLocaleSet,
          primaryReportLocale,
          totalCents,
          JSON.stringify(commercialSnapshot),
          actor.id,
        ],
      );
    }

    await db.query(
      `UPDATE commerce_carts
       SET converted_order_id = $2, active_charge_item_id = $3,
           frozen_quote_snapshot = $4::jsonb, frozen_at = now(), updated_at = now()
       WHERE id = $1 AND org_id = $5`,
      [cartId, createdOrder.id, charge.id, JSON.stringify(commercialSnapshot), orgId],
    );

    const claimId = uuid();
    await db.query(
      `INSERT INTO structured_manual_quote_claims (
         id, quote_id, quote_version_id, quote_version, inquiry_id, org_id,
         claimed_by_user_id, verified_email_hash, claim_channel, existing_cart_choice,
         converted_cart_id, converted_order_id, inspection_quote_id, initial_charge_item_id,
         terms_version_id, accepted_snapshot_hash, accepted_scope_snapshot,
         report_locale_set, primary_report_locale, payment_status, idempotency_key
       ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17::jsonb, $18::text[], $19, 'awaiting_payment', $20)`,
      [
        claimId,
        ctx.quote.id,
        ctx.versionRow.id,
        ctx.quote.current_version,
        ctx.inquiry.id,
        orgId,
        actor.id,
        ctx.matchedEmailHash,
        input.token ? "token_link" : "workspace_inbox",
        cartChoice,
        cartId,
        createdOrder.id,
        insQuote.id,
        charge.id,
        termsInfo.primaryTermsId,
        ctx.versionRow.snapshot_hash,
        JSON.stringify(ctx.versionRow.snapshot),
        reportLocaleSet,
        primaryReportLocale,
        request.key,
      ],
    );

    await db.query(
      `UPDATE structured_manual_quotes
       SET status = 'claimed',
           org_id = COALESCE(org_id, $2),
           claimed_by_user_id = $3,
           claimed_at = now(),
           converted_order_id = $4,
           converted_cart_id = $5,
           revision = revision + 1,
           updated_at = now()
       WHERE id = $1`,
      [ctx.quote.id, orgId, actor.id, createdOrder.id, cartId],
    );

    await db.query(
      `UPDATE inquiry_requests
       SET status = 'accepted',
           org_id = COALESCE(org_id, $2),
           submitter_user_id = COALESCE(submitter_user_id, $3),
           verification_status = 'authenticated_customer',
           revision = revision + 1,
           updated_at = now()
       WHERE id = $1`,
      [ctx.inquiry.id, orgId, actor.id],
    );

    await db.query(
      `INSERT INTO ticket_events (id, ticket_id, actor_type, actor_id, kind, body, media_ids, original_locale)
       VALUES ($1, $2, 'customer', $3, 'message', $4, '{}', 'en-US')`,
      [
        uuid(),
        ctx.quote.ticket_id,
        actor.id,
        `Customer verified identity and accepted manual quote ${ctx.quote.quote_no} v${ctx.quote.current_version}; created order ${createdOrder.public_no} (awaiting payment).`,
      ],
    );

    await audit(db, actor, "manual_quote.accepted_and_claimed", "structured_manual_quote_claims", claimId, {
      quote_id: ctx.quote.id,
      quote_no: ctx.quote.quote_no,
      version: ctx.quote.current_version,
      order_id: createdOrder.id,
      order_public_no: createdOrder.public_no,
      charge_item_id: charge.id,
      merchant_instance_id: binding.merchantInstanceId,
      total_cents: totalCents,
    });

    return {
      alreadyClaimed: false,
      alreadyPaid: false,
      claimId,
      orderId: createdOrder.id,
      orderPublicNo: createdOrder.public_no,
      orderState: "awaiting_payment",
      chargeId: charge.id,
      quoteRevision: insQuote.revision,
      merchantInstanceId: binding.merchantInstanceId,
      legalEntityId: binding.legalEntityId,
      commercialSnapshot,
      channel: input.channel,
    };
  });

  if (txResult.alreadyPaid) {
    return {
      already_claimed: true,
      state: "paid" as const,
      claim_id: txResult.claimId,
      order_id: txResult.orderId,
      order_public_no: txResult.orderPublicNo,
      charge_item_id: txResult.chargeId,
      merchant_instance_id: txResult.merchantInstanceId,
      legal_entity_id: txResult.legalEntityId,
      commercial_snapshot: txResult.commercialSnapshot,
      payment_page_path: `/orders/${txResult.orderPublicNo}/payment`,
      send_items_path: `/orders/${txResult.orderPublicNo}/send-items`,
    };
  }

  let checkoutAttempt: Record<string, any> | null = null;
  if (input.initiate_payment !== false && txResult.channel === "stripe") {
    checkoutAttempt = await checkout(actor, txResult.chargeId, txResult.quoteRevision, {
      scope: request.scope,
      key: `${request.key}:checkout`,
    });
  }

  return {
    already_claimed: txResult.alreadyClaimed,
    state: checkoutAttempt ? (checkoutAttempt.state ?? "requires_payment") : "awaiting_payment",
    claim_id: txResult.claimId,
    order_id: txResult.orderId,
    order_public_no: txResult.orderPublicNo,
    charge_item_id: txResult.chargeId,
    quote_revision: txResult.quoteRevision,
    ...(checkoutAttempt?.attempt_id ? { attempt_id: checkoutAttempt.attempt_id } : {}),
    ...(checkoutAttempt?.checkout_url ? { checkout_url: checkoutAttempt.checkout_url } : {}),
    merchant_instance_id: txResult.merchantInstanceId,
    legal_entity_id: txResult.legalEntityId,
    commercial_snapshot: txResult.commercialSnapshot,
    payment_page_path: `/orders/${txResult.orderPublicNo}/payment`,
    send_items_path: `/orders/${txResult.orderPublicNo}/send-items`,
  };
}

export async function declineMyManualQuote(db: DB, actor: Actor, quoteId: string, rawInput: unknown) {
  await requireCustomerActive(db, actor);
  const input = declineMyManualQuoteSchema.parse(rawInput);
  const orgId = organization(actor);
  await lock(db, `org:${orgId}`);
  await lock(db, `manual_quote:${quoteId}`);
  const initialCtx = await loadAuthorizedQuoteContext(db, actor, { quoteId });
  const ctx = await loadAuthorizedQuoteContext(db, actor, { quoteId }, initialCtx.quote);

  const eff = effectiveManualQuoteStatus(ctx.quote.status, ctx.quote.valid_until);
  if (eff === "expired") {
    throw new Problem("QUOTE_EXPIRED", "This quote has expired and can no longer be declined.", 409);
  }
  guard(eff === "sent", "QUOTE_NOT_ACTIONABLE", `This quote is currently '${eff}' and cannot be declined.`, 409);

  await db.query(
    `UPDATE structured_manual_quotes
     SET status = 'declined', declined_at = now(), declined_reason = $2,
         org_id = COALESCE(org_id, $3), revision = revision + 1, updated_at = now()
     WHERE id = $1`,
    [ctx.quote.id, input.reason, ctx.orgId],
  );
  await db.query(
    `UPDATE inquiry_requests SET status = 'declined', revision = revision + 1, updated_at = now() WHERE id = $1`,
    [ctx.inquiry.id],
  );
  await db.query(
    `INSERT INTO ticket_events (id, ticket_id, actor_type, actor_id, kind, body, media_ids, original_locale)
     VALUES ($1, $2, 'customer', $3, 'message', $4, '{}', 'en-US')`,
    [uuid(), ctx.quote.ticket_id, actor.id, `Customer declined manual quote ${ctx.quote.quote_no}. Reason: ${input.reason}`],
  );
  const staffRecipients = await supportQueueRecipients(db, null);
  if (staffRecipients.length > 0) {
    await emitCommunicationEvent(db, {
      sourceKind: "auto_event",
      eventType: "ticket.customer_replied",
      entityType: "tickets",
      entityId: ctx.quote.ticket_id,
      dedupeKey: `manual_quote.customer_declined:${ctx.quote.id}`,
      metadata: {
        ticket_id: ctx.quote.ticket_id,
        inquiry_id: ctx.inquiry.id,
        quote_no: ctx.quote.quote_no,
        action: "customer_declined_manual_quote",
      },
      createdBy: actor.id,
      channels: ["in_app"],
      recipients: staffRecipients,
    });
  }
  await audit(db, actor, "manual_quote.declined_by_customer", "structured_manual_quotes", ctx.quote.id, {
    reason: input.reason,
  });
  return { quote_id: ctx.quote.id, status: "declined" as const, declined_reason: input.reason };
}
