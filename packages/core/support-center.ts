import { z } from "zod";
import type { DB } from "../db";
import { enqueueTranslationJob } from "./ai-translation-service";
import { audit, code, guard, hash, lock, one, organization, revision, role, uuid, type Actor } from "./common";
import { emitCommunicationEvent } from "./communications";
import { savePhoto } from "./intake";
import { assertWarehouseAccess, resolveScopedWarehouses } from "./label-templates";
import { normalizeLocaleTag, type EnabledLocale } from "./locale-contract";
import {
  closeCorrectionWithOutboundLimitation,
  customerReportReviewScope,
  initiateReportReinspection,
  openReportCorrectionCase,
  frozenReportItemSql,
  followUpNeedsReinspectionApproval,
  reportWarehouseSql,
} from "./report-corrections";
import { staffAccess } from "./staff-access";
import { cancelledPickupPaymentSql, pickupFinanceReview } from "./pickup-finance-review";
import { reinspectionSummarySql } from "./report-reinspection";
import { computeEffectiveStaffPermissions } from "./rbac-admin";
import { activeTicketOwner, caseDetail, currentPublicReviewResult, customerTeamLabels, needsPublicReviewResult, ticketReviewGate, writeStaffTicket } from "./tickets";
import {
  createReceivableObligation,
  createSecondaryBillingStatement,
  requestSecondaryBillingRefund,
} from "./unified-receivables";

const STAFF_SUPPORT_ROLES = ["super_admin", "support"] as const;
const TEAM_VALUES = ["customer_support", "warehouse_ops", "qc_qa", "logistics_billing", "finance", "super_admin"] as const;
const PRIORITY_VALUES = ["low", "normal", "high", "urgent"] as const;
const LEGACY_CATEGORIES = [
  "identity_unclear",
  "receipt_mismatch",
  "measurement_dispute",
  "return_info_incomplete",
  "damage_or_loss",
  "payment_refund",
  "privacy_share",
  "non_standard_quote",
  "recovery",
  "delivery_issue",
  "tracking_exception",
  "disposal",
] as const;

export function inferSupportLocale(text: string, hint?: string | null): EnabledLocale {
  const norm = normalizeLocaleTag(hint);
  if (norm === "zh-CN") return "zh-CN";
  if (norm === "en-US") return "en-US";
  return /[\u4e00-\u9fff]/.test(text) ? "zh-CN" : "en-US";
}

export function detectSupportHighRiskFlags(text: string, category?: string | null): string[] {
  const flags = new Set<string>();
  const lower = text.toLowerCase();
  if (
    category === "payment_refund" ||
    /(\$|usd|cny|rmb|refund|compensat|quote|fee|charge|waive|credit|price|payment|退款|赔偿|赔付|费用|报价|账单|金额|退回|免除|美元|人民币)/i.test(
      lower,
    )
  ) {
    flags.add("financial_amount_or_refund");
  }
  if (
    category === "measurement_dispute" ||
    /(cm|mm|inch|tolerance|measur|spec|scope|retest|re-?inspect|verdict|pass|fail|dimension|公差|实测|尺寸|测量|复测|复检|标准|范围|结论|合格|不合格)/i.test(
      lower,
    )
  ) {
    flags.add("measurement_spec_or_verdict");
  }
  if (
    category === "damage_or_loss" ||
    /(authoriz|confirm|liability|legal|waiver|contract|dispos|retire|scrap|授权|确认|责任|合同|销毁|处分|免责)/i.test(
      lower,
    )
  ) {
    flags.add("authorization_or_liability");
  }
  return [...flags];
}

async function resolveSupportCategoryMeta(
  db: Pick<DB, "query">,
  taxonomyCode?: string | null,
  legacyCategory?: string | null,
) {
  if (taxonomyCode) {
    const cat = (
      await db.query<{
        code: string;
        legacy_category: string;
        default_team: string;
        default_priority: string;
        response_sla_minutes: number;
      }>(
        `SELECT code, legacy_category, default_team, default_priority, response_sla_minutes
         FROM support_categories WHERE code = $1 AND enabled = true`,
        [taxonomyCode],
      )
    ).rows[0];
    guard(cat, "NOT_FOUND", `Support category '${taxonomyCode}' is not enabled or does not exist.`, 404);
    return cat;
  }
  if (legacyCategory) {
    const mapped = (
      await db.query<{
        code: string;
        legacy_category: string;
        default_team: string;
        default_priority: string;
        response_sla_minutes: number;
      }>(
        `SELECT code, legacy_category, default_team, default_priority, response_sla_minutes
         FROM support_categories WHERE legacy_category = $1 AND enabled = true ORDER BY sort_order ASC LIMIT 1`,
        [legacyCategory],
      )
    ).rows[0];
    return (
      mapped ?? {
        code: null,
        legacy_category: legacyCategory,
        default_team: "customer_support",
        default_priority: "normal",
        response_sla_minutes: 1440,
      }
    );
  }
  return {
    code: "presales",
    legacy_category: "non_standard_quote",
    default_team: "customer_support",
    default_priority: "normal",
    response_sla_minutes: 1440,
  };
}

async function resolveSupportQueueRecipients(db: Pick<DB, "query">, assigneeId: string | null) {
  if (assigneeId) return [{ userId: assigneeId, kind: "staff" as const }];
  const { rows } = await db.query<{ user_id: string }>(
    `SELECT DISTINCT sr.user_id
     FROM staff_roles sr
     JOIN users u ON u.id = sr.user_id
     WHERE sr.role IN ('support', 'super_admin') AND u.status = 'active'`,
  );
  return rows.map((r) => ({ userId: r.user_id, kind: "staff" as const }));
}

async function recordLifecycleHistory(
  db: Pick<DB, "query">,
  params: {
    ticketId: string;
    eventType: string;
    actorId: string | null;
    fromState?: string | null;
    toState?: string | null;
    fromAssigneeId?: string | null;
    toAssigneeId?: string | null;
    details?: Record<string, unknown>;
  },
) {
  await db.query(
    `INSERT INTO ticket_lifecycle_history (
       ticket_id, event_type, actor_id, from_state, to_state, from_assignee_id, to_assignee_id, details
     ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8::jsonb)`,
    [
      params.ticketId,
      params.eventType,
      params.actorId,
      params.fromState ?? null,
      params.toState ?? null,
      params.fromAssigneeId ?? null,
      params.toAssigneeId ?? null,
      JSON.stringify(params.details ?? {}),
    ],
  );
}

// ---------- 1. Customer Support Center (COM18) ----------

export const customerSupportOverviewQuerySchema = z.object({
  q: z.string().trim().max(80).default(""),
  include_sources: z.literal("1").optional(),
  source_order: z.string().max(128).optional(),
  source_parcel: z.string().max(128).optional(),
  source_item: z.string().max(128).optional(),
  source_shipment: z.string().max(128).optional(),
  source_report: z.string().max(128).optional(),
  source_statement: z.string().max(128).optional(),
  state: z.enum(["open", "waiting_customer", "waiting_internal", "resolved", "closed"]).optional(),
  category: z.string().trim().max(48).optional(),
  page: z.coerce.number().int().min(1).max(1000).default(1),
});

export async function getCustomerSupportOverview(db: DB, actor: Actor, rawQuery: unknown = {}) {
  const orgId = organization(actor)!;
  const query = customerSupportOverviewQuerySchema.parse(rawQuery ?? {});
  const pageSize = 20;

  const counts = (
    await db.query<{
      open_count: number;
      waiting_customer_count: number;
      waiting_internal_count: number;
      resolved_count: number;
      closed_count: number;
    }>(
      `SELECT
         count(*) FILTER (WHERE state = 'open')::int AS open_count,
         count(*) FILTER (WHERE state = 'waiting_customer')::int AS waiting_customer_count,
         count(*) FILTER (WHERE state = 'waiting_internal')::int AS waiting_internal_count,
         count(*) FILTER (WHERE state = 'resolved')::int AS resolved_count,
         count(*) FILTER (WHERE state = 'closed')::int AS closed_count
       FROM tickets
       WHERE org_id = $1`,
      [orgId],
    )
  ).rows[0]!;

  const rows = (
    await db.query(
      `SELECT k.id, k.public_no, k.subject, k.category, k.taxonomy_code, k.state, k.priority,
              k.source_channel, k.created_at, k.resolved_at, k.closed_at, k.next_action_at, k.reopen_count,
              (k.assignee_id IS NOT NULL) AS assigned,
              o.public_no AS order_no,
              k.support_team,
              GREATEST(k.created_at, k.resolved_at, k.closed_at, latest.created_at) AS updated_at,
              latest.body AS latest_message
       FROM tickets k
       LEFT JOIN orders o ON o.id = k.order_id AND o.org_id = k.org_id
       LEFT JOIN LATERAL (
         SELECT coalesce(e.delivered_body_snapshot, e.body) AS body, e.created_at
         FROM ticket_events e WHERE e.ticket_id = k.id AND e.kind = 'message' AND e.visibility = 'public'
         ORDER BY e.created_at DESC, e.id DESC LIMIT 1
       ) latest ON true
       WHERE k.org_id = $1
         AND ($2::text IS NULL OR k.state = $2)
         AND ($3::text IS NULL OR k.category = $3 OR k.taxonomy_code = $3)
         AND ($4::text = '' OR k.public_no ILIKE '%' || $4 || '%' OR coalesce(o.public_no, '') ILIKE '%' || $4 || '%' OR k.subject ILIKE '%' || $4 || '%')
       ORDER BY updated_at DESC, k.id DESC
       LIMIT $5 OFFSET $6`,
      [orgId, query.state ?? null, query.category ?? null, query.q, pageSize + 1, (query.page - 1) * pageSize],
    )
  ).rows;

  const categories = (
    await db.query(
      `SELECT code,legacy_category,name_en,name_zh,enabled FROM support_categories c
       WHERE enabled OR EXISTS (SELECT 1 FROM tickets k WHERE k.org_id=$1 AND k.taxonomy_code=c.code)
       ORDER BY sort_order ASC`, [orgId],
    )
  ).rows;

  // Offer only public references owned by the signed-in customer. Do not expose drafts,
  // report evidence or merchant details just to prefill a question.
  const sources = query.include_sources ? {
    // Resolve deep links within the same customer scope, including records older
    // than the latest 200 suggestions in the account desk.
    order: query.source_order ? (await db.query(
      `SELECT id,public_no FROM orders WHERE org_id=$1 AND (id::text=$2 OR public_no=$2)`,
      [orgId,query.source_order],
    )).rows[0] : undefined,
    parcel: query.source_parcel ? (await db.query(
      `SELECT a.id,a.created_at,t.tracking_norm,
             (SELECT jsonb_agg(jsonb_build_object('id',o.id,'public_no',o.public_no)) FROM advice_orders ao
              JOIN orders o ON o.id=ao.order_id AND o.org_id=a.org_id WHERE ao.advice_id=a.id AND ao.org_id=a.org_id) AS orders,
             ARRAY(SELECT ao.order_id FROM advice_orders ao WHERE ao.org_id=a.org_id AND ao.advice_id=a.id) order_ids
       FROM package_advices a LEFT JOIN tracking_records t ON t.advice_id=a.id AND t.org_id=a.org_id AND t.closed_at IS NULL
       WHERE a.org_id=$1 AND (a.id::text=$2 OR t.tracking_norm=$2)`,
      [orgId,query.source_parcel],
    )).rows[0] : undefined,
    item: query.source_item ? (await db.query(
      `SELECT w.id AS item_id,w.code,o.id AS order_id,o.public_no AS order_no
       FROM warehouse_items w
       LEFT JOIN order_line_item_links a ON a.item_id=w.id AND a.org_id=w.org_id AND a.unlinked_at IS NULL
       LEFT JOIN order_lines l ON l.id=a.order_line_id AND l.org_id=w.org_id
       LEFT JOIN orders o ON o.id=l.order_id AND o.org_id=w.org_id
       WHERE w.org_id=$1 AND w.parent_item_id IS NULL AND w.code=$2`,
      [orgId,query.source_item],
    )).rows[0] : undefined,
    shipment: query.source_shipment ? (await db.query(
      `SELECT s.id,s.tracking_norm,s.shipped_at FROM shipments s JOIN dispatch_batches b ON b.id=s.batch_id
       WHERE b.org_id=$1 AND s.id::text=$2 AND s.shipped_at IS NOT NULL`,
      [orgId,query.source_shipment],
    )).rows[0] : undefined,
    reports: (await db.query(
      `SELECT br.id,br.report_code,br.order_id,o.public_no AS order_no
       FROM report_business_reports br JOIN orders o ON o.id=br.order_id AND o.org_id=br.org_id
       WHERE br.org_id=$1 AND EXISTS (
         SELECT 1 FROM report_publish_releases p
         WHERE p.business_report_id=br.id AND p.org_id=br.org_id AND p.order_id=br.order_id
           AND ($3::text IS NULL OR (p.release_kind IN ('initial_delivery','amendment') AND EXISTS (
             SELECT 1 FROM report_fact_versions f
             JOIN order_line_item_links a ON a.org_id=f.org_id AND a.order_line_id=br.order_line_id
             JOIN warehouse_items w ON w.id=a.item_id AND w.org_id=a.org_id
             WHERE f.id=p.fact_version_id AND f.business_report_id=br.id AND f.org_id=br.org_id
               AND f.fact_hash=p.fact_hash AND w.code=$3 AND w.parent_item_id IS NULL
               AND a.unlinked_at IS NULL AND a.linked_at<=p.published_at AND ${frozenReportItemSql}
           )))
       ) ORDER BY (br.id::text=$2 OR br.report_code=$2) DESC NULLS LAST,br.created_at DESC,br.id DESC LIMIT 200`,
      [orgId,query.source_report??null,query.source_item??null],
    )).rows,
    statements: (await db.query(
      `SELECT id, statement_no FROM billing_statements WHERE org_id = $1
       ORDER BY (id::text=$2 OR statement_no=$2) DESC NULLS LAST,created_at DESC,id DESC LIMIT 200`,
      [orgId,query.source_statement??null],
    )).rows,
  } : undefined;
  return {
    ...(sources ? { sources } : {}),
    counts,
    rows: rows.slice(0, pageSize).map(({ support_team, ...row }) => ({ ...row, ...customerTeamLabels(support_team) })),
    page: query.page,
    has_more: rows.length > pageSize,
    categories: categories.filter(row=>row.enabled),
    history_categories: categories,
  };
}

export const createCustomerSupportCaseSchema = z.object({
  subject: z.string().trim().min(2).max(150),
  message: z.string().trim().min(2).max(2000),
  taxonomy_code: z.string().trim().min(2).max(48).optional(),
  category: z.enum(LEGACY_CATEGORIES).optional(),
  order_id: z.uuid().optional(),
  parcel_id: z.uuid().optional(),
  item_id: z.uuid().optional(),
  shipment_id: z.uuid().optional(),
  report_id: z.uuid().optional(),
  affected_release_id: z.uuid().optional(),
  report_review_intent: z.enum(["reinspection_request","evidence_only"]).optional(),
  statement_id: z.uuid().optional(),
});

export async function createCustomerSupportCase(
  db: DB,
  actor: Actor,
  rawInput: unknown,
  photos: Buffer[] = [],
) {
  const orgId = organization(actor)!;
  const input = createCustomerSupportCaseSchema.parse(rawInput ?? {});
  guard(photos.length <= 4, "VALIDATION_FAILED", "Attach up to 4 evidence photos per message.", 422);

  if(input.report_review_intent||input.affected_release_id) {
    guard(input.order_id && input.report_id && input.affected_release_id && input.item_id
      && input.report_review_intent && input.taxonomy_code===(input.report_review_intent==="reinspection_request"
        ?"inspection_retest":"report_revision"),
      "SUPPORT_CONTEXT_MISMATCH","Choose a report version and one sample to review.",409);
  }
  let resolvedOrderId: string | null = input.order_id ?? null;
  let affectedReleaseId: string | undefined;
  let resolvedWarehouseId: string | null = null;
  let orderPublicNo: string | null = null;

  // Every supplied source must point to a common owned order. A multi-order parcel
  // or bill alone stays unbound rather than arbitrarily picking its first order.
  const scopes: string[][] = [];
  if (input.item_id) {
    const item = await one<{order_ids:string[];advice_id:string|null}>(db,
      `SELECT p.advice_id, ARRAY(SELECT l.order_id FROM order_line_item_links a
             JOIN order_lines l ON l.id=a.order_line_id AND l.org_id=w.org_id
             WHERE a.item_id=w.id AND a.org_id=w.org_id AND a.unlinked_at IS NULL) AS order_ids
       FROM warehouse_items w JOIN packages p ON p.id=w.package_id AND p.org_id=w.org_id
       WHERE w.org_id=$1 AND w.id=$2 AND w.parent_item_id IS NULL`, [orgId,input.item_id]);
    guard(!input.parcel_id || item.advice_id===input.parcel_id,
      "SUPPORT_CONTEXT_MISMATCH","That item is not part of the selected parcel.",409);
    scopes.push(item.order_ids);
  }
  if (input.shipment_id) {
    // A shipment may contain several orders. Use links effective at handover,
    // not a later reassignment of a returned item.
    const shipment = await one<{order_ids:string[];matches:boolean}>(db,
      `SELECT ARRAY(SELECT DISTINCT l.order_id FROM shipment_items si
                       JOIN order_line_item_links a ON a.item_id=si.item_id AND a.org_id=b.org_id
                       JOIN order_lines l ON l.id=a.order_line_id AND l.org_id=b.org_id
                       WHERE si.shipment_id=s.id AND a.linked_at<=s.shipped_at
                         AND (a.unlinked_at IS NULL OR a.unlinked_at>s.shipped_at)) AS order_ids,
              EXISTS(SELECT 1 FROM shipment_items si JOIN warehouse_items w ON w.id=si.item_id AND w.org_id=b.org_id
                     JOIN packages p ON p.id=w.package_id AND p.org_id=b.org_id
                     WHERE si.shipment_id=s.id AND ($3::uuid IS NULL OR w.id=$3)
                       AND ($4::uuid IS NULL OR p.advice_id=$4)) AS matches
       FROM shipments s JOIN dispatch_batches b ON b.id=s.batch_id
       WHERE b.org_id=$1 AND s.id=$2 AND s.shipped_at IS NOT NULL`,
      [orgId,input.shipment_id,input.item_id??null,input.parcel_id??null]);
    guard(!(input.item_id||input.parcel_id)||shipment.matches,
      "SUPPORT_CONTEXT_MISMATCH","That item or parcel is not in the selected shipment.",409);
    scopes.push(shipment.order_ids);
  }
  if (input.parcel_id) {
    const parcel = await one<{order_ids:string[]}>(db,
      `SELECT ARRAY(SELECT ao.order_id FROM advice_orders ao
                    WHERE ao.advice_id = a.id AND ao.org_id = a.org_id) AS order_ids
       FROM package_advices a WHERE a.id = $1 AND a.org_id = $2`, [input.parcel_id, orgId]);
    scopes.push(parcel.order_ids);
  }
  if (input.report_id) {
    const report = await one<{order_id:string}>(db,
      `SELECT r.order_id FROM report_business_reports r
       WHERE r.id = $1 AND r.org_id = $2 AND EXISTS (
         SELECT 1 FROM report_publish_releases p
         WHERE p.business_report_id = r.id AND p.org_id = r.org_id AND p.order_id = r.order_id
       )`, [input.report_id, orgId]);
    scopes.push([report.order_id]);
    if(input.item_id) {
      const source=await customerReportReviewScope(db,actor,report.order_id,input.report_id,input.affected_release_id);
      const sample=source?.items.find(row=>row.item_id===input.item_id);
      guard(source && sample && (input.report_review_intent!=="reinspection_request" || sample.can_request_reinspection),
        "SUPPORT_CONTEXT_MISMATCH","Refresh the report and check the selected sample, version and current availability.",409);
      affectedReleaseId=source.release_id;
    }
  }
  if (input.statement_id) {
    const bill = await one<{order_ids:string[]}>(db,
      `SELECT ARRAY(SELECT DISTINCT r.order_id FROM billing_statement_items i
                    JOIN receivable_obligations r ON r.id = i.obligation_id AND r.org_id = i.org_id
                    WHERE i.statement_id = b.id AND i.org_id = b.org_id AND r.order_id IS NOT NULL) AS order_ids
       FROM billing_statements b WHERE b.id = $1 AND b.org_id = $2`, [input.statement_id, orgId]);
    scopes.push(bill.order_ids);
  }
  const common = (scopes[0] ?? []).filter(id => scopes.every(scope => scope.includes(id)));
  if (!resolvedOrderId && common.length === 1) resolvedOrderId = common[0];
  if (resolvedOrderId) {
    const ord = (
      await db.query<{ id: string; public_no: string }>(
        `SELECT id, public_no FROM orders WHERE id = $1 AND org_id = $2`,
        [resolvedOrderId, orgId],
      )
    ).rows[0];
    guard(ord, "NOT_FOUND", "Referenced order was not found in your account.", 404);
    orderPublicNo = ord.public_no;
    resolvedWarehouseId =
      (
        await db.query<{ warehouse_id: string | null }>(
          `SELECT COALESCE(sl.warehouse_id, p.warehouse_id) AS warehouse_id
           FROM order_line_item_links l
           JOIN order_lines ol ON ol.id = l.order_line_id
           JOIN warehouse_items w ON w.id = l.item_id
           LEFT JOIN storage_locations sl ON sl.id = w.location_id
           LEFT JOIN packages p ON p.id = w.package_id
           WHERE ol.order_id = $1 AND l.unlinked_at IS NULL
             AND ol.org_id=$2 AND l.org_id=$2 AND w.org_id=$2 AND ($3::uuid IS NULL OR w.id=$3)
           ORDER BY l.linked_at DESC LIMIT 1`,
          [resolvedOrderId,orgId,input.item_id??null],
        )
      ).rows[0]?.warehouse_id ?? null;
  }

  const uncommissioned = !input.order_id && !input.report_id && !input.statement_id && scopes.every(ids=>!ids.length);
  if (!uncommissioned && scopes.length && (input.order_id || scopes.length > 1)) {
    guard(resolvedOrderId ? common.includes(resolvedOrderId) : common.length > 0,
      "SUPPORT_CONTEXT_MISMATCH", "Choose references that belong to the same order.", 409);
  }

  const catMeta = await resolveSupportCategoryMeta(db, input.taxonomy_code, input.category ?? "non_standard_quote");
  guard(!input.category || input.category === catMeta.legacy_category,
    "SUPPORT_CONTEXT_MISMATCH", "Choose one matching issue category.", 409);
  const mediaIds: string[] = [];
  for (const bytes of photos) {
    mediaIds.push((await savePhoto(db, actor, bytes, "attachment")).id);
  }

  const origLocale = inferSupportLocale(input.message);
  const ticketId = uuid();
  const publicNo = code("C-");
  const dueAt = new Date(Date.now() + catMeta.response_sla_minutes * 60_000).toISOString();

  await db.query(
    `INSERT INTO tickets (
       id, public_no, org_id, order_id, category, taxonomy_code, state, priority, support_team,
       warehouse_id, subject, details, next_action_at, original_locale, source_channel, external_contact_channel
     ) VALUES ($1, $2, $3, $4, $5, $6, 'open', $7, $8, $9, $10, $11::jsonb, $12, $13, 'portal', 'portal')`,
    [
      ticketId,
      publicNo,
      orgId,
      resolvedOrderId,
      catMeta.legacy_category,
      catMeta.code,
      catMeta.default_priority,
      catMeta.default_team,
      resolvedWarehouseId,
      input.subject,
      JSON.stringify({
        ...(input.parcel_id ? { parcel_advice_id: input.parcel_id } : {}),
        ...(input.item_id ? { warehouse_item_id: input.item_id } : {}),
        ...(input.shipment_id ? { shipment_id: input.shipment_id } : {}),
        ...(input.report_id ? { business_report_id: input.report_id } : {}),
        ...(affectedReleaseId ? { affected_release_id: affectedReleaseId } : {}),
        ...(input.report_review_intent ? { report_review_intent: input.report_review_intent } : {}),
        ...(input.statement_id ? { statement_id: input.statement_id } : {}),
      }),
      dueAt,
      origLocale,
    ],
  );

  const eventId = uuid();
  await db.query(
    `INSERT INTO ticket_events (
       id, ticket_id, actor_type, actor_id, kind, visibility, source_channel, body,
       media_ids, original_locale, delivered_locale, delivered_body_snapshot
     ) VALUES ($1, $2, 'customer', $3, 'message', 'public', 'portal', $4, $5, $6, $6, $4)`,
    [eventId, ticketId, actor.id, input.message, mediaIds, origLocale],
  );

  const targetLocale: EnabledLocale = origLocale === "en-US" ? "zh-CN" : "en-US";
  await db.query(
    `INSERT INTO ticket_message_translations (
       ticket_event_id, ticket_id, org_id, direction, source_locale, target_locale,
       source_text_snapshot, translation_status, high_risk_flags
     ) VALUES ($1, $2, $3, 'inbound_customer', $4, $5, $6, 'pending', $7::text[])`,
    [eventId, ticketId, orgId, origLocale, targetLocale, input.message, detectSupportHighRiskFlags(input.message, catMeta.legacy_category)],
  );

  await recordLifecycleHistory(db, {
    ticketId,
    eventType: "created_by_customer",
    actorId: actor.id,
    toState: "open",
    details: { taxonomy_code: catMeta.code, order_id: resolvedOrderId },
  });
  await audit(db, actor, "customer_support_case_created", "tickets", ticketId, { public_no: publicNo });

  const staffRecipients = await resolveSupportQueueRecipients(db, null);
  if (staffRecipients.length > 0) {
    await emitCommunicationEvent(db, {
      sourceKind: "auto_event",
      eventType: "ticket.created",
      entityType: "tickets",
      entityId: ticketId,
      orderId: resolvedOrderId,
      orderPublicNo,
      dedupeKey: `ticket.created:${ticketId}`,
      metadata: { ticket_id: ticketId, public_no: publicNo, category: catMeta.legacy_category },
      createdBy: actor.id,
      channels: ["in_app"],
      recipients: staffRecipients,
    });
  }

  return { id: ticketId, public_no: publicNo, state: "open", revision: 1 };
}

export const customerConfirmOrReopenSchema = z.object({
  action: z.enum(["confirm_resolved", "reopen"]),
  revision: z.number().int().positive(),
  reason: z.string().trim().min(2).max(1000).optional(),
});

export async function customerConfirmOrReopenCase(
  db: DB,
  actor: Actor,
  ticketId: string,
  rawInput: unknown,
) {
  const orgId = organization(actor)!;
  const input = customerConfirmOrReopenSchema.parse(rawInput ?? {});
  const row = await one<{
    id: string;
    public_no: string;
    state: string;
    revision: number;
    assignee_id: string | null;
    merged_into_ticket_id: string | null;
    subject: string;
    category: string;
    taxonomy_code: string | null;
    support_team: string;
    priority: string;
    context: Record<string,unknown>;
    warehouse_id: string | null;
    order_id: string | null;
  }>(
    db,
    `SELECT id, public_no, state, revision, assignee_id, merged_into_ticket_id, subject, category, taxonomy_code, order_id, warehouse_id, support_team, priority,
            jsonb_strip_nulls(jsonb_build_object('parcel_advice_id',details->>'parcel_advice_id',
              'warehouse_item_id',details->>'warehouse_item_id','shipment_id',details->>'shipment_id',
              'business_report_id',details->>'business_report_id','statement_id',details->>'statement_id',
              'affected_release_id',details->>'affected_release_id',
              'report_review_intent',CASE WHEN details->>'report_review_intent' IN ('evidence_only','reinspection_request')
                THEN details->>'report_review_intent' END,
              'after_sales_kind',CASE WHEN details->>'after_sales_kind'='re_inspect' THEN 're_inspect' END,
              'reinspection_item_ids',CASE WHEN details->>'after_sales_kind'='re_inspect'
                AND jsonb_typeof(details->'reinspection_item_ids')='array' THEN details->'reinspection_item_ids' END
            )) AS context
     FROM tickets WHERE id = $1 AND org_id = $2 FOR UPDATE`,
    [ticketId, orgId],
  );
  revision(row.revision, input.revision);
  guard(
    !row.merged_into_ticket_id,
    "TICKET_REOPEN_FORBIDDEN",
    "Merged duplicate tickets cannot be reopened; continue on the primary support case.",
    409,
  );

  if (input.action === "confirm_resolved") {
    guard(row.state === "resolved", "INVALID_STATE", "Only resolved support cases can be confirmed closed.", 409);
    const gate = await ticketReviewGate(db, row.id, orgId, row.context);
    const resultId = gate.required ? await currentPublicReviewResult(db, row.id, orgId, gate) : null;
    guard(!gate.required || resultId, "INVALID_STATE",
      "No public result is available for this review. Reopen the case to request one.", 409);
    const updated = await one(
      db,
      `UPDATE tickets
       SET state = 'closed',
           closed_at = now(),
           closed_reason = COALESCE($2, 'Confirmed resolved by customer'),
           revision = revision + 1
       WHERE id = $1
       RETURNING id, public_no, state, revision`,
      [row.id, input.reason ?? null],
    );
    await recordLifecycleHistory(db, {
      ticketId: row.id,
      eventType: "customer_confirmed_closed",
      details: resultId ? { review_result_event_id: resultId } : {},
      actorId: actor.id,
      fromState: row.state,
      toState: "closed",
    });
    await audit(db, actor, "customer_confirm_case_closed", "tickets", row.id, {});
    return updated;
  }

  guard(input.reason && input.reason.trim().length >= 2, "INVALID_REQUEST", "Provide a follow-up reason to reopen.", 422);
  const origLocale = inferSupportLocale(input.reason!);

  // If closed, open a tracked linked follow-up case rather than mutating closed history or silently dropping input.
  if (row.state === "closed") {
    // The locked ticket, not a client-supplied replacement, is the source of
    // historical consent. Never rebuild scope from today's warehouse stock.
    const followId = uuid();
    const followNo = code("C-");
    // A linked case is new work. Only the original exact, enabled category
    // may route it; several unrelated categories share a legacy key. Without
    // that match keep the prior team/priority and the existing follow-up SLA.
    const policy = row.taxonomy_code ? (await db.query<{
      default_team: string; default_priority: string; response_sla_minutes: number;
    }>(
      "SELECT default_team, default_priority, response_sla_minutes FROM support_categories WHERE code=$1 AND legacy_category=$2 AND enabled FOR SHARE",
      [row.taxonomy_code, row.category],
    )).rows[0] : undefined;
    await db.query(
      `INSERT INTO tickets (
         id, public_no, org_id, order_id, category, taxonomy_code, state, priority, support_team,
         subject, details, next_action_at, original_locale, source_channel, external_contact_channel, warehouse_id
       ) VALUES ($1, $2, $3, $4, $5, $6, 'waiting_internal', $7, $8, $9, $10::jsonb,
                 now() + make_interval(mins => $11), $12, 'portal', 'portal', $13)`,
      [
        followId,
        followNo,
        orgId,
        row.order_id,
        row.category,
        row.taxonomy_code,
        policy?.default_priority ?? row.priority,
        policy?.default_team ?? row.support_team,
        `Follow-up: ${row.subject}`.slice(0, 150),
        JSON.stringify({ ...row.context, follow_up_of_ticket_id: row.id, follow_up_of_public_no: row.public_no }),
        policy?.response_sla_minutes ?? 12 * 60,
        origLocale,
        row.warehouse_id,
      ],
    );
    await db.query(
      `INSERT INTO ticket_events (
         id, ticket_id, actor_type, actor_id, kind, visibility, source_channel, body,
         original_locale, delivered_locale, delivered_body_snapshot
       ) VALUES ($1, $2, 'customer', $3, 'message', 'public', 'portal', $4, $5, $5, $4)`,
      [uuid(), followId, actor.id, input.reason!, origLocale],
    );
    await recordLifecycleHistory(db, {
      ticketId: followId,
      eventType: "created_followup_from_closed",
      actorId: actor.id,
      toState: "waiting_internal",
      details: { parent_ticket_id: row.id, parent_public_no: row.public_no },
    });
    const staffRecipients = await resolveSupportQueueRecipients(db, null);
    if (staffRecipients.length > 0) {
      await emitCommunicationEvent(db, {
        sourceKind: "auto_event",
        eventType: "ticket.created",
        entityType: "tickets",
        entityId: followId,
        orderId: row.order_id,
        orderPublicNo: null,
        dedupeKey: `ticket.created:${followId}`,
        metadata: { ticket_id: followId, public_no: followNo, category: row.category, parent_ticket_id: row.id },
        createdBy: actor.id,
        channels: ["in_app"],
        recipients: staffRecipients,
      });
    }
    return { id: followId, public_no: followNo, state: "waiting_internal", follow_up_created: true, parent_ticket_id: row.id };
  }

  guard(row.state === "resolved", "INVALID_STATE", "Only resolved support cases can be reopened.", 409);
  const owner = (await activeTicketOwner(db, row.assignee_id))?.id ?? null;
  const reopened = await one(
    db,
    `UPDATE tickets
     SET state = 'waiting_internal', assignee_id = $2,
         reopen_count = reopen_count + 1,
         next_action_at = now() + interval '12 hours',
         revision = revision + 1
     WHERE id = $1
     RETURNING id, public_no, state, reopen_count, revision`,
    [row.id, owner],
  );
  await db.query(
    `INSERT INTO ticket_events (
       id, ticket_id, actor_type, actor_id, kind, visibility, source_channel, body,
       original_locale, delivered_locale, delivered_body_snapshot
     ) VALUES ($1, $2, 'customer', $3, 'message', 'public', 'portal', $4, $5, $5, $4)`,
    [uuid(), row.id, actor.id, input.reason!, origLocale],
  );
  await recordLifecycleHistory(db, {
    ticketId: row.id,
    eventType: "customer_reopened",
    actorId: actor.id,
    fromState: row.state,
    toState: "waiting_internal",
    fromAssigneeId: row.assignee_id, toAssigneeId: owner,
    details: { reason: input.reason },
  });
  const staffRecipients = await resolveSupportQueueRecipients(db, owner);
  if (staffRecipients.length > 0) {
    await emitCommunicationEvent(db, {
      sourceKind: "auto_event",
      eventType: "ticket.customer_replied",
      entityType: "tickets",
      entityId: row.id,
      dedupeKey: `ticket.reopened:${row.id}:r${row.revision + 1}`,
      metadata: { ticket_id: row.id, public_no: row.public_no, reopened: true },
      createdBy: actor.id,
      channels: ["in_app"],
      recipients: staffRecipients,
    });
  }
  return reopened;
}

// ---------- 2. Staff 3-Pane Support Workbench Overview, Queue & Proactive Creation (COM19, COM21) ----------

export async function getStaffSupportOverview(db: DB, actor: Actor) {
  role(actor, ...staffAccess.orders);
  const kpis = (
    await db.query<{
      total_open: number;
      unassigned_count: number;
      my_open_count: number;
      waiting_customer_count: number;
      waiting_internal_count: number;
      overdue_count: number;
      resolved_count: number;
      closed_count: number;
      reopened_tickets_count: number;
      human_replied_count: number;
      avg_first_human_reply_minutes: number | null;
      avg_resolution_minutes: number | null;
    }>(
      `SELECT
         count(*) FILTER (WHERE state IN ('open', 'waiting_customer', 'waiting_internal'))::int AS total_open,
         count(*) FILTER (WHERE state IN ('open', 'waiting_customer', 'waiting_internal') AND assignee_id IS NULL)::int AS unassigned_count,
         count(*) FILTER (WHERE state IN ('open', 'waiting_customer', 'waiting_internal') AND assignee_id = $1)::int AS my_open_count,
         count(*) FILTER (WHERE state = 'waiting_customer')::int AS waiting_customer_count,
         count(*) FILTER (WHERE state = 'waiting_internal')::int AS waiting_internal_count,
         count(*) FILTER (WHERE state IN ('open', 'waiting_customer', 'waiting_internal') AND next_action_at IS NOT NULL AND next_action_at < now())::int AS overdue_count,
         count(*) FILTER (WHERE state = 'resolved')::int AS resolved_count,
         count(*) FILTER (WHERE state = 'closed')::int AS closed_count,
         count(*) FILTER (WHERE reopen_count > 0)::int AS reopened_tickets_count,
         count(*) FILTER (WHERE first_human_reply_at IS NOT NULL)::int AS human_replied_count,
         round(avg(extract(epoch from (first_human_reply_at - created_at)) / 60.0) FILTER (WHERE first_human_reply_at IS NOT NULL))::int AS avg_first_human_reply_minutes,
         round(avg(extract(epoch from (resolved_at - created_at)) / 60.0) FILTER (WHERE resolved_at IS NOT NULL))::int AS avg_resolution_minutes
       FROM tickets`,
      [actor.id],
    )
  ).rows[0]!;

  return {
    kpis,
    metric_definitions: {
      avg_first_human_reply_minutes:
        "Mean minutes from ticket.created_at to first_human_reply_at (auto-acknowledgements excluded; null when zero human replies exist).",
      avg_resolution_minutes:
        "Mean minutes from ticket.created_at to resolved_at across resolved tickets (null when none resolved).",
      overdue_count:
        "Active open/waiting tickets whose SLA deadline next_action_at is strictly in the past.",
    },
  };
}

export const staffSupportQueueQuerySchema = z.object({
  tab: z.enum(["all", "mine", "unassigned", "waiting_customer", "waiting_internal", "overdue", "resolved"]).default("all"),
  state: z.enum(["open", "waiting_customer", "waiting_internal", "resolved", "closed"]).optional(),
  category: z.string().trim().max(60).optional(),
  taxonomy_code: z.string().trim().max(48).optional(),
  priority: z.enum(PRIORITY_VALUES).optional(),
  assignee_id: z.uuid().optional(),
  warehouse_id: z.uuid().optional(),
  source_channel: z.string().trim().max(40).optional(),
  q: z.string().trim().max(100).default(""),
  sort: z.enum(["sla_asc", "created_desc", "priority_desc"]).default("sla_asc"),
  page: z.coerce.number().int().min(1).max(1000).default(1),
});

export async function searchStaffSupportQueue(db: DB, actor: Actor, rawQuery: unknown = {}) {
  role(actor, ...staffAccess.orders);
  const q = staffSupportQueueQuerySchema.parse(rawQuery ?? {});
  const pageSize = 25;
  const orderBy =
    q.sort === "created_desc"
      ? "k.created_at DESC, k.id DESC"
      : q.sort === "priority_desc"
        ? "CASE k.priority WHEN 'urgent' THEN 0 WHEN 'high' THEN 1 WHEN 'normal' THEN 2 ELSE 3 END ASC, k.next_action_at ASC NULLS LAST, k.created_at DESC"
        : "k.next_action_at ASC NULLS LAST, k.created_at DESC, k.id ASC";

  const rows = (
    await db.query(
      `SELECT k.id, k.public_no, k.subject, k.category, k.taxonomy_code, k.state, k.priority, k.support_team,
              k.warehouse_id, k.source_channel, k.external_contact_channel, k.assignee_id, u.display_name AS assignee,
              k.created_at, k.next_action_at, k.next_follow_up_at, k.first_human_reply_at, k.resolved_at,
              k.reopen_count, k.merged_into_ticket_id,
              o.public_no AS order_number, o.state AS order_state,
              crp.user_id AS customer_user_id, crp.receiving_code, cu.display_name AS customer_name,
              (k.next_action_at IS NOT NULL AND k.next_action_at < now() AND k.state IN ('open','waiting_customer','waiting_internal')) AS is_overdue,
              (SELECT e.actor_type FROM ticket_events e WHERE e.ticket_id = k.id AND e.visibility = 'public' AND e.kind = 'message' ORDER BY e.created_at DESC LIMIT 1) AS last_public_actor_type,
              (SELECT left(e.body, 140) FROM ticket_events e WHERE e.ticket_id = k.id AND e.kind = 'message' ORDER BY e.created_at DESC LIMIT 1) AS latest_message
       FROM tickets k
       LEFT JOIN users u ON u.id = k.assignee_id
       LEFT JOIN orders o ON o.id = k.order_id AND o.org_id = k.org_id
       LEFT JOIN customer_receiving_profiles crp ON crp.org_id = k.org_id
       LEFT JOIN users cu ON cu.id = crp.user_id
       WHERE ($1::text = 'all'
              OR ($1 = 'mine' AND k.assignee_id = $2::uuid AND k.state IN ('open','waiting_customer','waiting_internal'))
              OR ($1 = 'unassigned' AND k.assignee_id IS NULL AND k.state IN ('open','waiting_customer','waiting_internal'))
              OR ($1 = 'waiting_customer' AND k.state = 'waiting_customer')
              OR ($1 = 'waiting_internal' AND k.state = 'waiting_internal')
              OR ($1 = 'overdue' AND k.next_action_at IS NOT NULL AND k.next_action_at < now() AND k.state IN ('open','waiting_customer','waiting_internal'))
              OR ($1 = 'resolved' AND k.state IN ('resolved','closed')))
         AND ($3::text IS NULL OR k.state = $3)
         AND ($4::text IS NULL OR k.category = $4)
         AND ($5::text IS NULL OR k.taxonomy_code = $5)
         AND ($6::text IS NULL OR k.priority = $6)
         AND ($7::uuid IS NULL OR k.assignee_id = $7)
         AND ($8::uuid IS NULL OR k.warehouse_id = $8)
         AND ($9::text IS NULL OR k.source_channel = $9)
         AND ($10::text = ''
              OR k.public_no ILIKE '%' || $10 || '%'
              OR coalesce(o.public_no, '') ILIKE '%' || $10 || '%'
              OR coalesce(crp.receiving_code, '') ILIKE '%' || $10 || '%'
              OR coalesce(cu.display_name, '') ILIKE '%' || $10 || '%'
              OR k.subject ILIKE '%' || $10 || '%'
              OR EXISTS (
                SELECT 1 FROM ticket_events ev
                WHERE ev.ticket_id = k.id AND ev.kind IN ('message', 'internal_note') AND ev.body ILIKE '%' || $10 || '%'
              ))
       ORDER BY ${orderBy}
       LIMIT $11 OFFSET $12`,
      [
        q.tab,
        actor.id,
        q.state ?? null,
        q.category ?? null,
        q.taxonomy_code ?? null,
        q.priority ?? null,
        q.assignee_id ?? null,
        q.warehouse_id ?? null,
        q.source_channel ?? null,
        q.q,
        pageSize + 1,
        (q.page - 1) * pageSize,
      ],
    )
  ).rows;

  return {
    rows: rows.slice(0, pageSize),
    page: q.page,
    has_more: rows.length > pageSize,
  };
}

export async function getStaffTicketWorkbenchDetail(db: DB, actor: Actor, ticketId: string) {
  role(actor, ...staffAccess.orders);
  const pickupReview=await pickupFinanceReview(db,actor,ticketId);
  const base = await caseDetail(db, actor, ticketId, null);

  const {review_context,...meta} = (
    await db.query<{
      review_context:Record<string,unknown>;
      org_id: string | null;
      order_id: string | null;
      priority: string;
      support_team: string;
      warehouse_id: string | null;
      taxonomy_code: string | null;
      waiting_reason: string | null;
      next_follow_up_at: Date | null;
      escalation_user_id: string | null;
      first_human_reply_at: Date | null;
      reopen_count: number;
      closed_at: Date | null;
      closed_reason: string | null;
      merged_into_ticket_id: string | null;
      external_contact_channel: string | null;
      external_reference: string | null;
      actual_communicated_at: Date | null;
      actual_communicated_at_unknown: boolean;
    }>(
      `SELECT details AS review_context, org_id, order_id, priority, support_team, warehouse_id, taxonomy_code,
              waiting_reason, next_follow_up_at, escalation_user_id, first_human_reply_at,
              reopen_count, closed_at, closed_reason, merged_into_ticket_id,
              external_contact_channel, external_reference, actual_communicated_at, actual_communicated_at_unknown
       FROM tickets WHERE id = $1`,
      [ticketId],
    )
  ).rows[0]!;

  const eventExtras = (
    await db.query<{
      id: string;
      visibility: string;
      source_channel: string;
      actual_communicated_at: Date | null;
      actual_communicated_at_unknown: boolean;
      external_reference: string | null;
      delivered_locale: string | null;
      delivered_body_snapshot: string | null;
      high_risk_flags: string[];
      translation_confirmed_by: string | null;
      translation_confirmed_at: Date | null;
    }>(
      `SELECT id, visibility, source_channel, actual_communicated_at, actual_communicated_at_unknown,
              external_reference, delivered_locale, delivered_body_snapshot, high_risk_flags,
              translation_confirmed_by, translation_confirmed_at
       FROM ticket_events WHERE ticket_id = $1`,
      [ticketId],
    )
  ).rows;
  const extraByEventId = new Map(eventExtras.map((e) => [e.id, e]));

  const translations = (
    await db.query<{
      id: string;
      ticket_event_id: string;
      direction: string;
      source_text_snapshot: string;
      source_locale: string;
      target_locale: string;
      machine_translation: string | null;
      human_revised_translation: string | null;
      effective_translation: string | null;
      translation_status: string;
      high_risk_flags: string[];
      requires_human_confirmation: boolean;
      reviewed_by: string | null;
      reviewed_at: Date | null;
      usage_cost_cents: number | null;
      cost_basis: string;
      frozen_sent_snapshot: string | null;
      frozen_at: Date | null;
    }>(
      `SELECT id, ticket_event_id, direction, source_locale, target_locale, source_text_snapshot,
              machine_translation, human_revised_translation, effective_translation,
              translation_status, high_risk_flags, requires_human_confirmation,
              reviewed_by, reviewed_at, usage_cost_cents, cost_basis, frozen_sent_snapshot, frozen_at
       FROM ticket_message_translations WHERE ticket_id = $1 ORDER BY created_at DESC`,
      [ticketId],
    )
  ).rows;
  const transByEventId = new Map<string, typeof translations>();
  for (const t of translations) {
    const list = transByEventId.get(t.ticket_event_id) ?? [];
    list.push(t);
    transByEventId.set(t.ticket_event_id, list);
  }

  const enrichedEvents = (base.events as Array<Record<string, unknown> & { id: string }>).map((ev) => ({
    ...ev,
    ...(extraByEventId.get(ev.id) ?? {}),
    translations: transByEventId.get(ev.id) ?? [],
  }));

  const draft = (
    await db.query(
      `SELECT mode, body, target_locale, translated_preview, updated_at
       FROM ticket_drafts WHERE ticket_id = $1 AND staff_user_id = $2`,
      [ticketId, actor.id],
    )
  ).rows[0] ?? null;

  let customer360: Record<string, unknown> | null = null;
  if (meta.org_id && !pickupReview) {
    const waRow = (
      await db.query<{ verification_status: string; consent_status: string; masked_phone: string }>(
        `SELECT c.verification_status, c.consent_status, c.masked_phone
         FROM customer_whatsapp_contacts c
         WHERE c.org_id = $1 LIMIT 1`,
        [meta.org_id],
      )
    ).rows[0] ?? null;
    const recentOrders = (
      await db.query(
        `SELECT id, public_no, state, created_at FROM orders WHERE org_id = $1 ORDER BY created_at DESC LIMIT 5`,
        [meta.org_id],
      )
    ).rows;
    const activeItemsCount =
      (
        await db.query<{ cnt: number }>(
          `SELECT count(*)::int AS cnt FROM warehouse_items WHERE org_id = $1 AND parent_item_id IS NULL AND custody_state NOT IN ('outbound','disposed')`,
          [meta.org_id],
        )
      ).rows[0]?.cnt ?? 0;
    const openStatements = (
      await db.query(
        `SELECT id, statement_no, currency, total_cents, state, expires_at
         FROM billing_statements s WHERE s.org_id = $1
           AND NOT EXISTS (SELECT FROM billing_payment_intents p WHERE p.statement_id=s.id AND p.org_id=s.org_id
             AND ${cancelledPickupPaymentSql})
         ORDER BY created_at DESC LIMIT 5`,
        [meta.org_id],
      )
    ).rows;
    const recentReports = (
      await db.query(
        `SELECT r.id, r.report_code, r.order_id, r.current_fact_version
         FROM report_business_reports r WHERE r.org_id = $1 ORDER BY r.created_at DESC LIMIT 5`,
        [meta.org_id],
      )
    ).rows;
    const recentShipments = (
      await db.query(
        `SELECT s.id, s.tracking_norm, s.state
         FROM shipments s JOIN dispatch_batches b ON b.id = s.batch_id
         WHERE b.org_id = $1 ORDER BY s.shipped_at DESC NULLS LAST, s.id DESC LIMIT 5`,
        [meta.org_id],
      )
    ).rows;
    customer360 = {
      whatsapp: waRow,
      recent_orders: recentOrders,
      active_items_count: activeItemsCount,
      open_statements: openStatements,
      recent_reports: recentReports,
      recent_shipments: recentShipments,
    };
  }

  const collaborations = (
    await db.query(
      `SELECT c.*, u.display_name AS assigned_user_name, cu.display_name AS creator_name,
              case when rc.id is not null and ($2::text[] is null or exists (
                select 1 from report_business_reports br join report_fact_versions f on f.business_report_id=br.id
                where br.id=rc.business_report_id and br.org_id=rc.org_id and f.id=rc.affected_fact_version_id
                  and ${reportWarehouseSql}=any($2))) then ${reinspectionSummarySql("rc")} end as reinspection,
              coalesce(rc.case_code, bs.statement_no, rs.statement_no) AS linked_code,
              coalesce(rc.status, bs.state, rf.state) AS linked_state,
              coalesce(bs.total_cents,rf.amount_cents) AS linked_amount_cents,
              coalesce(bs.currency,rf.currency) AS linked_currency
       FROM ticket_collaborations c
       LEFT JOIN report_correction_cases rc ON c.linked_entity_type = 'report_correction_cases'
            AND rc.id::text = c.linked_entity_id AND rc.org_id = c.org_id
       LEFT JOIN billing_statements bs ON c.linked_entity_type = 'billing_statements'
            AND bs.id::text = c.linked_entity_id AND bs.org_id = c.org_id
       LEFT JOIN billing_refunds rf ON c.linked_entity_type = 'billing_refunds'
            AND rf.id::text = c.linked_entity_id AND rf.org_id = c.org_id
       LEFT JOIN billing_statements rs ON rs.id = rf.statement_id AND rs.org_id = rf.org_id
       LEFT JOIN users u ON u.id = c.assigned_user_id
       LEFT JOIN users cu ON cu.id = c.created_by
       WHERE c.ticket_id = $1
       ORDER BY c.created_at DESC`,
      [ticketId,await resolveScopedWarehouses(db,actor)],
    )
  ).rows;

  const eligibleReports = meta.org_id && !pickupReview ? (await db.query(
    `select br.id,br.report_code,f.fact_version current_fact_version,o.public_no order_no,
       rel.id affected_release_id,rel.release_code,coalesce(ov.status,'published') release_status
     from tickets k join report_business_reports br on br.org_id=k.org_id and (k.order_id is null or k.order_id=br.order_id)
     join orders o on o.id=br.order_id and o.org_id=br.org_id
     join report_publish_releases rel on rel.business_report_id=br.id and rel.org_id=br.org_id and rel.order_id=o.id
     join report_fact_versions f on f.id=rel.fact_version_id and f.business_report_id=br.id and f.org_id=br.org_id and f.fact_hash=rel.fact_hash
     left join lateral (select s.status from report_release_status_overrides s
       where s.release_id=rel.id order by s.created_at desc,s.id desc limit 1) ov on true
     where k.id=$1 and rel.release_kind<>'supplemental_locale'
       and ($2::text[] is null or ${reportWarehouseSql}=any($2))
       and (k.details->>'business_report_id' is null or k.details->>'business_report_id'=br.id::text)
       and (k.details->>'affected_release_id' is null or k.details->>'affected_release_id'=rel.id::text)
       and (coalesce(k.details->>'after_sales_kind','')<>'re_inspect' and k.details->>'warehouse_item_id' is null or exists (
         select 1 from order_line_item_links a where a.order_line_id=br.order_line_id and a.org_id=br.org_id
           and a.unlinked_at is null and a.linked_at<=rel.published_at
           and ${frozenReportItemSql}
           and (k.details->>'warehouse_item_id' is null or k.details->>'warehouse_item_id'=a.item_id::text)
           and (coalesce(k.details->>'after_sales_kind','')<>'re_inspect' or (k.details->'reinspection_item_ids') ? a.item_id::text)
       ))
     order by rel.published_at desc,rel.id desc limit 100`, [ticketId,await resolveScopedWarehouses(db,actor)],
  )).rows : [];
  const eligibleRefunds = meta.org_id && !pickupReview ? (await db.query(
    `SELECT p.id, p.currency, p.created_at, s.statement_no,
       p.amount_cents - COALESCE((SELECT sum(r.amount_cents) FROM billing_refunds r
         WHERE r.payment_intent_id=p.id AND r.state IN ('requested','approved','succeeded')),0)::integer AS available_cents
     FROM billing_payment_intents p JOIN billing_statements s ON s.id=p.statement_id AND s.org_id=p.org_id
     WHERE p.org_id=$1 AND p.state IN ('succeeded','partially_refunded')
       AND NOT (${cancelledPickupPaymentSql})
       AND EXISTS (SELECT 1 FROM billing_payment_allocations a JOIN receivable_obligations ro ON ro.id=a.obligation_id
         WHERE a.payment_intent_id=p.id AND ro.org_id=$1 AND ($2::uuid IS NULL OR ro.order_id=$2))
     ORDER BY p.created_at DESC LIMIT 100`, [meta.org_id,meta.order_id],
  )).rows.filter(r=>r.available_cents>0) : [];
  const lifecycleHistory = (
    await db.query(
      `SELECT h.*, u.display_name AS actor_name
       FROM ticket_lifecycle_history h
       LEFT JOIN users u ON u.id = h.actor_id
       WHERE h.ticket_id = $1
       ORDER BY h.created_at ASC`,
      [ticketId],
    )
  ).rows;

  const mergedChildren = (
    await db.query(
      `SELECT t.id, t.public_no, t.subject, l.reason, l.merged_at
       FROM ticket_merge_links l
       JOIN tickets t ON t.id = l.source_ticket_id
       WHERE l.target_ticket_id = $1`,
      [ticketId],
    )
  ).rows;

  const categories = (
    await db.query(`SELECT * FROM support_categories WHERE enabled = true ORDER BY sort_order ASC`)
  ).rows;
  const quickReplies = (await db.query(
    `SELECT * FROM (SELECT DISTINCT ON (code) * FROM support_quick_replies
      ORDER BY code, version DESC) newest WHERE enabled ORDER BY code`,
  )).rows;
  const duplicateCandidates = pickupReview ? [] : await eligibleDuplicateTargets(db, actor, ticketId, meta.org_id, review_context);

  return {
    ...base,
    ...meta,
    follow_up_requires_reinspection_approval:followUpNeedsReinspectionApproval(review_context),
    events: enrichedEvents,
    draft,
    customer_360: customer360,
    duplicate_candidates: duplicateCandidates,
    eligible_reports: eligibleReports,
    eligible_refunds: eligibleRefunds,
    ...(pickupReview ? {
      pickup_cancellation_review:pickupReview, source:null, linked_payment_id:null, linked_charge_item_id:null,
    } : {}),
    // Historical links can predate the scoped workflow. Preserve the record
    // and state, but never borrow a generic case's unverified billing link.
    collaborations: pickupReview ? collaborations.map(c=>
      ["billing_refunds","billing_statements"].includes(c.linked_entity_type)
        ? {...c,linked_entity_id:null,linked_code:null,linked_amount_cents:null,linked_currency:null}
        : c) : collaborations,
    lifecycle_history: pickupReview ? lifecycleHistory.map(h=>
      ["billing_refunds","billing_statements"].includes(h.details?.linked_entity_type)
        ? {...h,details:{...h.details,linked_entity_id:null}} : h) : lifecycleHistory,
    merged_children: mergedChildren,
    categories,
    quick_replies: quickReplies,
  };
}

export const proactiveCreateStaffTicketSchema = z.object({
  source_channel: z
    .enum(["staff_proactive", "email_manual", "whatsapp_manual", "system_exception", "public_inquiry"])
    .default("staff_proactive"),
  customer_user_id: z.uuid().optional(),
  org_id: z.uuid().optional(),
  contact_email: z.string().trim().toLowerCase().pipe(z.email().max(254)).optional(),
  order_id: z.uuid().optional(),
  taxonomy_code: z.string().trim().min(2).max(48).optional(),
  category: z.enum(LEGACY_CATEGORIES).optional(),
  priority: z.enum(PRIORITY_VALUES).optional(),
  assignee_id: z.uuid().nullable().optional(),
  subject: z.string().trim().min(2).max(150),
  body: z.string().trim().min(2).max(2000),
  send_initial_public_reply: z.boolean().default(false),
  confirm_high_risk: z.boolean().default(false),
  external_reference: z.string().trim().max(160).optional(),
  actual_communicated_at: z.string().datetime().optional(),
  actual_communicated_at_unknown: z.boolean().default(false),
  dedupe_key: z.string().trim().min(2).max(160).optional(),
});

export async function proactiveCreateStaffTicket(db: DB, actor: Actor, rawInput: unknown) {
  role(actor, ...STAFF_SUPPORT_ROLES);
  const input = proactiveCreateStaffTicketSchema.parse(rawInput ?? {});

  // Dedupe repeat creation when dedupe_key matches an existing ticket for the same org/customer
  if (input.dedupe_key) {
    const existing = (
      await db.query<{ id: string; public_no: string; state: string }>(
        `SELECT id, public_no, state FROM tickets WHERE dedupe_key = $1`,
        [input.dedupe_key],
      )
    ).rows[0];
    if (existing) return { ...existing, deduplicated: true };
  }

  let orgId: string | null = input.org_id ?? null;
  let customerUserId: string | null = input.customer_user_id ?? null;
  if (customerUserId && !orgId) {
    const prof = (
      await db.query<{ org_id: string }>(`SELECT org_id FROM customer_receiving_profiles WHERE user_id = $1`, [customerUserId])
    ).rows[0];
    guard(prof, "NOT_FOUND", "Customer profile not found for customer_user_id.", 404);
    orgId = prof.org_id;
  } else if (orgId && !customerUserId) {
    const prof = (
      await db.query<{ user_id: string }>(`SELECT user_id FROM customer_receiving_profiles WHERE org_id = $1`, [orgId])
    ).rows[0];
    guard(prof, "NOT_FOUND", "Organization customer profile not found.", 404);
    customerUserId = prof.user_id;
  }

  if (orgId && customerUserId) {
    const match=await db.query("SELECT 1 FROM customer_receiving_profiles WHERE user_id=$1 AND org_id=$2",[customerUserId,orgId]);
    guard(match.rowCount,"CROSS_TENANT_FORBIDDEN","Customer and organization do not match.",403);
  }
  if (input.order_id) guard(orgId,"CASE_CONTACT_REQUIRED","Choose a verified account before linking its order.",409);

  // Must explicitly target either an identified customer/org OR a verified visitor email (never guess owner from unverified external number).
  guard(
    Boolean(orgId || input.contact_email),
    "INVALID_REQUEST",
    "Specify an identified customer account or visitor contact_email; cannot guess owner from unknown external contact.",
    422,
  );

  let orderWarehouseId: string | null = null;
  let orderPublicNo: string | null = null;
  if (input.order_id) {
    const ord = (
      await db.query<{ id: string; org_id: string; public_no: string }>(
        `SELECT id, org_id, public_no FROM orders WHERE id = $1`,
        [input.order_id],
      )
    ).rows[0];
    guard(ord, "NOT_FOUND", "Referenced order not found.", 404);
    guard(!orgId || ord.org_id === orgId, "CROSS_TENANT_FORBIDDEN", "Referenced order belongs to a different customer.", 403);
    orgId = ord.org_id;
    orderPublicNo = ord.public_no;
    orderWarehouseId =
      (
        await db.query<{ warehouse_id: string | null }>(
          `SELECT COALESCE(sl.warehouse_id, p.warehouse_id) AS warehouse_id
           FROM order_line_item_links l
           JOIN order_lines ol ON ol.id = l.order_line_id
           JOIN warehouse_items w ON w.id = l.item_id
           LEFT JOIN storage_locations sl ON sl.id = w.location_id
           LEFT JOIN packages p ON p.id = w.package_id
           WHERE ol.order_id = $1 AND l.unlinked_at IS NULL
           ORDER BY l.linked_at DESC LIMIT 1`,
          [input.order_id],
        )
      ).rows[0]?.warehouse_id ?? null;
  }

  const assigneeId = input.assignee_id ?? actor.id;
  guard(await activeTicketOwner(db, assigneeId), "ASSIGNEE_INVALID", "Assignee must be an active support or super_admin staff member.", 422);

  if (input.send_initial_public_reply && !orgId) {
    guard(
      false,
      "CASE_CONTACT_REQUIRED",
      "Public portal reply requires a registered customer account; log external visitor follow-up as internal record.",
      409,
    );
  }

  const catMeta = await resolveSupportCategoryMeta(db, input.taxonomy_code, input.category ?? "non_standard_quote");
  const priority = input.priority ?? catMeta.default_priority;
  const origLocale = inferSupportLocale(input.body);
  const risk = input.send_initial_public_reply ? detectSupportHighRiskFlags(input.body,catMeta.legacy_category) : [];
  guard(!risk.length || input.confirm_high_risk,"HIGH_RISK_REPLY_CONFIRMATION_REQUIRED",
    "Review and explicitly confirm the initial public reply.",409);
  const ticketId = uuid();
  const publicNo = code("C-");
  const isManualExternal = input.source_channel === "email_manual" || input.source_channel === "whatsapp_manual";
  const initialState = input.send_initial_public_reply ? "waiting_customer" : "open";
  const dueAt = new Date(Date.now() + catMeta.response_sla_minutes * 60_000).toISOString();

  await db.query(
    `INSERT INTO tickets (
       id, public_no, org_id, order_id, category, taxonomy_code, state, priority, support_team,
       warehouse_id, assignee_id, subject, details, next_action_at, original_locale, source_channel,
       external_contact_channel, external_reference, actual_communicated_at, actual_communicated_at_unknown,
       first_human_reply_at, dedupe_key
     ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13::jsonb, $14, $15, $16, $16, $17, $18, $19, $20, $21)`,
    [
      ticketId,
      publicNo,
      orgId,
      input.order_id ?? null,
      catMeta.legacy_category,
      catMeta.code,
      initialState,
      priority,
      catMeta.default_team,
      orderWarehouseId,
      assigneeId,
      input.subject,
      JSON.stringify({
        proactive: true,
        ...(input.contact_email ? { contact_email: input.contact_email, public_inquiry: !orgId } : {}),
        ...(isManualExternal ? { manual_external_log: true, channel: input.source_channel } : {}),
      }),
      dueAt,
      origLocale,
      input.source_channel,
      input.external_reference ?? null,
      input.actual_communicated_at ?? null,
      Boolean(input.actual_communicated_at_unknown || (!input.actual_communicated_at && isManualExternal)),
      input.send_initial_public_reply ? new Date().toISOString() : null,
      input.dedupe_key ?? null,
    ],
  );

  // Manual external logs NEVER auto-publish to customer unless explicitly confirmed as public reply
  const eventKind = input.send_initial_public_reply ? "message" : "internal_note";
  const visibility = input.send_initial_public_reply ? "public" : "internal";
  const eventSourceChannel =
    input.source_channel === "email_manual" || input.source_channel === "whatsapp_manual"
      ? input.source_channel
      : "staff_portal";
  const evId = uuid();
  await db.query(
    `INSERT INTO ticket_events (
       id, ticket_id, actor_type, actor_id, kind, visibility, source_channel,
       actual_communicated_at, actual_communicated_at_unknown, external_reference,
       body, original_locale, delivered_locale, delivered_body_snapshot, high_risk_flags, translation_confirmed_by, translation_confirmed_at
     ) VALUES ($1, $2, 'staff', $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14::text[], $15, CASE WHEN $15::uuid IS NULL THEN NULL ELSE now() END)`,
    [
      evId,
      ticketId,
      actor.id,
      eventKind,
      visibility,
      eventSourceChannel,
      input.actual_communicated_at ?? null,
      Boolean(input.actual_communicated_at_unknown || (!input.actual_communicated_at && isManualExternal)),
      input.external_reference ?? null,
      input.body,
      origLocale,
      input.send_initial_public_reply ? origLocale : null,
      input.send_initial_public_reply ? input.body : null,
      risk, input.send_initial_public_reply && input.confirm_high_risk ? actor.id : null,
    ],
  );

  await recordLifecycleHistory(db, {
    ticketId,
    eventType: "proactive_created",
    actorId: actor.id,
    toState: initialState,
    toAssigneeId: assigneeId,
    details: { source_channel: input.source_channel, public_reply: input.send_initial_public_reply },
  });
  await audit(db, actor, "proactive_create_ticket", "tickets", ticketId, {
    public_no: publicNo,
    source_channel: input.source_channel,
    send_initial_public_reply: input.send_initial_public_reply,
  });

  if (input.send_initial_public_reply && customerUserId && orgId) {
    await emitCommunicationEvent(db, {
      sourceKind: "auto_event",
      eventType: "ticket.reply",
      entityType: "tickets",
      entityId: ticketId,
      orderId: input.order_id ?? null,
      orderPublicNo,
      dedupeKey: `ticket.reply:${ticketId}:init`,
      metadata: { ticket_id: ticketId, public_no: publicNo },
      createdBy: actor.id,
      channels: ["in_app", "email"],
      recipients: [{ userId: customerUserId, kind: "customer", orgId }],
    });
  }

  return { id: ticketId, public_no: publicNo, state: initialState, visibility };
}

// ---------- 3. Drafts, Metadata, Batch Assign, Merge & Controlled Reopen ----------

export const saveDraftSchema = z.object({
  mode: z.enum(["public_reply", "internal_note"]),
  body: z.string().max(2000),
  target_locale: z.enum(["en-US", "zh-CN"]).nullable().optional(),
  translated_preview: z.string().max(4000).nullable().optional(),
});

export async function saveStaffTicketDraft(db: DB, actor: Actor, ticketId: string, rawInput: unknown) {
  role(actor, ...staffAccess.orders);
  const input = saveDraftSchema.parse(rawInput ?? {});
  const t = (await db.query(`SELECT id,state,assignee_id FROM tickets WHERE id = $1 FOR UPDATE`, [ticketId])).rows[0];
  guard(t, "NOT_FOUND", "Ticket not found.", 404);
  guard(!["resolved","closed"].includes(t.state), "CASE_CLOSED", "This case is closed.",409);
  guard(t.assignee_id===actor.id || actor.roles.includes("super_admin"), "CASE_ASSIGNED", "Claim this case before saving.",409);
  guard(input.mode!=="internal_note" || (!input.translated_preview && !input.target_locale),
    "INTERNAL_NOTE_TRANSLATION_FORBIDDEN","Internal notes cannot have a translation or target language.",409);
  const row = await one(
    db,
    `INSERT INTO ticket_drafts (ticket_id, staff_user_id, mode, body, target_locale, translated_preview, updated_at)
     VALUES ($1, $2, $3, $4, $5, $6, now())
     ON CONFLICT (ticket_id, staff_user_id) DO UPDATE SET
       mode = excluded.mode,
       body = excluded.body,
       target_locale = excluded.target_locale,
       translated_preview = excluded.translated_preview,
       updated_at = now()
     RETURNING ticket_id, mode, body, target_locale, translated_preview, updated_at`,
    [ticketId, actor.id, input.mode, input.body, input.target_locale ?? null, input.translated_preview ?? null],
  );
  return row;
}

export const batchAssignTicketsSchema = z.object({
  ticket_ids: z.array(z.uuid()).min(1).max(200),
  assignee_id: z.uuid().nullable(),
  reason: z.string().trim().max(300).optional(),
});

export async function batchAssignStaffTickets(db: DB, actor: Actor, rawInput: unknown) {
  role(actor, ...STAFF_SUPPORT_ROLES);
  const input = batchAssignTicketsSchema.parse(rawInput ?? {});
  const ids = [...new Set(input.ticket_ids)].sort();
  guard(ids.length <= 50, "SUPPORT_BATCH_LIMIT_EXCEEDED", "Batch ticket assignment is limited to at most 50 tickets.", 422);

  const locked = (
    await db.query<{ id: string; state: string; assignee_id: string | null; merged_into_ticket_id: string | null }>(
      `SELECT id, state, assignee_id, merged_into_ticket_id FROM tickets WHERE id = ANY($1::uuid[]) ORDER BY id ASC FOR UPDATE`,
      [ids],
    )
  ).rows;
  guard(locked.length === ids.length, "NOT_FOUND", "One or more selected tickets do not exist.", 404);

  if (input.assignee_id) {
    guard(await activeTicketOwner(db, input.assignee_id), "ASSIGNEE_INVALID", "Target assignee must be an active support or super_admin user.", 422);
  }

  const updatedIds: string[] = [];
  const skippedIds: string[] = [];
  for (const row of locked) {
    if (row.state === "closed" || row.merged_into_ticket_id) {
      skippedIds.push(row.id);
      continue;
    }
    await db.query(`UPDATE tickets SET assignee_id = $2, revision = revision + 1 WHERE id = $1`, [row.id, input.assignee_id]);
    await recordLifecycleHistory(db, {
      ticketId: row.id,
      eventType: "batch_assigned",
      actorId: actor.id,
      fromState: row.state,
      toState: row.state,
      fromAssigneeId: row.assignee_id,
      toAssigneeId: input.assignee_id,
      details: { reason: input.reason ?? null },
    });
    updatedIds.push(row.id);
  }
  await audit(db, actor, "batch_assign_tickets", "tickets", null, {
    assignee_id: input.assignee_id,
    updated_count: updatedIds.length,
    skipped_count: skippedIds.length,
  });
  return { updated_ids: updatedIds, skipped_ids: skippedIds };
}

export const updateTicketMetadataSchema = z.object({
  revision: z.number().int().positive(),
  priority: z.enum(PRIORITY_VALUES).optional(),
  support_team: z.enum(TEAM_VALUES).optional(),
  taxonomy_code: z.string().trim().min(2).max(48).optional(),
  warehouse_id: z.uuid().nullable().optional(),
  waiting_reason: z.string().trim().max(200).nullable().optional(),
  next_follow_up_at: z.string().datetime().nullable().optional(),
  next_action_at: z.string().datetime().nullable().optional(),
  escalation_user_id: z.uuid().nullable().optional(),
});

export async function updateTicketGovernanceMetadata(db: DB, actor: Actor, ticketId: string, rawInput: unknown) {
  role(actor, ...STAFF_SUPPORT_ROLES);
  const input = updateTicketMetadataSchema.parse(rawInput ?? {});
  const cur = await one<{
    id: string;
    state: string;
    revision: number;
    assignee_id: string | null;
    priority: string;
    support_team: string;
    taxonomy_code: string | null;
    warehouse_id: string | null;
    waiting_reason: string | null;
    next_follow_up_at: Date | null;
    next_action_at: Date | null;
    escalation_user_id: string | null;
  }>(db, `SELECT * FROM tickets WHERE id = $1 FOR UPDATE`, [ticketId]);
  revision(cur.revision, input.revision);
  guard(
    cur.assignee_id === actor.id || actor.roles.includes("super_admin"),
    "CASE_ASSIGNED",
    "Claim this case before modifying metadata.",
    409,
  );

  // Older clients resubmit the current code when editing unrelated fields.
  // Its definition may now be disabled or belong to a different domain.
  const newCode = input.taxonomy_code !== cur.taxonomy_code ? input.taxonomy_code : undefined;
  const nextCategory = newCode ? (await resolveSupportCategoryMeta(db, newCode)).legacy_category : null;
  if (input.escalation_user_id) {
    const validEsc = (
      await db.query(`SELECT 1 FROM users u JOIN staff_roles sr ON sr.user_id = u.id WHERE u.id = $1 AND u.status = 'active' LIMIT 1`, [
        input.escalation_user_id,
      ])
    ).rows[0];
    guard(validEsc, "ASSIGNEE_INVALID", "Escalation owner must be an active staff account.", 422);
  }

  const updated = await one(
    db,
    `UPDATE tickets
     SET priority = COALESCE($2, priority),
         support_team = COALESCE($3, support_team),
         taxonomy_code = COALESCE($4, taxonomy_code),
         category = COALESCE($5, category),
         warehouse_id = CASE WHEN $6::boolean THEN $7 ELSE warehouse_id END,
         waiting_reason = CASE WHEN $8::boolean THEN $9 ELSE waiting_reason END,
         next_follow_up_at = CASE WHEN $10::boolean THEN $11 ELSE next_follow_up_at END,
         next_action_at = CASE WHEN $12::boolean THEN $13 ELSE next_action_at END,
         escalation_user_id = CASE WHEN $14::boolean THEN $15 ELSE escalation_user_id END,
         revision = revision + 1
     WHERE id = $1
     RETURNING id, public_no, priority, support_team, taxonomy_code, category, warehouse_id,
               waiting_reason, next_follow_up_at, next_action_at, escalation_user_id, revision`,
    [
      cur.id,
      input.priority ?? null,
      input.support_team ?? null,
      newCode ?? null,
      nextCategory,
      input.warehouse_id !== undefined,
      input.warehouse_id ?? null,
      input.waiting_reason !== undefined,
      input.waiting_reason ?? null,
      input.next_follow_up_at !== undefined,
      input.next_follow_up_at ?? null,
      input.next_action_at !== undefined,
      input.next_action_at ?? null,
      input.escalation_user_id !== undefined,
      input.escalation_user_id ?? null,
    ],
  );
  await recordLifecycleHistory(db, {
    ticketId: cur.id,
    eventType: "metadata_updated",
    actorId: actor.id,
    fromState: cur.state,
    toState: cur.state,
    details: { priority: input.priority, support_team: input.support_team, taxonomy_code: newCode },
  });
  await audit(db, actor, "update_ticket_metadata", "tickets", cur.id, { priority: input.priority });
  return updated;
}

export const mergeTicketsSchema = z.object({
  target_ticket_id: z.uuid(),
  reason: z.string().trim().min(2).max(500),
});

// Staff confirm the actual issue and record a reason. Neither a similar title
// nor a shared customer can substitute for the same verified business context.
const duplicateContextKeys = [
  "parcel_advice_id", "shipment_id", "statement_id", "follow_up_of_ticket_id",
  "business_report_id", "warehouse_item_id", "affected_release_id", "report_review_intent", "after_sales_kind",
  "discrepancy_resolution", "public_inquiry", "contact_email", "category_id", "sample_count",
];
// Only ordinary support and verified review writers are eligible. In particular,
// ownership proofs, late parcels and inspection instructions have independent
// decision records. Reclassification must never turn those into generic cases.
const supportDetailKeys = [
  ...duplicateContextKeys, "follow_up_of_public_no", "proactive", "manual_external_log", "channel",
  "category_labels", "email_key", "browser_key",
];
const reinspectionDetailKeys = [
  "after_sales_kind", "reinspection_scope", "reinspection_item_ids", "reason", "platform_fault", "restricted_item",
  "stage", "refundable_ratio", "recommended_refund_cents", "follow_up_of_ticket_id", "follow_up_of_public_no",
];
const reviewMergeSource = z.object({
  business_report_id: z.uuid(), warehouse_item_id: z.uuid(), affected_release_id: z.uuid(),
  report_review_intent: z.enum(["evidence_only", "reinspection_request"]),
});

async function eligibleDuplicateTargets(
  db: DB, actor: Actor, sourceId: string, orgId: string | null, details: Record<string, unknown>, targetId?: string,
) {
  if (!orgId || !STAFF_SUPPORT_ROLES.some(role => actor.roles.includes(role))) return [];
  if (!details || typeof details !== "object" || Array.isArray(details)) return [];
  // A legacy request with an unknown scope must remain independently actionable.
  const orderReview = details.after_sales_kind === "re_inspect";
  const review = needsPublicReviewResult(details) || "business_report_id" in details ||
    "affected_release_id" in details || "report_review_intent" in details;
  if (orderReview) {
    const items = z.array(z.uuid()).min(1).safeParse(details.reinspection_item_ids);
    if (!items.success || new Set(items.data).size !== items.data.length) return [];
  } else if ("after_sales_kind" in details || (review && !reviewMergeSource.safeParse(details).success)) return [];

  // Merging closes the source. A work note cannot stand in for a pending
  // physical decision or for its still-undelivered public result.
  const gate = await ticketReviewGate(db, sourceId, orgId, details);
  if (gate.basis && !(await currentPublicReviewResult(db, sourceId, orgId, gate))) return [];

  // Filter before pagination. On writes both tickets are already locked in UUID
  // order; re-evaluate the exact selected primary, not the last displayed list.
  return (await db.query<{id: string; public_no: string; subject: string}>(
    `SELECT p.id, p.public_no, p.subject
     FROM tickets s JOIN tickets p ON p.org_id=s.org_id AND p.id<>s.id
     WHERE s.id=$1 AND s.org_id=$2 AND ($3::uuid IS NULL OR p.id=$3)
       AND s.merged_into_ticket_id IS NULL AND p.merged_into_ticket_id IS NULL
       AND s.state IN ('open','waiting_internal','waiting_customer')
       AND p.state IN ('open','waiting_internal','waiting_customer')
       -- Match the workbench's owner/admin actions. Even an admin must
       -- leave a valid owner on the primary, existing or inherited.
       AND (s.assignee_id=$4 OR $5)
       AND EXISTS (
         SELECT 1 FROM users u JOIN staff_roles r ON r.user_id=u.id
         WHERE u.id=coalesce(p.assignee_id,s.assignee_id) AND u.status='active' AND r.role IN ('support','super_admin'))
       AND s.category<>'identity_unclear' AND s.category=p.category AND s.taxonomy_code IS NOT DISTINCT FROM p.taxonomy_code
       -- Historical incident tickets can have empty JSON. The dedicated
       -- decision and compensation history belongs to its original ticket.
       AND NOT EXISTS (SELECT 1 FROM incident_cases ic WHERE ic.ticket_id=s.id)
       AND NOT EXISTS (SELECT 1 FROM incident_cases ic WHERE ic.ticket_id=p.id)
       AND CASE WHEN jsonb_typeof(s.details)='object' AND jsonb_typeof(p.details)='object'
                THEN (s.details - $8::text[])='{}'::jsonb AND (p.details - $8::text[])='{}'::jsonb
                ELSE false END
       AND s.warehouse_id IS NOT DISTINCT FROM p.warehouse_id
       AND s.order_id IS NOT DISTINCT FROM p.order_id AND (NOT $6 OR s.order_id IS NOT NULL)
       AND NOT EXISTS (SELECT 1 FROM unnest($7::text[]) AS scope(key)
                       WHERE (s.details->key) IS DISTINCT FROM (p.details->key))
       AND CASE WHEN s.details->>'after_sales_kind'='re_inspect' THEN
           CASE WHEN jsonb_typeof(p.details->'reinspection_item_ids')='array' THEN
             jsonb_array_length(s.details->'reinspection_item_ids')=jsonb_array_length(p.details->'reinspection_item_ids')
             AND (p.details->'reinspection_item_ids') @> (s.details->'reinspection_item_ids')
           ELSE false END
         ELSE true END
       AND NOT EXISTS (SELECT 1 FROM ticket_collaborations c WHERE c.ticket_id=s.id
                       AND c.status NOT IN ('completed','cancelled'))
       AND NOT EXISTS (SELECT 1 FROM ticket_merge_links l WHERE l.target_ticket_id=s.id)
     ORDER BY p.created_at DESC, p.id DESC LIMIT 100`,
    [sourceId, orgId, targetId ?? null, actor.id, actor.roles.includes("super_admin"), review, duplicateContextKeys,
      orderReview ? reinspectionDetailKeys : supportDetailKeys],
  )).rows;
}

export async function mergeDuplicateTickets(db: DB, actor: Actor, sourceTicketId: string, rawInput: unknown) {
  role(actor, ...STAFF_SUPPORT_ROLES);
  const input = mergeTicketsSchema.parse(rawInput ?? {});
  guard(sourceTicketId !== input.target_ticket_id, "INVALID_REQUEST", "Cannot merge a ticket into itself.", 422);

  // Lock both rows in deterministic UUID order to prevent deadlocks
  const [firstId, secondId] =
    sourceTicketId < input.target_ticket_id
      ? [sourceTicketId, input.target_ticket_id]
      : [input.target_ticket_id, sourceTicketId];
  const rows = (
    await db.query<{
      id: string;
      public_no: string;
      org_id: string | null;
      state: string;
      revision: number;
      assignee_id: string | null;
      merged_into_ticket_id: string | null;
      details: Record<string, unknown>;
    }>(`SELECT id, public_no, org_id, state, revision, assignee_id, merged_into_ticket_id, details
        FROM tickets WHERE id IN ($1, $2) ORDER BY id ASC FOR UPDATE`, [
      firstId,
      secondId,
    ])
  ).rows;
  const source = rows.find((r) => r.id === sourceTicketId);
  const target = rows.find((r) => r.id === input.target_ticket_id);
  guard(source && target, "NOT_FOUND", "Both source and target tickets must exist.", 404);
  guard(!source!.merged_into_ticket_id, "TICKET_ALREADY_MERGED", "Source ticket is already merged.", 409);
  guard(!target!.merged_into_ticket_id, "TICKET_ALREADY_MERGED", "Cannot merge into an already-merged duplicate ticket.", 409);
  guard(
    Boolean(source!.org_id && target!.org_id && source!.org_id === target!.org_id),
    "CROSS_TENANT_MERGE_FORBIDDEN",
    "Tickets can only be merged within the exact same customer organization.",
    403,
  );
  const eligible = await eligibleDuplicateTargets(db, actor, source.id, source.org_id, source.details, target.id);
  guard(eligible.length === 1, "SUPPORT_CONTEXT_MISMATCH",
    "Check case ownership, matching scope and unfinished work. The primary case must retain an active owner.", 409);

  // Keep an existing primary owner. If only the duplicate was claimed, transfer
  // responsibility through the normal assignment checks and history atomically.
  if (source.assignee_id && !target.assignee_id) {
    await writeStaffTicket(db, actor, target.id, {
      kind: "assign", revision: target.revision, assignee_id: source.assignee_id,
      body: `Retained the owner of merged case ${source.public_no}.`,
    });
  }

  await db.query(
    `INSERT INTO ticket_merge_links (source_ticket_id, target_ticket_id, org_id, reason, merged_by)
     VALUES ($1, $2, $3, $4, $5)`,
    [source!.id, target!.id, source!.org_id, input.reason, actor.id],
  );
  await db.query(
    `UPDATE tickets
     SET state = 'closed',
         closed_at = COALESCE(closed_at, now()),
         closed_reason = $3,
         merged_into_ticket_id = $2,
         merged_at = now(),
         merged_by = $4,
         revision = revision + 1
     WHERE id = $1`,
    [source!.id, target!.id, `Merged into ${target!.public_no}: ${input.reason}`, actor.id],
  );
  await db.query(
    `INSERT INTO ticket_events (id, ticket_id, actor_type, actor_id, kind, visibility, source_channel, body)
     VALUES ($1, $2, 'staff', $3, 'internal_note', 'internal', 'staff_portal', $4)`,
    [uuid(), source!.id, actor.id, `Merged into primary case ${target!.public_no}: ${input.reason}`],
  );
  await db.query(
    `INSERT INTO ticket_events (id, ticket_id, actor_type, actor_id, kind, visibility, source_channel, body)
     VALUES ($1, $2, 'staff', $3, 'internal_note', 'internal', 'staff_portal', $4)`,
    [uuid(), target!.id, actor.id, `Merged duplicate case ${source!.public_no}: ${input.reason}`],
  );

  await recordLifecycleHistory(db, {
    ticketId: source!.id,
    eventType: "merged_into",
    actorId: actor.id,
    fromState: source!.state,
    toState: "closed",
    details: { target_ticket_id: target!.id, target_public_no: target!.public_no, reason: input.reason },
  });
  await recordLifecycleHistory(db, {
    ticketId: target!.id,
    eventType: "received_merged_ticket",
    actorId: actor.id,
    details: { source_ticket_id: source!.id, source_public_no: source!.public_no, reason: input.reason },
  });
  await audit(db, actor, "merge_duplicate_tickets", "tickets", source!.id, {
    target_ticket_id: target!.id,
    reason: input.reason,
  });

  return { source_ticket_id: source!.id, target_ticket_id: target!.id, merged: true };
}

export async function reopenClosedTicket(db: DB, actor: Actor, ticketId: string, rawInput: unknown) {
  role(actor, ...STAFF_SUPPORT_ROLES);
  const parsed = z.object({ reason: z.string().trim().min(2).max(500) }).parse(rawInput ?? {});
  const cur = await one<{
    id: string;
    public_no: string;
    state: string;
    merged_into_ticket_id: string | null;
    assignee_id: string | null;
    reopen_count: number;
  }>(
    db,
    `SELECT id, public_no, state, merged_into_ticket_id, reopen_count, assignee_id FROM tickets WHERE id = $1 FOR UPDATE`,
    [ticketId],
  );
  guard(
    !cur.merged_into_ticket_id,
    "TICKET_REOPEN_FORBIDDEN",
    "Merged duplicate tickets cannot be reopened; work on the target primary ticket.",
    409,
  );
  guard(
    ["resolved", "closed"].includes(cur.state),
    "INVALID_STATE",
    `Ticket in state '${cur.state}' is already open.`,
    409,
  );
  const owner = (await activeTicketOwner(db, cur.assignee_id))?.id ?? null;
  const updated = await one(
    db,
    `UPDATE tickets
     SET state = 'waiting_internal', assignee_id = $2,
         reopen_count = reopen_count + 1,
         closed_at = NULL,
         closed_reason = NULL,
         next_action_at = now() + interval '12 hours',
         revision = revision + 1
     WHERE id = $1
     RETURNING id, public_no, state, reopen_count, revision`,
    [cur.id, owner],
  );
  await db.query(
    `INSERT INTO ticket_events (id, ticket_id, actor_type, actor_id, kind, visibility, source_channel, body)
     VALUES ($1, $2, 'staff', $3, 'state_change', 'internal', 'staff_portal', $4)`,
    [uuid(), cur.id, actor.id, `Reopened ticket: ${parsed.reason}`],
  );
  await recordLifecycleHistory(db, {
    ticketId: cur.id,
    eventType: "staff_reopened",
    actorId: actor.id,
    fromState: cur.state,
    toState: "waiting_internal",
    fromAssigneeId: cur.assignee_id, toAssigneeId: owner,
    details: { reason: parsed.reason },
  });
  await audit(db, actor, "reopen_ticket", "tickets", cur.id, { reason: parsed.reason });
  return updated;
}

// ---------- 4. Bidirectional Translation & High-Risk Reply Gate (I18N08, AI12, AI24, §65.11) ----------

export const translateMessageSchema = z.object({
  target_locale: z.enum(["en-US", "zh-CN"]),
  human_revised_translation: z.string().trim().min(1).max(4000).optional(),
  confirm_translation: z.boolean().default(false),
  trigger_ai: z.boolean().default(true),
});

export async function translateTicketEventMessage(
  db: DB,
  actor: Actor,
  ticketId: string,
  eventId: string,
  rawInput: unknown,
) {
  role(actor, ...staffAccess.orders);
  const input = translateMessageSchema.parse(rawInput ?? {});
  const t = await one<{ id: string; org_id: string | null; category: string }>(
    db,
    `SELECT id, org_id, category FROM tickets WHERE id = $1`,
    [ticketId],
  );
  const ev = (
    await db.query<{
      id: string;
      kind: string;
      visibility: string;
      body: string | null;
      original_locale: string | null;
      actor_type: string;
    }>(
      `SELECT id, kind, visibility, body, original_locale, actor_type FROM ticket_events WHERE id = $1 AND ticket_id = $2`,
      [eventId, ticketId],
    )
  ).rows[0];
  guard(ev && ev.body, "NOT_FOUND", "Ticket message not found.", 404);
  guard(
    ev.visibility === "public" && ev.kind === "message",
    "INTERNAL_NOTE_TRANSLATION_FORBIDDEN",
    "Internal notes and audit entries remain internal and cannot be prepared for customer release.",
    409,
  );

  const existingTr = (
    await db.query<{ id: string; frozen_at: string | null }>(
      `SELECT id, frozen_at FROM ticket_message_translations WHERE ticket_event_id = $1 AND target_locale = $2`,
      [ev.id, input.target_locale],
    )
  ).rows[0];
  guard(
    !existingTr?.frozen_at,
    "INVALID_STATE",
    "This message translation has already been delivered and frozen and cannot be altered.",
    409,
  );

  const sourceLocale = inferSupportLocale(ev.body, ev.original_locale);
  const riskFlags = detectSupportHighRiskFlags(ev.body, t.category);
  const direction = ev.actor_type === "customer" ? "inbound_customer" : "outbound_staff";

  let aiJobId: string | null = null;
  let machineText: string | null = null;
  let status: "pending" | "machine_ready" | "human_confirmed" | "failed" | "manual_only" = "manual_only";
  let effectiveText: string | null = input.human_revised_translation ?? null;

  if (input.human_revised_translation) {
    status = input.confirm_translation ? "human_confirmed" : "machine_ready";
  } else if (input.trigger_ai && sourceLocale !== input.target_locale) {
    const purpose = direction === "inbound_customer" ? "SUPPORT_INBOUND_TRANSLATE" : "SUPPORT_OUTBOUND_TRANSLATE";
    const spName = `sp_support_ai_${uuid().replace(/-/g, "").slice(0, 12)}`;
    await db.query(`SAVEPOINT ${spName}`);
    try {
      const jobRes = await enqueueTranslationJob(db, actor, {
        idempotency_key: `ticket-ev:${ev.id}:${input.target_locale}`,
        purpose_code: purpose,
        tenant_scope_key: t.org_id ? `org:${t.org_id}` : `ticket:${t.id}`,
        entity_type: "ticket_events",
        entity_id: ev.id,
        source_locale: sourceLocale,
        target_locale: input.target_locale,
        cost_center: "ticket",
        cost_attribution_id: t.id,
        items: [{ field_id: "body", source_revision: 1, source_text: ev.body }],
      });
      await db.query(`RELEASE SAVEPOINT ${spName}`);
      aiJobId = String(jobRes.job.id);
      const firstItem = Array.isArray(jobRes.items)
        ? (jobRes.items[0] as { candidate_text?: string | null } | undefined)
        : undefined;
      machineText =
        typeof firstItem?.candidate_text === "string" && firstItem.candidate_text.trim().length > 0
          ? firstItem.candidate_text
          : null;
      const jobDone = jobRes.job.status === "succeeded" || jobRes.job.status === "needs_review";
      status = jobDone && machineText ? "machine_ready" : jobRes.job.status === "failed" ? "failed" : "pending";
      if (!effectiveText && machineText) {
        effectiveText = machineText;
      }
    } catch {
      await db.query(`ROLLBACK TO SAVEPOINT ${spName}`);
      await db.query(`RELEASE SAVEPOINT ${spName}`);
      status = "manual_only";
    }
  }

  const row = await one(
    db,
    `INSERT INTO ticket_message_translations (
       ticket_event_id, ticket_id, org_id, direction, source_locale, target_locale,
       source_text_snapshot, machine_translation, human_revised_translation, effective_translation,
       translation_status, ai_job_id, high_risk_flags, requires_human_confirmation, reviewed_by, reviewed_at
     ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13::text[], $14, $15, $16)
     ON CONFLICT (ticket_event_id, target_locale) DO UPDATE SET
       machine_translation = COALESCE(excluded.machine_translation, ticket_message_translations.machine_translation),
       human_revised_translation = COALESCE(excluded.human_revised_translation, ticket_message_translations.human_revised_translation),
       effective_translation = CASE
         WHEN excluded.human_revised_translation IS NOT NULL THEN excluded.human_revised_translation
         WHEN ticket_message_translations.human_revised_translation IS NOT NULL THEN ticket_message_translations.human_revised_translation
         ELSE COALESCE(excluded.effective_translation, ticket_message_translations.effective_translation)
       END,
       translation_status = CASE
         WHEN ticket_message_translations.frozen_at IS NOT NULL THEN ticket_message_translations.translation_status
         ELSE excluded.translation_status
       END,
       ai_job_id = COALESCE(excluded.ai_job_id, ticket_message_translations.ai_job_id),
       high_risk_flags = excluded.high_risk_flags,
       requires_human_confirmation = excluded.requires_human_confirmation,
       reviewed_by = COALESCE(excluded.reviewed_by, ticket_message_translations.reviewed_by),
       reviewed_at = COALESCE(excluded.reviewed_at, ticket_message_translations.reviewed_at),
       updated_at = now()
     RETURNING *`,
    [
      ev.id,
      t.id,
      t.org_id,
      direction,
      sourceLocale,
      input.target_locale,
      ev.body,
      machineText,
      input.human_revised_translation ?? null,
      effectiveText,
      status,
      aiJobId,
      riskFlags,
      riskFlags.length > 0,
      input.confirm_translation ? actor.id : null,
      input.confirm_translation ? new Date().toISOString() : null,
    ],
  );
  return row;
}

export async function syncCompletedTicketTranslationJob(db: DB, jobId: string) {
  const job = (
    await db.query<{
      id: string;
      entity_type: string;
      entity_id: string;
      target_locale: string;
      status: string;
    }>(`SELECT id, entity_type, entity_id, target_locale, status FROM ai_translation_jobs WHERE id = $1`, [jobId])
  ).rows[0];
  if (!job || job.entity_type !== "ticket_events") return;

  const item = (
    await db.query<{
      candidate_text: string | null;
      status: string;
      observed_model_snapshot: string | null;
      cost_cents: number | null;
      cost_status: string | null;
    }>(
      `SELECT i.candidate_text, i.status, inv.observed_model_snapshot, inv.cost_cents, inv.cost_status
       FROM ai_translation_job_items i
       LEFT JOIN ai_invocations inv ON inv.id = i.invocation_id
       WHERE i.job_id = $1 AND i.field_id = 'body'
       LIMIT 1`,
      [jobId],
    )
  ).rows[0];
  if (!item) return;

  const candidate = item.candidate_text?.trim() ? item.candidate_text : null;
  const nextStatus =
    (job.status === "succeeded" || job.status === "needs_review" || item.status === "succeeded" || item.status === "needs_review") &&
    candidate
      ? "machine_ready"
      : job.status === "failed" || job.status === "cancelled" || item.status === "failed" || item.status === "cancelled"
        ? "failed"
        : null;
  if (!nextStatus) return;

  const usageCostCents = item.cost_cents ?? null;
  const costBasis =
    usageCostCents === null
      ? "unknown"
      : item.cost_status === "provider_billed" || item.cost_status === "reconciled" || item.cost_status === "cache_zero"
        ? "actual"
        : "estimated";

  await db.query(
    `UPDATE ticket_message_translations
     SET machine_translation = COALESCE($3, machine_translation),
         effective_translation = CASE
           WHEN human_revised_translation IS NOT NULL THEN human_revised_translation
           ELSE COALESCE($3, effective_translation)
         END,
         translation_status = CASE
           WHEN human_revised_translation IS NOT NULL THEN translation_status
           ELSE $4
         END,
         provider_model = COALESCE($5, provider_model),
         usage_cost_cents = COALESCE($6, usage_cost_cents),
         cost_basis = CASE
           WHEN COALESCE($6, usage_cost_cents) IS NULL THEN 'unknown'
           ELSE $7
         END,
         updated_at = now()
     WHERE (ai_job_id = $1 OR (ticket_event_id = $2 AND target_locale = $8))
       AND frozen_at IS NULL
       AND human_revised_translation IS NULL`,
    [jobId, job.entity_id, candidate, nextStatus, item.observed_model_snapshot, usageCostCents, costBasis, job.target_locale],
  );
}

export const translatedStaffReplySchema = z.object({
  revision: z.number().int().positive(),
  source_body: z.string().trim().min(2).max(2000),
  source_locale: z.enum(["en-US", "zh-CN"]).optional(),
  target_locale: z.enum(["en-US", "zh-CN"]).optional(),
  translated_body: z.string().trim().min(2).max(2000).optional(),
  confirm_high_risk: z.boolean().default(false),
  reply_by: z.iso.datetime().optional(),
  review_result: z.boolean().default(false),
  quick_reply_code: z.string().trim().max(48).optional(),
  quick_reply_version: z.number().int().positive().optional(),
});

export async function sendTranslatedStaffPublicReply(
  db: DB,
  actor: Actor,
  ticketId: string,
  rawInput: unknown,
  photos: Buffer[] = [],
) {
  role(actor, ...staffAccess.orders);
  const input = translatedStaffReplySchema.parse(rawInput ?? {});
  const k = await one<{
    id: string;
    public_no: string;
    org_id: string | null;
    order_id: string | null;
    category: string;
    state: string;
    revision: number;
    assignee_id: string | null;
    original_locale: string;
    first_human_reply_at: Date | null;
    reopen_count: number;
    details: Record<string, unknown>;
  }>(
    db,
    `SELECT id, public_no, org_id, order_id, category, state, revision, assignee_id, original_locale, first_human_reply_at, reopen_count, details
     FROM tickets WHERE id = $1 FOR UPDATE`,
    [ticketId],
  );
  revision(k.revision, input.revision);
  guard(!["resolved", "closed"].includes(k.state), "CASE_CLOSED", "This support case is closed.", 409);
  guard(
    k.assignee_id === actor.id || actor.roles.includes("super_admin"),
    "CASE_ASSIGNED",
    "Claim this case before replying.",
    409,
  );
  guard(
    Boolean(k.org_id),
    "CASE_CONTACT_REQUIRED",
    "Public portal reply requires a registered customer account; log external visitor follow-up internally.",
    409,
  );

  const srcLocale = input.source_locale ?? inferSupportLocale(input.source_body);
  const tgtLocale =
    input.target_locale ?? (k.original_locale === "zh-CN" ? "zh-CN" : "en-US");
  const riskFlags = detectSupportHighRiskFlags(
    `${input.source_body}\n${input.translated_body ?? ""}`,
    k.category,
  );

  const review = input.review_result ? await ticketReviewGate(db,k.id,k.org_id,k.details) : null;
  if (review) {
    guard(!review.pending, "INVALID_STATE",
      "Wait for the reinspection decision or a verified outbound limitation before sending a result.", 409);
    guard(review.required && !input.reply_by, "INVALID_STATE",
      "Only a review conclusion without a request for a customer reply can be marked as a result.", 409);
    if (!riskFlags.includes("measurement_spec_or_verdict")) riskFlags.push("measurement_spec_or_verdict");
  }

  if(input.quick_reply_code) {
    const {rows:[template]}=await db.query(
      "SELECT version,enabled,high_risk FROM support_quick_replies WHERE code=$1 ORDER BY version DESC LIMIT 1",
      [input.quick_reply_code]);
    guard(template?.enabled && (!input.quick_reply_version || input.quick_reply_version===template.version),
      "VERSION_CONFLICT","The selected reply template changed. Review the latest version.",409);
    if(template.high_risk) riskFlags.push("high_risk_template");
  }
  if (riskFlags.length > 0) {
    guard(
      input.confirm_high_risk && (srcLocale === tgtLocale || Boolean(input.translated_body?.trim())),
      "HIGH_RISK_REPLY_CONFIRMATION_REQUIRED",
      `High-risk customer reply (${riskFlags.join(", ")}) requires preview and explicit human confirmation before sending.`,
      409,
    );
  } else if (srcLocale !== tgtLocale && !input.translated_body?.trim()) {
    guard(
      false,
      "SUPPORT_TRANSLATION_UNAVAILABLE",
      "Cross-language customer reply requires a translated preview or manual translation before delivery.",
      422,
    );
  }

  const deliveredText = srcLocale === tgtLocale ? input.source_body : input.translated_body!.trim();
  const mediaIds:string[] = [];
  for (const bytes of photos) mediaIds.push((await savePhoto(db,actor,bytes,"attachment")).id);
  const evId = uuid();
  await db.query(
    `INSERT INTO ticket_events (
       id, ticket_id, actor_type, actor_id, kind, visibility, source_channel, body,
       original_locale, delivered_locale, delivered_body_snapshot, high_risk_flags,
       translation_confirmed_by, translation_confirmed_at, media_ids
     ) VALUES ($1, $2, 'staff', $3, 'message', 'public', 'staff_portal', $4, $5, $6, $7, $8::text[], $9, now(), $10::uuid[])`,
    [
      evId,
      k.id,
      actor.id,
      deliveredText,
      srcLocale,
      tgtLocale,
      deliveredText,
      riskFlags,
      actor.id,
      mediaIds,
    ],
  );

  await db.query(
    `INSERT INTO ticket_message_translations (
       ticket_event_id, ticket_id, org_id, direction, source_locale, target_locale,
       source_text_snapshot, human_revised_translation, effective_translation, translation_status,
       high_risk_flags, requires_human_confirmation, reviewed_by, reviewed_at,
       frozen_sent_snapshot, frozen_at
     ) VALUES ($1, $2, $3, 'outbound_staff', $4, $5, $6, $7, $7, 'human_confirmed', $8::text[], $9, $10, now(), $7, now())`,
    [
      evId,
      k.id,
      k.org_id,
      srcLocale,
      tgtLocale,
      input.source_body,
      deliveredText,
      riskFlags,
      riskFlags.length > 0,
      actor.id,
    ],
  );

  guard(!input.reply_by || new Date(input.reply_by) > new Date(), "INVALID_DEADLINE", "Choose a future reply deadline.", 422);
  // A public result is no longer asking the customer for more information.
  // Staff must still record their separate internal resolution.
  const nextState = input.review_result ? "waiting_internal" : "waiting_customer";
  const nextDue = input.reply_by ?? new Date(Date.now() + 24 * 3600_000).toISOString();

  await db.query(
    `UPDATE tickets
     SET state = $2,
         next_action_at = $3,
         first_human_reply_at = COALESCE(first_human_reply_at, now()),
         revision = revision + 1
     WHERE id = $1`,
    [k.id, nextState, nextDue],
  );
  await db.query(`DELETE FROM ticket_drafts WHERE ticket_id = $1 AND staff_user_id = $2 AND mode='public_reply'`, [k.id, actor.id]);

  const resultProof = input.review_result ? {
    review_result_event_id: evId,
    ...(review?.basis ? { reinspection_basis: review.basis } : {}),
    review_round: k.reopen_count,
    public_message_count: (await one<{count:string}>(db,
      "SELECT count(*)::text FROM ticket_events WHERE ticket_id=$1 AND kind='message' AND visibility='public'", [k.id])).count,
  } : {};
  await recordLifecycleHistory(db, {
    ticketId: k.id,
    eventType: "translated_public_reply",
    actorId: actor.id,
    fromState: k.state,
    toState: nextState,
    details: { source_locale: srcLocale, target_locale: tgtLocale, high_risk_flags: riskFlags,
      quick_reply_code: input.quick_reply_code ?? null, ...resultProof },
  });
  await audit(db, actor, "ticket_translated_reply", "tickets", k.id, {
    event_id: evId,
    ...resultProof,
    target_locale: tgtLocale,
    high_risk_flags: riskFlags,
  });

  const customerRow = (
    await db.query<{ user_id: string }>(`SELECT user_id FROM customer_receiving_profiles WHERE org_id = $1 LIMIT 1`, [k.org_id])
  ).rows[0];
  guard(!input.review_result || customerRow, "CASE_CONTACT_REQUIRED",
    "A verified customer is required to deliver this review result.", 409);
  if (customerRow) {
    await emitCommunicationEvent(db, {
      sourceKind: "auto_event",
      eventType: "ticket.reply",
      entityType: "tickets",
      entityId: k.id,
      entityVersion: k.revision + 1,
      orderId: k.order_id,
      dedupeKey: `ticket.reply:${k.id}:r${k.revision + 1}`,
      metadata: { ticket_id: k.id, public_no: k.public_no },
      createdBy: actor.id,
      channels: ["in_app", "email"],
      recipients: [{ userId: customerRow.user_id, kind: "customer", orgId: k.org_id }],
    });
  }

  return {
    ticket_id: k.id,
    event_id: evId,
    state: nextState,
    revision: k.revision + 1,
    delivered_locale: tgtLocale,
    delivered_body_snapshot: deliveredText,
    high_risk_flags: riskFlags,
  };
}

// ---------- 5. Internal Business Collaborations & Real Downstream Bridges (COM20, F01, §65.10) ----------

export const createCollaborationSchema = z.object({
  collab_type: z.enum([
    "reinspection_retest",
    "report_correction",
    "scope_supplement_quote",
    "refund_request",
    "warehouse_verification",
    "outbound_limitation_review",
    "finance_check",
    "general_internal",
  ]),
  title: z.string().trim().min(2).max(200),
  instructions: z.string().trim().min(2).max(2000),
  assigned_role: z.enum(["receiver", "inspector", "reviewer", "warehouse_admin", "support", "finance", "super_admin"]).optional(),
  assigned_user_id: z.uuid().optional(),
  due_at: z.string().datetime().optional(),
  // Optional real downstream action parameters
  business_report_id: z.uuid().optional(),
  affected_release_id: z.uuid().optional(),
  correction_kind: z.enum(["editorial_errata", "major_factual_error", "wrong_identity_binding", "wrong_media_or_leak", "reinspection_required"]).optional(),
  severity: z.enum(["minor", "major", "critical"]).optional(),
  responsibility: z.enum(["platform_error", "customer_requested", "external_change"]).optional(),
  supplement_amount_cents: z.number().int().positive().max(50_000_000).optional(),
  supplement_currency: z.enum(["USD", "CNY"]).default("USD"),
  payment_intent_id: z.uuid().optional(),
  refund_amount_cents: z.number().int().positive().max(50_000_000).optional(),
});

export async function createTicketCollaborationAction(
  db: DB,
  actor: Actor,
  ticketId: string,
  rawInput: unknown,
) {
  role(actor, ...STAFF_SUPPORT_ROLES);
  const input = createCollaborationSchema.parse(rawInput ?? {});
  const t = await one<{
    id: string;
    public_no: string;
    org_id: string | null;
    order_id: string | null;
    assignee_id: string | null;
    state: string;
    warehouse_id: string | null;
    details: Record<string, unknown>;
  }>(db, `SELECT id, public_no, org_id, order_id, assignee_id, state, warehouse_id, details FROM tickets WHERE id = $1 FOR UPDATE`, [ticketId]);
  guard(!["resolved", "closed"].includes(t.state), "CASE_CLOSED", "Cannot initiate collaborations on a closed ticket.", 409);

  const review=await pickupFinanceReview(db,actor,ticketId,false);
  if (review) {
    // No approved per-carton allocation or refundable pickup tariff exists.
    // Even fully uncollected goods do not prove that packing was not done.
    guard(["finance_check","warehouse_verification","general_internal"].includes(input.collab_type),
      "PICKUP_FINANCE_REVIEW_REQUIRED","Use a scoped finance check. The original amount is not a refund authorization.",409);
    if (input.collab_type==="finance_check") {
      guard(actor.roles.includes("super_admin") || (t.assignee_id===actor.id && await activeTicketOwner(db,actor.id)),
        "FORBIDDEN","Claim the case before requesting a finance review.",403);
      guard(input.assigned_role==="finance" && !input.assigned_user_id &&
        !input.payment_intent_id && !input.refund_amount_cents && !input.supplement_amount_cents &&
        input.due_at && Date.parse(input.due_at)>Date.now(),
        "PICKUP_FINANCE_REVIEW_INVALID","Choose finance and a future due date, without entering a charge or refund.",422);
      const pending=await db.query(`SELECT 1 FROM ticket_collaborations WHERE ticket_id=$1 AND collab_type='finance_check'
        AND status NOT IN ('completed','cancelled') LIMIT 1`,[ticketId]);
      guard(!pending.rowCount,"PICKUP_FINANCE_REVIEW_PENDING","This case already has a pending finance check.",409);
    }
  }

  if (input.assigned_user_id) {
    const validStaff = (
      await db.query(`SELECT 1 FROM users u JOIN staff_roles sr ON sr.user_id = u.id WHERE u.id = $1 AND u.status = 'active' LIMIT 1`, [
        input.assigned_user_id,
      ])
    ).rows[0];
    guard(validStaff, "ASSIGNEE_INVALID", "Assigned staff user must be active.", 422);
  }

  let linkedEntityType: string | null = null;
  let linkedEntityId: string | null = null;
  let effectiveType = input.collab_type;
  let initialStatus: "open" | "in_progress" = "open";

  if (input.collab_type === "reinspection_retest" || input.collab_type === "report_correction") {
    const linkedReport=typeof t.details?.business_report_id==="string"?t.details.business_report_id:undefined;
    const needsApproval=followUpNeedsReinspectionApproval(t.details);
    guard((t.details?.report_review_intent!=="evidence_only" && !needsApproval) ||
      (input.collab_type!=="reinspection_retest" && input.correction_kind!=="reinspection_required"),
      "SUPPORT_CONTEXT_MISMATCH","A physical visit requires a separate, verified customer request.",409);
    const pinnedRelease=typeof t.details?.affected_release_id==="string"?t.details.affected_release_id:undefined;
    guard(!input.business_report_id || !linkedReport || linkedReport===input.business_report_id,
      "SUPPORT_CONTEXT_MISMATCH","Select the report linked to the original customer request.",409);
    guard(!input.affected_release_id || !pinnedRelease || input.affected_release_id===pinnedRelease,
      "SUPPORT_CONTEXT_MISMATCH","Select the version linked to the original customer request.",409);
    const reportId=input.business_report_id??linkedReport;
    guard(reportId,"SUPPORT_CONTEXT_MISMATCH","Confirm the report with the customer before opening a correction.",409);

    // These IDs are taken from the original request under lock, never from the
    // operator's form. An older request without a verifiable scope needs review.
    let itemIds:string[]|undefined;
    if (t.details?.after_sales_kind==="re_inspect") {
      const original=z.array(z.uuid()).min(1).safeParse(t.details.reinspection_item_ids);
      guard(original.success && t.order_id,"SUPPORT_CONTEXT_MISMATCH","Confirm the original samples with the customer.",409);
      itemIds=original.data;
    }
    if (typeof t.details?.warehouse_item_id==="string") {
      const item=t.details.warehouse_item_id;
      guard(!itemIds||itemIds.includes(item),"SUPPORT_CONTEXT_MISMATCH","Confirm the selected sample.",409);
      itemIds=[item];
    }

    // Check report belongs to ticket org
    const rptRow = (
      await db.query<{ id: string; org_id: string; order_id: string }>(
        `SELECT id, org_id, order_id FROM report_business_reports WHERE id = $1`,
        [reportId],
      )
    ).rows[0];
    guard(rptRow, "NOT_FOUND", "Business report not found.", 404);
    guard(t.org_id && rptRow.org_id === t.org_id && (!t.order_id || rptRow.order_id === t.order_id),
      "CROSS_TENANT_FORBIDDEN", "Report does not belong to this customer and order.", 403);

    const caseCreated = await openReportCorrectionCase(db, actor, {
      business_report_id: rptRow.id,
      affected_release_id: input.affected_release_id??pinnedRelease,
      correction_kind:
        input.correction_kind ??
        (input.collab_type === "reinspection_retest" ? "reinspection_required" : "major_factual_error"),
      severity: input.severity ?? "major",
      responsibility: input.responsibility ?? "platform_error",
      reason: `[${t.public_no}] ${input.title}`,
      scope_summary: input.instructions,
      assigned_to: input.assigned_user_id,
    }, itemIds ? {ticketId,itemIds} : needsApproval ? {ticketId,reviewOnly:true} : {ticketId},
    input.collab_type === "reinspection_retest");

    linkedEntityType = "report_correction_cases";
    linkedEntityId = String(caseCreated.case.id);

    if (input.collab_type === "reinspection_retest") {
      if (caseCreated.case.physical_custody_at_open === "fully_outbound") {
        // Items already left warehouse custody -> honestly record outbound limitation rather than faking retest
        if((await computeEffectiveStaffPermissions(db,actor)).permissions.includes("qc.qa_approve")) await closeCorrectionWithOutboundLimitation(db, actor, String(caseCreated.case.id), {
          limitation_reason: "All physical samples already left warehouse custody under carrier handover.",
          resolution_note: `Initiated from support ticket ${t.public_no}; physical re-inspection impossible after handover.`,
        });
        effectiveType = "outbound_limitation_review";
      } else {
        await initiateReportReinspection(db, actor, String(caseCreated.case.id), {
          note: `Ticket ${t.public_no}: ${input.instructions}`,
        });
        initialStatus = "in_progress";
      }
    }
  } else if (input.collab_type === "scope_supplement_quote") {
    guard(t.org_id, "CASE_CONTACT_REQUIRED", "Customer org_id required to issue supplemental billing.", 409);
    guard(input.supplement_amount_cents, "INVALID_REQUEST", "Specify supplement_amount_cents (> 0) for supplemental quote.", 422);
    const obl = await createReceivableObligation(db, actor, {
      org_id: t.org_id,
      purpose: "customer_reinspection",
      currency: input.supplement_currency,
      amount_cents: input.supplement_amount_cents,
      order_id: t.order_id ?? undefined,
      source_ref_type: "support_ticket",
      source_ref_id: t.id,
      description_en: `[${t.public_no}] ${input.title}`,
      description_zh: `[${t.public_no}] ${input.title}`,
    });
    const stmt = await createSecondaryBillingStatement(db, actor, {
      org_id: t.org_id,
      obligation_ids: [String(obl.id)],
      note: `Support ticket ${t.public_no}: ${input.instructions}`.slice(0, 380),
    });
    linkedEntityType = "billing_statements";
    linkedEntityId = String(stmt.statement.id);
  } else if (input.collab_type === "refund_request") {
    guard(t.org_id, "CASE_CONTACT_REQUIRED", "Customer org_id required to initiate a refund request.", 409);
    guard(input.payment_intent_id && input.refund_amount_cents, "INVALID_REQUEST", "Provide payment_intent_id and refund_amount_cents.", 422);
    // Same organization lock used by pickup cancellation and the existing
    // finance reservation. Recheck after acquiring it, not from a stale GET.
    await lock(db,"org:"+t.org_id);
    const piRow = (
      await db.query<{ id: string; org_id: string; cancelled_pickup:boolean }>(
        `SELECT p.id,p.org_id,${cancelledPickupPaymentSql} AS cancelled_pickup
           FROM billing_payment_intents p WHERE p.id=$1`,
        [input.payment_intent_id!],
      )
    ).rows[0];
    guard(piRow, "NOT_FOUND", "Payment intent not found.", 404);
    guard(piRow.org_id === t.org_id, "CROSS_TENANT_FORBIDDEN", "Payment intent belongs to another customer.", 403);
    guard(!piRow.cancelled_pickup,"PICKUP_FINANCE_REVIEW_REQUIRED",
      "A cancelled pickup shares this payment. Reconcile it through the original cancellation review.",409);
    if(t.order_id) {
      const linked = await db.query(
        `SELECT 1 FROM billing_payment_allocations a JOIN receivable_obligations o ON o.id=a.obligation_id
         WHERE a.payment_intent_id=$1 AND o.org_id=$2 AND o.order_id=$3 LIMIT 1`,[piRow.id,t.org_id,t.order_id]);
      guard(linked.rowCount,"CROSS_TENANT_FORBIDDEN","Payment does not belong to this order.",403);
    }
    const refund = await requestSecondaryBillingRefund(db, actor, piRow.id, {
      amount_cents: input.refund_amount_cents,
      reason: `[${t.public_no}] ${input.instructions}`,
    });
    linkedEntityType = "billing_refunds";
    linkedEntityId = String(refund.refund.id);
  }

  const collab = await one(
    db,
    `INSERT INTO ticket_collaborations (
       ticket_id, org_id, collab_type, status, title, instructions,
       assigned_role, assigned_user_id, due_at, linked_entity_type, linked_entity_id, created_by
     ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)
     RETURNING *`,
    [
      t.id,
      t.org_id,
      effectiveType,
      initialStatus,
      input.title,
      input.instructions,
      input.assigned_role ?? null,
      input.assigned_user_id ?? null,
      input.due_at ?? null,
      linkedEntityType,
      linkedEntityId,
      actor.id,
    ],
  );

  if (t.state === "open") {
    await db.query(`UPDATE tickets SET state = 'waiting_internal', revision = revision + 1 WHERE id = $1`, [t.id]);
  } else if (linkedEntityType === "report_correction_cases" &&
      (input.collab_type === "reinspection_retest" || input.correction_kind === "reinspection_required")) {
    // A stale draft must not be confirmed against a different review scope.
    await db.query(`UPDATE tickets SET revision = revision + 1 WHERE id = $1`, [t.id]);
  }
  await recordLifecycleHistory(db, {
    ticketId: t.id,
    eventType: "collaboration_created",
    actorId: actor.id,
    fromState: t.state,
    toState: t.state === "open" ? "waiting_internal" : t.state,
    details: { collab_id: collab.id, collab_type: effectiveType, linked_entity_type: linkedEntityType, linked_entity_id: linkedEntityId },
  });
  await audit(db, actor, "ticket_collaboration_created", "ticket_collaborations", String(collab.id), {
    ticket_id: t.id,
    collab_type: effectiveType,
    linked_entity_id: linkedEntityId,
  });

  if (input.assigned_user_id) {
    await emitCommunicationEvent(db, {
      sourceKind: "auto_event",
      eventType: "staff.task_assigned",
      entityType: "tickets",
      entityId: t.id,
      dedupeKey: `ticket.collab:${collab.id}`,
      metadata: { ticket_id: t.id, public_no: t.public_no, collab_id: collab.id, collab_type: effectiveType },
      createdBy: actor.id,
      channels: ["in_app"],
      recipients: [{ userId: input.assigned_user_id, kind: "staff" }],
    });
  }

  return collab;
}

export async function completeTicketCollaboration(
  db: DB,
  actor: Actor,
  ticketId: string,
  collabId: string,
  rawInput: unknown,
) {
  role(actor, "receiver", "inspector", "reviewer", "warehouse_admin", "support", "finance", "super_admin");
  const parsed = z
    .object({
      status: z.enum(["completed", "blocked", "cancelled"]).default("completed"),
      outcome_summary: z.string().trim().min(2).max(2000),
    })
    .parse(rawInput ?? {});
  const cur = await one<{
    id: string;
    ticket_id: string;
    assigned_user_id: string | null;
    assigned_role: string | null;
    status: string;
  }>(
    db,
    `SELECT id, ticket_id, assigned_user_id, assigned_role, status FROM ticket_collaborations WHERE id = $1 AND ticket_id = $2 FOR UPDATE`,
    [collabId, ticketId],
  );
  guard(
    actor.roles.includes("super_admin") || (cur.assigned_user_id
      ? cur.assigned_user_id === actor.id
      : cur.assigned_role ? actor.roles.some(r=>r===cur.assigned_role) : actor.roles.includes("support")),
    "FORBIDDEN",
    "Collaboration task is assigned to another staff member.",
    403,
  );
  guard(!["completed","cancelled"].includes(cur.status),"INVALID_STATE","This collaboration has already ended.",409);
  const tRow = await one<{ warehouse_id: string | null }>(db, `SELECT warehouse_id FROM tickets WHERE id = $1`, [ticketId]);
  if (tRow.warehouse_id && !actor.roles.includes("super_admin") && !actor.roles.includes("support")) {
    await assertWarehouseAccess(db, actor, tRow.warehouse_id);
  }
  const updated = await one(
    db,
    `UPDATE ticket_collaborations
     SET status = $2,
         outcome_summary = $3,
         completed_by = CASE WHEN $2 = 'completed' THEN $4 ELSE completed_by END,
         completed_at = CASE WHEN $2 = 'completed' THEN now() ELSE completed_at END,
         updated_at = now()
     WHERE id = $1
     RETURNING *`,
    [cur.id, parsed.status, parsed.outcome_summary, actor.id],
  );
  await recordLifecycleHistory(db, {
    ticketId,
    eventType: "collaboration_updated",
    actorId: actor.id,
    details: { collab_id: cur.id, status: parsed.status },
  });
  await audit(db, actor, "ticket_collaboration_completed", "ticket_collaborations", cur.id, {
    ticket_id: ticketId,
    status: parsed.status,
  });
  return updated;
}

// ---------- 6. Categories & Quick Replies Governance ----------

export async function listSupportCategoriesAndTemplates(db: Pick<DB, "query">, actor: Actor) {
  role(actor, ...staffAccess.orders);
  const categories = (await db.query(`SELECT * FROM support_categories ORDER BY sort_order ASC, code ASC`)).rows;
  const quickReplies = (
    await db.query(`SELECT * FROM support_quick_replies ORDER BY code ASC, version DESC`)
  ).rows;
  const assignees=(await db.query(
    `SELECT DISTINCT u.id, u.display_name FROM users u JOIN staff_roles r ON r.user_id=u.id
     LEFT JOIN staff_profiles p ON p.user_id=u.id
     WHERE r.role IN ('support','super_admin') AND u.status='active'
       AND (p.user_id IS NULL OR (p.employment_status='active' AND p.account_security_status='active'))
     ORDER BY u.display_name,u.id`,
  )).rows;
  return { categories, quick_replies: quickReplies, assignees };
}

export const upsertSupportCategorySchema = z.object({
  code: z.string().regex(/^[a-z0-9_]{2,48}$/),
  legacy_category: z.enum(LEGACY_CATEGORIES),
  name_en: z.string().trim().min(2).max(80),
  name_zh: z.string().trim().min(2).max(80),
  default_team: z.enum(TEAM_VALUES).default("customer_support"),
  default_priority: z.enum(PRIORITY_VALUES).default("normal"),
  response_sla_minutes: z.number().int().min(15).max(43200).default(1440),
  sort_order: z.number().int().min(1).max(9999).default(100),
  enabled: z.boolean().default(true),
});

export async function upsertSupportCategory(db: DB, actor: Actor, rawInput: unknown) {
  role(actor, "super_admin", "support");
  const parsed = upsertSupportCategorySchema.parse(rawInput ?? {});
  const row = await one(
    db,
    `INSERT INTO support_categories (
       code, legacy_category, name_en, name_zh, default_team, default_priority,
       response_sla_minutes, sort_order, enabled, updated_by, updated_at
     ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, now())
     ON CONFLICT (code) DO UPDATE SET
       legacy_category = excluded.legacy_category,
       name_en = excluded.name_en,
       name_zh = excluded.name_zh,
       default_team = excluded.default_team,
       default_priority = excluded.default_priority,
       response_sla_minutes = excluded.response_sla_minutes,
       sort_order = excluded.sort_order,
       enabled = excluded.enabled,
       updated_by = excluded.updated_by,
       updated_at = now()
     RETURNING *`,
    [
      parsed.code,
      parsed.legacy_category,
      parsed.name_en,
      parsed.name_zh,
      parsed.default_team,
      parsed.default_priority,
      parsed.response_sla_minutes,
      parsed.sort_order,
      parsed.enabled,
      actor.id,
    ],
  );
  await audit(db, actor, "upsert_support_category", "support_categories", String(row.id), {
    code: parsed.code,
    enabled: parsed.enabled,
  });
  return row;
}

export const upsertQuickReplySchema = z.object({
  code: z.string().regex(/^[A-Z0-9._-]{3,48}$/),
  category_code: z.string().trim().max(48).nullable().optional(),
  title_en: z.string().trim().min(2).max(120),
  title_zh: z.string().trim().min(2).max(120),
  body_en: z.string().trim().min(4).max(2000),
  body_zh: z.string().trim().min(4).max(2000),
  variables: z.array(z.string().trim().min(1).max(32)).max(16).default([]),
  high_risk: z.boolean().default(false),
  enabled: z.boolean().default(true),
});

export async function upsertSupportQuickReply(db: DB, actor: Actor, rawInput: unknown) {
  role(actor, "super_admin", "support");
  const parsed = upsertQuickReplySchema.parse(rawInput ?? {});
  await lock(db, "support-reply-template:"+parsed.code);
  const nextVer =
    (
      await one<{ v: number }>(
        db,
        `SELECT COALESCE(MAX(version), 0)::int + 1 AS v FROM support_quick_replies WHERE code = $1`,
        [parsed.code],
      )
    ).v;
  const row = await one(
    db,
    `INSERT INTO support_quick_replies (
       code, version, category_code, title_en, title_zh, body_en, body_zh, variables, high_risk, enabled, created_by
     ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8::jsonb, $9, $10, $11)
     RETURNING *`,
    [
      parsed.code,
      nextVer,
      parsed.category_code ?? null,
      parsed.title_en,
      parsed.title_zh,
      parsed.body_en,
      parsed.body_zh,
      JSON.stringify(parsed.variables),
      parsed.high_risk,
      parsed.enabled,
      actor.id,
    ],
  );
  await audit(db, actor, "upsert_support_quick_reply", "support_quick_replies", String(row.id), {
    code: parsed.code,
    version: nextVer,
  });
  return row;
}

export const translateDraftSchema = z.object({
  source_body: z.string().trim().min(2).max(2000),
  target_locale: z.enum(["en-US", "zh-CN"]),
});

export async function translateStaffTicketDraft(
  db: DB,
  actor: Actor,
  ticketId: string,
  rawInput: unknown,
) {
  role(actor, ...staffAccess.orders);
  const input = translateDraftSchema.parse(rawInput ?? {});
  const t = await one<{ id: string; org_id: string | null; category: string }>(
    db,
    `SELECT id, org_id, category FROM tickets WHERE id = $1`,
    [ticketId],
  );
  const sourceLocale = inferSupportLocale(input.source_body);
  const highRiskFlags = detectSupportHighRiskFlags(input.source_body, t.category);

  if (sourceLocale === input.target_locale) {
    return {
      source_locale: sourceLocale,
      target_locale: input.target_locale,
      translation_status: "same_locale" as const,
      translated_text: input.source_body,
      high_risk_flags: highRiskFlags,
      ai_job_id: null as string | null,
      provider_notice_zh: "原文与客户目标语言一致，无需翻译。",
      provider_notice_en: "Source and target languages match.",
    };
  }

  const spName = `sp_support_draft_ai_${uuid().replace(/-/g, "").slice(0, 12)}`;
  await db.query(`SAVEPOINT ${spName}`);
  try {
    const jobRes = await enqueueTranslationJob(db, actor, {
      idempotency_key: `ticket-draft:${t.id}:${input.target_locale}:${hash(input.source_body).slice(0, 16)}`,
      purpose_code: "SUPPORT_OUTBOUND_TRANSLATE",
      tenant_scope_key: t.org_id ? `org:${t.org_id}` : `ticket:${t.id}`,
      entity_type: "ticket_drafts",
      entity_id: t.id,
      source_locale: sourceLocale,
      target_locale: input.target_locale,
      cost_center: "ticket",
      cost_attribution_id: t.id,
      items: [{ field_id: "draft_body", source_revision: 1, source_text: input.source_body }],
    });
    await db.query(`RELEASE SAVEPOINT ${spName}`);
    const aiJobId = String(jobRes.job.id);
    const firstItem = Array.isArray(jobRes.items)
      ? (jobRes.items[0] as { candidate_text?: string | null } | undefined)
      : undefined;
    const candidate =
      typeof firstItem?.candidate_text === "string" && firstItem.candidate_text.trim().length > 0
        ? firstItem.candidate_text.trim()
        : null;
    const jobDone = jobRes.job.status === "succeeded" || jobRes.job.status === "needs_review";
    if (jobDone && candidate) {
      return {
        source_locale: sourceLocale,
        target_locale: input.target_locale,
        translation_status: "machine_ready" as const,
        translated_text: candidate,
        high_risk_flags: highRiskFlags,
        ai_job_id: aiJobId,
        provider_notice_zh: "已通过 AI 翻译引擎生成候选译文，请在确认无误后发送。",
        provider_notice_en: "AI translation candidate generated. Verify accuracy before sending.",
      };
    }
    return {
      source_locale: sourceLocale,
      target_locale: input.target_locale,
      translation_status: jobRes.job.status === "failed" ? ("failed" as const) : ("pending" as const),
      translated_text: null as string | null,
      high_risk_flags: highRiskFlags,
      ai_job_id: aiJobId,
      provider_notice_zh:
        jobRes.job.status === "failed"
          ? "AI 翻译服务执行失败，请人工录入客户译文或前往集成中心核查供应商状态。"
          : "AI 翻译任务已入队处理（异步作业中），可稍后刷新或直接人工录入译文。",
      provider_notice_en:
        jobRes.job.status === "failed"
          ? "AI translation job failed. Enter a manual translation or check AI provider settings."
          : "AI translation job queued asynchronously. You may wait or enter a manual translation.",
    };
  } catch (err) {
    await db.query(`ROLLBACK TO SAVEPOINT ${spName}`);
    await db.query(`RELEASE SAVEPOINT ${spName}`);
    const detail = err instanceof Error ? err.message : String(err);
    return {
      source_locale: sourceLocale,
      target_locale: input.target_locale,
      translation_status: "manual_only" as const,
      translated_text: null as string | null,
      high_risk_flags: highRiskFlags,
      ai_job_id: null as string | null,
      provider_notice_zh: `AI 翻译通道当前未就绪或未配置可用路由，已切换为人工双语录入模式（原因：${detail}）。`,
      provider_notice_en: `AI translation route unavailable (${detail}). Please provide a manual translation.`,
    };
  }
}
