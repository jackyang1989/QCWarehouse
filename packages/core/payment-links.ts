import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { z } from "zod";
import { pool, transaction, type DB } from "../db";
import { appOrigin } from "./auth";
import { audit, code, guard, hash, lock, one, organization, uuid, type Actor } from "./common";
import { emitCommunicationEvent } from "./communications";
import { stripeSettingsFromDb } from "./integrations";
import { requireStaffPermission } from "./rbac-admin";
import { canonicalJson } from "./report-facts";
import { hasUnresolvedSecondaryCheckout, initiateSecondaryStatementCheckout, invalidatePaymentLinksAndRemindersForStatement, secondaryPaymentReviewIds } from "./unified-receivables";

export const PAYMENT_LINK_TOKEN_PATTERN = /^[A-Za-z0-9_-]{32,128}$/;

const PUBLIC_VIEW_RATE_LIMIT_MAX = 30;
const PUBLIC_CHECKOUT_RATE_LIMIT_MAX = 10;
const PUBLIC_VIEW_TOKEN_RATE_LIMIT_MAX = 120;
const PUBLIC_CHECKOUT_TOKEN_RATE_LIMIT_MAX = 20;
const RATE_LIMIT_WINDOW_MINUTES = 5;

export const issuePaymentLinkSchema = z.object({
  purpose: z.enum(["statement_checkout", "quote_payment"]).default("statement_checkout"),
  expires_in_hours: z.number().int().min(1).max(720).default(72),
  issued_via: z.enum(["customer_portal", "staff_billing", "email_reminder", "system_outbox"]).optional(),
});

export const revokePaymentLinkSchema = z.object({
  reason: z.string().trim().min(2).max(300).default("Revoked by authorized user"),
});

export const publicCheckoutSchema = z.object({
  provider: z.enum(["stripe"]).default("stripe"),
  payer_email: z.string().trim().email().max(254).optional(),
});

export const scheduleReminderSchema = z.object({
  stages: z
    .array(
      z.object({
        stage_code: z.string().trim().min(2).max(64),
        delay_hours: z.number().min(0).max(720).default(0),
      }),
    )
    .min(1)
    .max(10)
    .default([
      { stage_code: "immediate", delay_hours: 0 },
      { stage_code: "after_24h", delay_hours: 24 },
      { stage_code: "after_72h", delay_hours: 72 },
    ]),
});

export type PaymentLinkEffectiveStatus =
  | "payable"
  | "paid"
  | "expired"
  | "revoked"
  | "superseded"
  | "canceled"
  | "quote_expired"
  | "in_dispute";

type PaymentLinkDbRow = {
  id: string;
  link_code: string;
  org_id: string;
  statement_id: string;
  statement_version: number;
  purpose: "statement_checkout" | "quote_payment";
  token_hash: string;
  token_prefix: string;
  token_hmac: string;
  state: "active" | "revoked" | "superseded" | "expired" | "paid";
  expires_at: Date;
  issued_by: string | null;
  issued_via: string;
  revoked_at: Date | null;
  revoke_reason: string | null;
  paid_at: Date | null;
  created_at: Date;
};

function paymentLinkHmacSecret(): string {
  const s =
    process.env.PAYMENT_LINK_SECRET ||
    process.env.APP_SECRET ||
    process.env.AUTH_SECRET ||
    process.env.SESSION_SECRET;
  if (s && s.trim().length >= 16) return s.trim();
  if (process.env.NODE_ENV === "production") {
    throw new Error("PAYMENT_LINK_SECRET or APP_SECRET must be configured in production.");
  }
  return "qcw-dev-payment-link-hmac-key-v1";
}

export function computePaymentLinkHmac(fields: {
  id: string;
  statement_id: string;
  statement_version: number;
  org_id: string;
  purpose: string;
  expires_at: Date | string;
}): string {
  const iso = new Date(fields.expires_at).toISOString();
  const payload = `${fields.id}|${fields.statement_id}|${fields.statement_version}|${fields.org_id}|${fields.purpose}|${iso}`;
  return createHmac("sha256", paymentLinkHmacSecret()).update(payload).digest("hex");
}

function verifyPaymentLinkHmac(row: PaymentLinkDbRow): boolean {
  const expected = computePaymentLinkHmac(row);
  if (!/^[a-f0-9]{64}$/.test(row.token_hmac)) return false;
  return timingSafeEqual(Buffer.from(row.token_hmac, "hex"), Buffer.from(expected, "hex"));
}

type PublicAccessLogEntry = {
  tokenHashPrefix: string;
  paymentLinkId: string | null;
  clientKeyHash: string;
  action: "view" | "checkout" | "rate_limited";
  outcome: string;
};

function setPendingPublicAccessLog(
  ref: { entry: PublicAccessLogEntry | null } | undefined,
  tokenHashPrefix: string,
  paymentLinkId: string | null,
  clientKeyHash: string,
  action: "view" | "checkout" | "rate_limited",
  outcome: string,
) {
  if (ref) {
    ref.entry = { tokenHashPrefix, paymentLinkId, clientKeyHash, action, outcome };
  }
}

async function flushPendingPublicAccessLog(entry: PublicAccessLogEntry | null) {
  if (!entry) return;
  const safePrefix = entry.tokenHashPrefix.length >= 6 ? entry.tokenHashPrefix.slice(0, 16) : "invalid";
  await pool
    .query(
      `INSERT INTO public_payment_link_access_log (token_hash_prefix, payment_link_id, client_key_hash, action, outcome)
       VALUES ($1, $2, $3, $4, $5)`,
      [safePrefix, entry.paymentLinkId, entry.clientKeyHash, entry.action, entry.outcome],
    )
    .catch(() => {});
}

async function enforcePublicPaymentLinkRateLimit(
  db: DB,
  clientKeyHash: string,
  action: "view" | "checkout",
  tokenHashPrefix: string,
  paymentLinkId: string | null,
  pendingLogRef?: { entry: PublicAccessLogEntry | null },
) {
  const maxAllowed = action === "view" ? PUBLIC_VIEW_RATE_LIMIT_MAX : PUBLIC_CHECKOUT_RATE_LIMIT_MAX;
  const maxTokenAllowed = action === "view" ? PUBLIC_VIEW_TOKEN_RATE_LIMIT_MAX : PUBLIC_CHECKOUT_TOKEN_RATE_LIMIT_MAX;
  const recentCount =
    (
      await db.query<{ c: number }>(
        `SELECT count(*)::int AS c
         FROM public_payment_link_access_log
         WHERE client_key_hash = $1
           AND action = $2
           AND created_at > now() - make_interval(mins => $3)`,
        [clientKeyHash, action, RATE_LIMIT_WINDOW_MINUTES],
      )
    ).rows[0]?.c ?? 0;

  if (recentCount >= maxAllowed) {
    setPendingPublicAccessLog(pendingLogRef, tokenHashPrefix, paymentLinkId, clientKeyHash, "rate_limited", `rate_limited_${action}`);
    guard(false, "RATE_LIMITED", "Too many payment link requests. Wait a few minutes and retry.", 429);
  }

  if (tokenHashPrefix !== "invalid") {
    const tokenCount =
      (
        await db.query<{ c: number }>(
          `SELECT count(*)::int AS c
           FROM public_payment_link_access_log
           WHERE token_hash_prefix = $1
             AND action = $2
             AND created_at > now() - make_interval(mins => $3)`,
          [tokenHashPrefix, action, RATE_LIMIT_WINDOW_MINUTES],
        )
      ).rows[0]?.c ?? 0;

    if (tokenCount >= maxTokenAllowed) {
      setPendingPublicAccessLog(pendingLogRef, tokenHashPrefix, paymentLinkId, clientKeyHash, "rate_limited", `rate_limited_token_${action}`);
      guard(false, "RATE_LIMITED", "Too many payment link requests for this link. Wait a few minutes and retry.", 429);
    }
  }
}

function sanitizeCoarseDestinationCity(raw: unknown): string | null {
  if (!raw || typeof raw !== "object") return null;
  const obj = raw as Record<string, unknown>;
  const city =
    typeof obj.city === "string"
      ? obj.city.trim()
      : typeof obj.city_name === "string"
        ? obj.city_name.trim()
        : typeof obj.destination_city === "string"
          ? obj.destination_city.trim()
          : "";
  const country =
    typeof obj.country_code === "string"
      ? obj.country_code.trim().toUpperCase()
      : typeof obj.country === "string"
        ? obj.country.trim()
        : "";
  if (city && country) return `${city.slice(0, 64)}, ${country.slice(0, 32)}`;
  if (city) return city.slice(0, 64);
  if (country) return country.slice(0, 32);
  return null;
}

// Authorization precedes lookup. Take the same organization -> statement
// locks as checkout and settlement and then re-read the bound statement.
async function lockedBillingStatement(db:DB, actor:Actor, statementId:string) {
  const orgScope=actor.kind==="staff" ? null : organization(actor);
  const pre=await db.query<{org_id:string}>(`SELECT org_id FROM billing_statements
    WHERE id=$1 AND ($2::uuid IS NULL OR org_id=$2)`,[statementId,orgScope]);
  const org=pre.rows[0]?.org_id;
  guard(org,"NOT_FOUND","Billing statement not found.",404);
  await lock(db,"org:"+org);
  return one<{id:string;statement_no:string;org_id:string;currency:string;state:string;expires_at:Date}>(db,
    `SELECT id,statement_no,org_id,currency,state,expires_at FROM billing_statements
     WHERE id=$1 AND org_id=$2 FOR UPDATE`,[statementId,org]);
}

async function requireNoBillingReview(db:DB, statement:{org_id:string;id:string}) {
  guard(!await hasUnresolvedSecondaryCheckout(db,statement.org_id,statement.id),
    "CHECKOUT_UNAVAILABLE","Confirm the previous checkout with the original merchant before paying.",409);
}

export async function issueSignedPaymentLink(
  db: DB,
  actor: Actor,
  statementId: string,
  rawInput: unknown,
) {
  const input = issuePaymentLinkSchema.parse(rawInput ?? {});
  const isStaff = actor.kind === "staff";
  if (isStaff) {
    await requireStaffPermission(db, actor, "billing.obligations_manage");
  } else {
    guard(actor.kind === "customer", "FORBIDDEN", "Sign in to issue a payment link.", 403);
  }

  const st=await lockedBillingStatement(db,actor,statementId);
  guard(st.state === "open", "STATEMENT_NOT_PAYABLE", `Statement '${st.statement_no}' is in state '${st.state}'.`, 409);
  guard(st.expires_at.getTime() > Date.now(), "STATEMENT_EXPIRED", "Statement has expired; request a new statement.", 409);
  await requireNoBillingReview(db,st);

  const obMeta = (
    await db.query<{ id: string; quote_expires_at: Date | null }>(
      `SELECT o.id, o.quote_expires_at
       FROM billing_statement_items bsi
       JOIN receivable_obligations o ON o.id = bsi.obligation_id
       WHERE bsi.statement_id = $1 AND bsi.is_active = true`,
      [st.id],
    )
  ).rows;
  guard(obMeta.length > 0, "STATEMENT_NOT_PAYABLE", "Statement has no active billable items.", 409);
  for (const row of obMeta) {
    if (row.quote_expires_at && row.quote_expires_at.getTime() <= Date.now()) {
      guard(false, "QUOTE_EXPIRED", "An underlying quote in this statement has expired; request a fresh quote.", 409);
    }
  }

  const requestedExpiryMs = Date.now() + input.expires_in_hours * 3_600_000;
  const boundTimestamps = [
    requestedExpiryMs,
    st.expires_at.getTime(),
    ...obMeta.filter((r) => r.quote_expires_at).map((r) => r.quote_expires_at!.getTime()),
  ];
  const finalExpiresAt = new Date(Math.min(...boundTimestamps));
  guard(finalExpiresAt.getTime() > Date.now(), "STATEMENT_EXPIRED", "Statement or quote window has expired.", 409);

  const linkId = uuid();
  const linkCode = code("PAYLNK-");
  const rawToken = randomBytes(32).toString("base64url");
  const tokenHash = hash(rawToken);
  const tokenPrefix = tokenHash.slice(0, 8);
  const issuedVia = input.issued_via ?? (isStaff ? "staff_billing" : "customer_portal");

  const nextVersion =
    (
      await db.query<{ next_v: number }>(
        `SELECT COALESCE(MAX(statement_version), 0)::int + 1 AS next_v
         FROM billing_payment_links
         WHERE statement_id = $1`,
        [st.id],
      )
    ).rows[0]?.next_v ?? 1;

  // Insert placeholder-safe superseding after clearing previous active link
  const prevActive = (
    await db.query<{ id: string }>(
      `SELECT id FROM billing_payment_links WHERE statement_id = $1 AND state = 'active' FOR UPDATE`,
      [st.id],
    )
  ).rows;

  const tokenHmac = computePaymentLinkHmac({
    id: linkId,
    statement_id: st.id,
    statement_version: nextVersion,
    org_id: st.org_id,
    purpose: input.purpose,
    expires_at: finalExpiresAt,
  });

  if (prevActive.length > 0) {
    await db.query(
      `UPDATE billing_payment_links
       SET state = 'superseded', revoke_reason = COALESCE(revoke_reason, 'superseded_by_new_link'), updated_at = now()
       WHERE statement_id = $1 AND state = 'active'`,
      [st.id],
    );
  }

  const inserted = await one<PaymentLinkDbRow>(
    db,
    `INSERT INTO billing_payment_links (
       id, link_code, org_id, statement_id, statement_version, purpose,
       token_hash, token_prefix, token_hmac, state, expires_at, issued_by, issued_via
     ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,'active',$10,$11,$12)
     RETURNING id, link_code, org_id, statement_id, statement_version, purpose,
               token_prefix, state, expires_at, issued_by, issued_via,
               revoked_at, revoke_reason, paid_at, created_at`,
    [
      linkId,
      linkCode,
      st.org_id,
      st.id,
      nextVersion,
      input.purpose,
      tokenHash,
      tokenPrefix,
      tokenHmac,
      finalExpiresAt.toISOString(),
      actor.id,
      issuedVia,
    ],
  );

  if (prevActive.length > 0) {
    await db.query(
      `UPDATE billing_payment_links
       SET superseded_by_link_id = $1
       WHERE id = ANY($2::uuid[])`,
      [linkId, prevActive.map((p) => p.id)],
    );
  }

  await audit(db, actor, "issue_signed_payment_link", "billing_payment_link", linkId, {
    link_code: linkCode,
    statement_id: st.id,
    statement_no: st.statement_no,
    statement_version: nextVersion,
    purpose: input.purpose,
    expires_at: finalExpiresAt.toISOString(),
    issued_via: issuedVia,
  });

  return {
    link: inserted,
    // Raw token returned ONLY once on issuance and never stored in DB/logs
    payment_url: `${appOrigin()}/pay/${rawToken}`,
  };
}

export async function listStatementPaymentLinks(db: DB, actor: Actor, statementId: string) {
  const isStaff = actor.kind === "staff";
  if (isStaff) {
    await requireStaffPermission(db, actor, "billing.obligations_manage");
  } else {
    guard(actor.kind === "customer", "FORBIDDEN", "Authentication required.", 403);
  }

  const st = (
    await db.query<{ id: string }>(
      isStaff
        ? `SELECT id FROM billing_statements WHERE id = $1`
        : `SELECT id FROM billing_statements WHERE id = $1 AND org_id = $2`,
      isStaff ? [statementId] : [statementId, organization(actor)!],
    )
  ).rows[0];
  guard(st, "NOT_FOUND", `Billing statement '${statementId}' not found.`, 404);

  const rows = (
    await db.query(
      `SELECT id, link_code, org_id, statement_id, statement_version, purpose,
              token_prefix, state, expires_at, issued_by, issued_via,
              revoked_at, revoke_reason, superseded_by_link_id, paid_at, paid_intent_id, created_at
       FROM billing_payment_links
       WHERE statement_id = $1
       ORDER BY statement_version DESC, created_at DESC`,
      [st.id],
    )
  ).rows;
  return { links: rows };
}

export async function revokeSignedPaymentLink(db: DB, actor: Actor, linkId: string, rawInput: unknown) {
  const input = revokePaymentLinkSchema.parse(rawInput ?? {});
  const isStaff = actor.kind === "staff";
  if (isStaff) {
    await requireStaffPermission(db, actor, "billing.obligations_manage");
  } else {
    guard(actor.kind === "customer", "FORBIDDEN", "Authentication required.", 403);
  }

  const row = (
    await db.query<PaymentLinkDbRow>(
      isStaff
        ? `SELECT * FROM billing_payment_links WHERE id = $1 FOR UPDATE`
        : `SELECT * FROM billing_payment_links WHERE id = $1 AND org_id = $2 FOR UPDATE`,
      isStaff ? [linkId] : [linkId, organization(actor)!],
    )
  ).rows[0];
  guard(row, "NOT_FOUND", `Payment link '${linkId}' not found.`, 404);
  guard(row.state === "active", "PAYMENT_LINK_NOT_PAYABLE", `Cannot revoke link in '${row.state}' state.`, 409);

  const updated = await one(
    db,
    `UPDATE billing_payment_links
     SET state = 'revoked', revoked_at = now(), revoked_by = $2, revoke_reason = $3, updated_at = now()
     WHERE id = $1
     RETURNING id, link_code, statement_id, statement_version, state, revoked_at, revoke_reason`,
    [row.id, actor.id, input.reason],
  );
  await audit(db, actor, "revoke_signed_payment_link", "billing_payment_link", row.id, {
    link_code: row.link_code,
    statement_id: row.statement_id,
    reason: input.reason,
  });
  return { link: updated };
}

async function resolvePublicPaymentLinkContext(
  db: DB,
  rawToken: string,
  auditMeta?: { clientKeyHash: string; action: "view" | "checkout"; tokenPrefix: string; pendingLogRef?: { entry: PublicAccessLogEntry | null } },
) {
  if (!PAYMENT_LINK_TOKEN_PATTERN.test(rawToken)) {
    if (auditMeta) setPendingPublicAccessLog(auditMeta.pendingLogRef, auditMeta.tokenPrefix, null, auditMeta.clientKeyHash, auditMeta.action, "malformed_token");
    guard(false, "NOT_FOUND", "Payment link not found.", 404);
  }
  const tokenHash = hash(rawToken);
  const link = (
    await db.query<PaymentLinkDbRow>(
      `SELECT * FROM billing_payment_links WHERE token_hash = $1`,
      [tokenHash],
    )
  ).rows[0];
  if (!link) {
    if (auditMeta) setPendingPublicAccessLog(auditMeta.pendingLogRef, auditMeta.tokenPrefix, null, auditMeta.clientKeyHash, auditMeta.action, "not_found");
    guard(false, "NOT_FOUND", "Payment link not found or invalid.", 404);
  }
  if (!verifyPaymentLinkHmac(link)) {
    if (auditMeta) setPendingPublicAccessLog(auditMeta.pendingLogRef, link.token_prefix, link.id, auditMeta.clientKeyHash, auditMeta.action, "invalid_hmac");
    guard(false, "PAYMENT_LINK_INVALID", "Payment link signature verification failed.", 403);
  }

  const stmt = (
    await db.query<{
      id: string;
      statement_no: string;
      org_id: string;
      currency: "USD" | "CNY";
      total_cents: number;
      state: string;
      expires_at: Date;
      paid_at: Date | null;
      merchant_label: string;
    }>(
      `SELECT bs.id, bs.statement_no, bs.org_id, bs.currency, bs.total_cents,
              bs.state, bs.expires_at, bs.paid_at,
              COALESCE(le.public_trade_name, mi.instance_code, 'QC Warehouse Billing') AS merchant_label
       FROM billing_statements bs
       JOIN merchant_instances mi ON mi.id = bs.merchant_instance_id
       JOIN legal_entities le ON le.id = bs.legal_entity_id
       WHERE bs.id = $1 AND bs.org_id = $2`,
      [link.statement_id, link.org_id],
    )
  ).rows[0];
  guard(stmt, "NOT_FOUND", "Linked statement not found.", 404);

  const items = (
    await db.query<{
      purpose: string;
      description_en: string;
      description_zh: string;
      amount_cents: number;
      currency: "USD" | "CNY";
      is_active: boolean;
      ob_state: string;
      quote_expires_at: Date | null;
      order_id: string | null;
      order_public_no: string | null;
      destination_city_json: unknown;
      rate_policy_snapshot: Record<string, unknown> | null;
    }>(
      `SELECT ro.purpose, ro.description_en, ro.description_zh, bsi.amount_cents,
              ro.currency, bsi.is_active, ro.state AS ob_state, ro.quote_expires_at,
              ro.order_id, ord.public_no AS order_public_no,
              COALESCE(db.destination_snapshot, dr.destination) AS destination_city_json,
              ro.rate_policy_snapshot
       FROM billing_statement_items bsi
       JOIN receivable_obligations ro ON ro.id = bsi.obligation_id
       LEFT JOIN orders ord ON ord.id = ro.order_id
       LEFT JOIN dispatch_batches db ON db.id = ro.dispatch_batch_id
       LEFT JOIN LATERAL (
         SELECT destination FROM disposition_requests d WHERE d.item_id = ro.warehouse_item_id AND d.state <> 'cancelled' LIMIT 1
       ) dr ON true
       WHERE bsi.statement_id = $1
       ORDER BY bsi.created_at ASC, ro.id ASC`,
      [stmt.id],
    )
  ).rows;

  const orderIds = [...new Set(items.map((i) => i.order_id).filter((v): v is string => Boolean(v)))];
  let hasActiveDispute = false;
  if (orderIds.length > 0) {
    const blocked = (
      await db.query(
        `SELECT 1 FROM order_blocks WHERE order_id = ANY($1::uuid[]) AND reason = 'payment_dispute' AND resolved_at IS NULL LIMIT 1`,
        [orderIds],
      )
    ).rowCount;
    if ((blocked ?? 0) > 0) hasActiveDispute = true;
  }
  const openDisputeCount =
    (
      await db.query(
        `SELECT 1 FROM billing_disputes WHERE statement_id = $1 AND state NOT IN ('won', 'warning_closed', 'resolved_by_staff') LIMIT 1`,
        [stmt.id],
      )
    ).rowCount ?? 0;
  if (openDisputeCount > 0) hasActiveDispute = true;

  const activeItems = items.filter((i) => i.is_active);
  const nowMs = Date.now();
  const anyQuoteExpired = activeItems.some((i) => i.quote_expires_at && i.quote_expires_at.getTime() <= nowMs);

  let effectiveStatus: PaymentLinkEffectiveStatus;
  if (stmt.state === "paid" || link.state === "paid") {
    effectiveStatus = "paid";
  } else if (link.state === "revoked") {
    effectiveStatus = "revoked";
  } else if (stmt.state === "cancelled") {
    effectiveStatus = "canceled";
  } else if (link.state === "superseded" || stmt.state === "superseded") {
    effectiveStatus = "superseded";
  } else if (hasActiveDispute) {
    effectiveStatus = "in_dispute";
  } else if (
    link.state === "expired" ||
    link.expires_at.getTime() <= nowMs ||
    stmt.state === "expired" ||
    stmt.expires_at.getTime() <= nowMs
  ) {
    effectiveStatus = "expired";
  } else if (anyQuoteExpired || activeItems.length === 0) {
    effectiveStatus = "quote_expired";
  } else {
    effectiveStatus = "payable";
  }

  let destinationCity: string | null = null;
  for (const row of activeItems) {
    destinationCity =
      sanitizeCoarseDestinationCity(row.destination_city_json) ??
      sanitizeCoarseDestinationCity(row.rate_policy_snapshot) ??
      destinationCity;
    if (destinationCity) break;
  }

  return {
    link,
    stmt,
    activeItems,
    effectiveStatus,
    destinationCity,
  };
}

/**
 * STRICTLY READ-ONLY public GET handler for PAGE-C27 (/pay/[token]).
 * Never creates Stripe sessions, never writes billing_payment_intents,
 * and never consumes the token (email scanners & crawlers may GET repeatedly safely).
 */
export async function getPublicPaymentLinkSummary(
  db: DB,
  rawToken: string,
  clientKeyHash: string,
  pendingLogRef?: { entry: PublicAccessLogEntry | null },
) {
  const tokenPrefix = PAYMENT_LINK_TOKEN_PATTERN.test(rawToken) ? hash(rawToken).slice(0, 8) : "invalid";
  await enforcePublicPaymentLinkRateLimit(db, clientKeyHash, "view", tokenPrefix, null, pendingLogRef);

  const ctx = await resolvePublicPaymentLinkContext(db, rawToken, {
    clientKeyHash,
    action: "view",
    tokenPrefix,
    pendingLogRef,
  });

  const globalStripe = await stripeSettingsFromDb(db);

  // Do not replace an expired, revoked or already settled link's public state
  // with a review from a related statement. No provider or hold details escape.
  const reviewing = ctx.effectiveStatus === "payable" &&
    await hasUnresolvedSecondaryCheckout(db,ctx.stmt.org_id,ctx.stmt.id);
  const status = reviewing ? "payment_review" : ctx.effectiveStatus;

  // Unallocated captures and their refunds are independent liabilities, not
  // refunds of these items. Count only confirmed shares of the applied receipt.
  const { refunded_cents: refundedCents } = await one<{refunded_cents:number}>(db,
    `SELECT coalesce(sum(ra.allocated_cents),0)::int AS refunded_cents
     FROM billing_statements s
     JOIN billing_payment_intents p ON p.id=s.applied_payment_intent_id AND p.statement_id=s.id
       AND p.org_id=s.org_id AND p.currency=s.currency AND p.confirmed_by_server
       AND p.merchant_instance_id=s.merchant_instance_id AND p.legal_entity_id=s.legal_entity_id
     JOIN billing_refunds r ON r.payment_intent_id=p.id AND r.statement_id=s.id AND r.state='succeeded'
       AND r.org_id=s.org_id AND r.currency=s.currency AND r.provider=p.provider
       AND r.merchant_instance_id=p.merchant_instance_id AND r.legal_entity_id=p.legal_entity_id
     JOIN billing_refund_allocations ra ON ra.refund_id=r.id AND ra.org_id=s.org_id
     JOIN billing_payment_allocations pa ON pa.payment_intent_id=p.id AND pa.statement_id=s.id
       AND pa.org_id=s.org_id AND pa.obligation_id=ra.obligation_id AND pa.currency=s.currency
       AND pa.merchant_instance_id=p.merchant_instance_id AND pa.legal_entity_id=p.legal_entity_id
     JOIN receivable_obligations o ON o.id=pa.obligation_id AND o.applied_payment_intent_id=p.id
       AND o.org_id=s.org_id AND o.currency=s.currency
     WHERE s.id=$1 AND s.org_id=$2 AND ra.allocated_cents<=pa.allocated_cents AND ra.allocated_cents<=r.amount_cents
       AND EXISTS (SELECT 1 FROM billing_statement_items i WHERE i.statement_id=s.id AND i.obligation_id=o.id)`,
    [ctx.stmt.id,ctx.stmt.org_id]);

  await db.query(
    `INSERT INTO public_payment_link_access_log (token_hash_prefix, payment_link_id, client_key_hash, action, outcome)
     VALUES ($1, $2, $3, 'view', $4)`,
    [ctx.link.token_prefix, ctx.link.id, clientKeyHash, status],
  );

  return {
    link_code: ctx.link.link_code,
    purpose: ctx.link.purpose,
    status,
    expires_at: ctx.link.expires_at,
    processing_payment: reviewing,
    destination_city: ctx.destinationCity,
    statement: {
      statement_no: ctx.stmt.statement_no,
      currency: ctx.stmt.currency,
      total_cents: ctx.stmt.total_cents,
      refunded_cents: refundedCents,
      state: ctx.stmt.state,
      expires_at: ctx.stmt.expires_at,
      paid_at: ctx.stmt.paid_at,
      merchant_label: ctx.stmt.merchant_label,
    },
    items: ctx.activeItems.map((item) => ({
      purpose: item.purpose,
      description_en: item.description_en,
      description_zh: item.description_zh,
      amount_cents: item.amount_cents,
      currency: item.currency,
      order_public_no: item.order_public_no,
    })),
    available_providers: status === "payable" && globalStripe.enabled !== false ? ["stripe"] : [],
    recovery_actions: {
      sign_in_url: `${appOrigin()}/login`,
      request_fresh_quote_url: `${appOrigin()}/account/billing`,
    },
  };
}

export async function handlePublicPaymentLinkSummary(rawToken: string, clientKeyHash: string) {
  const pendingLogRef: { entry: PublicAccessLogEntry | null } = { entry: null };
  try {
    return await transaction((db) => getPublicPaymentLinkSummary(db, rawToken, clientKeyHash, pendingLogRef));
  } catch (err) {
    await flushPendingPublicAccessLog(pendingLogRef.entry);
    throw err;
  }
}

export async function handlePublicPaymentLinkCheckout(
  rawToken: string,
  rawInput: unknown,
  idempotencyKey: string,
  clientKeyHash: string,
) {
  const pendingLogRef: { entry: PublicAccessLogEntry | null } = { entry: null };
  try {
    const { runSecondaryCheckout } = await import("./unified-receivables");
    const result = await runSecondaryCheckout((db, expectedIntentId) =>
      initiatePublicPaymentLinkCheckout(db, rawToken, rawInput, idempotencyKey, clientKeyHash, pendingLogRef, expectedIntentId), rawToken);
    return {ok:result.ok, reused:result.reused, provider:result.provider,
      intent_state:result.intent.state, checkout_url:result.checkout_url};
  } catch (err) {
    await flushPendingPublicAccessLog(pendingLogRef.entry);
    throw err;
  }
}

/**
 * Controlled POST payment initiation from PAGE-C27 (/pay/[token]).
 * Locks link + statement row, rejects stale/revoked/expired/paid links,
 * and delegates to the single authoritative secondary billing engine (anti-double-charge).
 */
export async function initiatePublicPaymentLinkCheckout(
  db: DB,
  rawToken: string,
  rawInput: unknown,
  idempotencyKey: string,
  clientKeyHash: string,
  pendingLogRef?: { entry: PublicAccessLogEntry | null },
  expectedIntentId?: string,
) {
  const input = publicCheckoutSchema.parse(rawInput ?? {});
  const tokenPrefix = PAYMENT_LINK_TOKEN_PATTERN.test(rawToken) ? hash(rawToken).slice(0, 8) : "invalid";
  if (!expectedIntentId) await enforcePublicPaymentLinkRateLimit(db, clientKeyHash, "checkout", tokenPrefix, null, pendingLogRef);

  if (!PAYMENT_LINK_TOKEN_PATTERN.test(rawToken)) {
    setPendingPublicAccessLog(pendingLogRef, tokenPrefix, null, clientKeyHash, "checkout", "malformed_token");
    guard(false, "NOT_FOUND", "Payment link not found.", 404);
  }
  const tokenHash = hash(rawToken);
  const preLink = (
    await db.query<PaymentLinkDbRow>(
      `SELECT * FROM billing_payment_links WHERE token_hash = $1`,
      [tokenHash],
    )
  ).rows[0];
  if (!preLink) {
    setPendingPublicAccessLog(pendingLogRef, tokenPrefix, null, clientKeyHash, "checkout", "not_found");
    guard(false, "NOT_FOUND", "Payment link not found or invalid.", 404);
  }
  if (!verifyPaymentLinkHmac(preLink)) {
    setPendingPublicAccessLog(pendingLogRef, preLink.token_prefix, preLink.id, clientKeyHash, "checkout", "invalid_hmac");
    guard(false, "PAYMENT_LINK_INVALID", "Payment link signature verification failed.", 403);
  }

  // Acquire locks in canonical global order (org -> billing_statements -> billing_payment_links FOR NO KEY UPDATE)
  await lock(db, `org:${preLink.org_id}`);
  await db.query(`SELECT id FROM billing_statements WHERE id = $1 FOR UPDATE`, [preLink.statement_id]);
  const lockedLink = (
    await db.query<PaymentLinkDbRow>(
      `SELECT * FROM billing_payment_links WHERE id = $1 AND token_hash = $2 FOR NO KEY UPDATE`,
      [preLink.id, tokenHash],
    )
  ).rows[0]!;

  const ctx = await resolvePublicPaymentLinkContext(db, rawToken, {
    clientKeyHash,
    action: "checkout",
    tokenPrefix,
    pendingLogRef,
  });

  const statusErrorMap: Record<Exclude<PaymentLinkEffectiveStatus, "payable">, { code: string; msg: string; http: number }> = {
    paid: { code: "PAYMENT_LINK_ALREADY_PAID", msg: "This statement has already been paid.", http: 409 },
    revoked: { code: "PAYMENT_LINK_REVOKED", msg: "This payment link has been revoked.", http: 409 },
    superseded: {
      code: "PAYMENT_LINK_SUPERSEDED",
      msg: "A newer payment link or statement version exists.",
      http: 409,
    },
    canceled: { code: "PAYMENT_LINK_REVOKED", msg: "This billing statement has been cancelled.", http: 409 },
    in_dispute: {
      code: "PAYMENT_LINK_NOT_PAYABLE",
      msg: "This statement is frozen under active payment dispute.",
      http: 409,
    },
    expired: {
      code: "PAYMENT_LINK_EXPIRED",
      msg: "This payment link or statement has expired; sign in to request a new statement.",
      http: 409,
    },
    quote_expired: {
      code: "QUOTE_EXPIRED",
      msg: "An underlying quote has expired; sign in to request a fresh quote.",
      http: 409,
    },
  };

  if (ctx.effectiveStatus !== "payable") {
    setPendingPublicAccessLog(
      pendingLogRef,
      lockedLink.token_prefix,
      lockedLink.id,
      clientKeyHash,
      "checkout",
      `rejected_${ctx.effectiveStatus}`,
    );
    const err = statusErrorMap[ctx.effectiveStatus];
    guard(false, err.code, err.msg, err.http);
  }

  const orgCustomer = (
    await db.query<{ user_id: string; status: string }>(
      `SELECT u.id AS user_id, u.status
       FROM customer_receiving_profiles p
       JOIN users u ON u.id = p.user_id
       WHERE p.org_id = $1
       ORDER BY u.created_at ASC
       LIMIT 1`,
      [lockedLink.org_id],
    )
  ).rows[0];
  if (!orgCustomer || orgCustomer.status !== "active") {
    setPendingPublicAccessLog(pendingLogRef, lockedLink.token_prefix, lockedLink.id, clientKeyHash, "checkout", "account_restricted");
    guard(false, "ACCOUNT_RESTRICTED", "Account is restricted from initiating payments.", 403);
  }

  const syntheticOrgActor: Actor = {
    id: orgCustomer.user_id,
    kind: "customer",
    org: lockedLink.org_id,
    roles: [],
  };

  const beforeIntentId =
    (
      await db.query<{ id: string }>(
        `SELECT id FROM billing_payment_intents
         WHERE statement_id = $1 AND state IN ('requires_payment', 'processing')
         LIMIT 1`,
        [lockedLink.statement_id],
      )
    ).rows[0]?.id ?? null;

  const co = await initiateSecondaryStatementCheckout(
    db,
    syntheticOrgActor,
    lockedLink.statement_id,
    {
      provider: input.provider,
      payer_email: input.payer_email,
    },
    idempotencyKey,
    {
      returnUrls: {
        // Persist a token-free template; the bearer is only supplied in
        // memory after the original signed link passes dispatch authorization.
        successUrl: `${appOrigin()}/pay/__qcw_payment_link__?checkout=success`,
        cancelUrl: `${appOrigin()}/pay/__qcw_payment_link__?checkout=cancelled`,
      },
      demoCheckoutUrl: `${appOrigin()}/pay/${lockedLink.link_code}?checkout=demo`,
      bypassCustomerSessionCheck: true,
      sourceLinkId: lockedLink.id,
      expectedIntentId,
    },
  );

  const reused = Boolean(beforeIntentId && (co.intent as { id: string }).id === beforeIntentId);
  if (expectedIntentId) return { ok:true, reused, provider:input.provider, ...co };
  await db.query(
    `INSERT INTO public_payment_link_access_log (token_hash_prefix, payment_link_id, client_key_hash, action, outcome)
     VALUES ($1, $2, $3, 'checkout', $4)`,
    [lockedLink.token_prefix, lockedLink.id, clientKeyHash, reused ? "reused_intent" : "created_intent"],
  );

  await audit(db, syntheticOrgActor, "public_payment_link_checkout", "billing_payment_link", lockedLink.id, {
    link_code: lockedLink.link_code,
    statement_id: lockedLink.statement_id,
    provider: input.provider,
    intent_id: (co.intent as { id: string }).id,
    reused,
  });

  return {
    ok: true,
    reused,
    provider: input.provider,
    ...co,
  };
}

export async function scheduleBillingPaymentReminders(
  db: DB,
  actor: Actor,
  statementId: string,
  rawInput: unknown,
) {
  const isStaff = actor.kind === "staff";
  if (isStaff) {
    await requireStaffPermission(db, actor, "billing.obligations_manage");
  } else {
    guard(actor.kind === "customer", "FORBIDDEN", "Authentication required.", 403);
  }
  const input = scheduleReminderSchema.parse(rawInput ?? {});

  const st=await lockedBillingStatement(db,actor,statementId);
  guard(st.state === "open", "STATEMENT_NOT_PAYABLE", `Cannot schedule reminders for '${st.state}' statement.`, 409);
  guard(st.expires_at.getTime() > Date.now(), "STATEMENT_EXPIRED", "Cannot schedule reminders for expired statement.", 409);
  await requireNoBillingReview(db,st);

  const activeLink = (
    await db.query<{ id: string }>(
      `SELECT id FROM billing_payment_links WHERE statement_id = $1 AND state = 'active' LIMIT 1`,
      [st.id],
    )
  ).rows[0];

  const scheduled: Array<Record<string, unknown>> = [];
  for (const stage of input.stages) {
    const dedupeKey = `stmt:${st.id}:${stage.stage_code}`;
    const scheduledFor = new Date(Date.now() + stage.delay_hours * 3_600_000).toISOString();
    const res = await db.query(
      `INSERT INTO billing_payment_reminders (
         org_id, statement_id, payment_link_id, stage_code, dedupe_key, state, scheduled_for
       ) VALUES ($1, $2, $3, $4, $5, 'scheduled', $6)
       ON CONFLICT (dedupe_key) DO NOTHING
       RETURNING id, stage_code, state, scheduled_for`,
      [st.org_id, st.id, activeLink?.id ?? null, stage.stage_code, dedupeKey, scheduledFor],
    );
    if (res.rows[0]) scheduled.push(res.rows[0]);
  }
  return { statement_id: st.id, scheduled_count: scheduled.length, reminders: scheduled };
}

export async function runStaffBillingReminderDispatch(db: DB, actor: Actor, rawAsOf?: string) {
  await requireStaffPermission(db, actor, "billing.obligations_manage");
  return dispatchDueBillingPaymentReminders(db, rawAsOf);
}

export async function dispatchDueBillingPaymentReminders(db: DB, rawAsOf?: string) {
  const asOf = rawAsOf ? new Date(rawAsOf) : new Date();
  if (rawAsOf && process.env.NODE_ENV === "production" && asOf.getTime() > Date.now() + 60_000) {
    guard(false, "FORBIDDEN", "Future as_of time override is forbidden in production.", 403);
  }

  const dueRows = (
    await db.query<{
      id: string;
      org_id: string;
      statement_id: string;
      payment_link_id: string | null;
      stage_code: string;
      stmt_no: string;
      stmt_state: string;
      stmt_expires_at: Date;
      currency: string;
      total_cents: number;
    }>(
      `SELECT r.id, r.org_id, r.statement_id, r.payment_link_id, r.stage_code,
              bs.statement_no AS stmt_no, bs.state AS stmt_state, bs.expires_at AS stmt_expires_at,
              bs.currency, bs.total_cents
       FROM billing_payment_reminders r
       JOIN billing_statements bs ON bs.id = r.statement_id AND bs.org_id=r.org_id
       WHERE r.state = 'scheduled' AND r.scheduled_for <= $1
       ORDER BY r.scheduled_for ASC
       LIMIT 100
       FOR UPDATE OF r SKIP LOCKED`,
      [asOf.toISOString()],
    )
  ).rows;

  const reviewing=await secondaryPaymentReviewIds(db,dueRows.filter(row=>row.stmt_state==="open")
    .map(row=>({id:row.statement_id,org_id:row.org_id})));
  let queued = 0;
  let stopped = 0;
  for (const row of dueRows) {
    const expiredQuote =
      (
        await db.query(
          `SELECT 1
           FROM billing_statement_items bsi
           JOIN receivable_obligations ro ON ro.id = bsi.obligation_id
           WHERE bsi.statement_id = $1 AND bsi.is_active = true
             AND ro.quote_expires_at IS NOT NULL AND ro.quote_expires_at <= $2
           LIMIT 1`,
          [row.statement_id, asOf.toISOString()],
        )
      ).rowCount ?? 0;

    if (row.stmt_state !== "open" || row.stmt_expires_at.getTime() <= asOf.getTime() || expiredQuote > 0) {
      const outcome =
        row.stmt_state === "paid"
          ? "paid"
          : row.stmt_state === "superseded"
            ? "superseded"
            : row.stmt_state === "cancelled"
              ? "canceled"
              : "expired";
      await invalidatePaymentLinksAndRemindersForStatement(db, row.statement_id, outcome, {
        reason: `reminder_dispatch_stopped_${outcome}`,
      });
      stopped++;
      continue;
    }

    if (reviewing.has(row.statement_id)) {
      await stopReminderForReview(db,row.id);
      stopped++;
      continue;
    }
    const linkCode = row.payment_link_id
      ? (
          await db.query<{ link_code: string }>(`SELECT link_code FROM billing_payment_links WHERE id = $1`, [
            row.payment_link_id,
          ])
        ).rows[0]?.link_code ?? null
      : null;

    const outboxRow = await one<{ id: string }>(
      db,
      `INSERT INTO outbox_events (type, payload)
       VALUES ('billing.payment_reminder', $1::jsonb)
       RETURNING id`,
      [
        canonicalJson({
          reminder_id: row.id,
          statement_id: row.statement_id,
          statement_no: row.stmt_no,
          org_id: row.org_id,
          link_code: linkCode,
          stage_code: row.stage_code,
          amount_cents: row.total_cents,
          currency: row.currency,
          billing_portal_url: `${appOrigin()}/account/billing?statement=${row.statement_id}`,
        }),
      ],
    );
    await db.query(
      `UPDATE billing_payment_reminders
       SET state = 'queued', outbox_event_id = $2, updated_at = now()
       WHERE id = $1`,
      [row.id, outboxRow.id],
    );
    queued++;
  }
  return { queued, stopped };
}

// Cancel only this reminder stage. A hold is not cancellation of the bill
// or the signed link, nor does the eventual refund revive an old demand.
async function stopReminderForReview(db:DB,id:string) {
  await db.query(`UPDATE billing_payment_reminders SET state='stopped_canceled',stop_reason='payment_review',
      stopped_at=now(),updated_at=now() WHERE id=$1 AND state IN ('scheduled','queued')`,[id]);
}

/**
 * Worker consumer for billing.payment_reminder outbox events.
 * Re-validates statement & obligation live state before sending any email/in-app notice.
 */
export async function executeBillingPaymentReminderOutbox(db: DB, payload: Record<string, unknown>) {
  const reminderId = String(payload.reminder_id ?? "");
  const statementId = String(payload.statement_id ?? "");
  if (!reminderId || !statementId) return { skipped: true };
  const org=(await db.query<{org_id:string}>(`SELECT org_id FROM billing_payment_reminders
      WHERE id=$1 AND statement_id=$2`,[reminderId,statementId])).rows[0]?.org_id;
  if (!org) return { skipped:true };
  await lock(db,"org:"+org);
  const rem = (
    await db.query<{
      id: string;
      org_id: string;
      state: string;
      stmt_state: string;
      stmt_expires_at: Date;
      stmt_no: string;
      currency: string;
      total_cents: number;
    }>(
      `SELECT r.id, r.org_id, r.state,
              bs.state AS stmt_state, bs.expires_at AS stmt_expires_at,
              bs.statement_no AS stmt_no, bs.currency, bs.total_cents
       FROM billing_payment_reminders r
       JOIN billing_statements bs ON bs.id = r.statement_id AND bs.org_id=r.org_id
       WHERE r.id = $1 AND bs.id = $2 AND r.org_id=$3
       FOR UPDATE`,
      [reminderId, statementId,org],
    )
  ).rows[0];

  if (!rem || rem.state.startsWith("stopped_") || rem.state === "sent") {
    return { skipped: true };
  }

  const anyExpiredQuote =
    (
      await db.query(
        `SELECT 1
         FROM billing_statement_items bsi
         JOIN receivable_obligations ro ON ro.id = bsi.obligation_id
         WHERE bsi.statement_id = $1 AND bsi.is_active = true
           AND ro.quote_expires_at IS NOT NULL AND ro.quote_expires_at <= now()
         LIMIT 1`,
        [statementId],
      )
    ).rowCount ?? 0;

  if (rem.stmt_state !== "open" || rem.stmt_expires_at.getTime() <= Date.now() || anyExpiredQuote > 0) {
    const outcome =
      rem.stmt_state === "paid"
        ? "paid"
        : rem.stmt_state === "superseded"
          ? "superseded"
          : rem.stmt_state === "cancelled"
            ? "canceled"
            : "expired";
    await invalidatePaymentLinksAndRemindersForStatement(db, statementId, outcome, {
      reason: `outbox_stopped_${outcome}`,
    });
    return { skipped: true, stopped_outcome: outcome };
  }

  if (await hasUnresolvedSecondaryCheckout(db,org,statementId)) {
    await stopReminderForReview(db,reminderId);
    return { skipped:true,stopped_outcome:"payment_review" };
  }

  const recipient = (
    await db.query<{ user_id: string; org_id: string }>(
      `SELECT p.user_id, p.org_id FROM customer_receiving_profiles p WHERE p.org_id = $1 LIMIT 1`,
      [rem.org_id],
    )
  ).rows[0];

  if (recipient) {
    await emitCommunicationEvent(db, {
      sourceKind: "auto_event",
      eventType: "billing.payment_reminder",
      eventId: rem.id,
      entityType: "billing_statements",
      entityId: statementId,
      dedupeKey: `billing.payment_reminder:${rem.id}`,
      metadata: {
        statement_id: statementId,
        statement_no: rem.stmt_no,
        amount_cents: rem.total_cents,
        currency: rem.currency,
        link_code: payload.link_code ?? null,
        billing_portal_url: `${appOrigin()}/account/billing?statement=${statementId}`,
      },
      channels: ["in_app", "email"],
      recipients: [{ userId: recipient.user_id, kind: "customer", orgId: recipient.org_id }],
    });
  }

  await db.query(
    `UPDATE billing_payment_reminders
     SET state = 'sent', sent_at = COALESCE(sent_at, now()), updated_at = now()
     WHERE id = $1`,
    [rem.id],
  );
  return { sent: true };
}
