import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import type { DB } from "../db";
import { audit, code as publicCode, guard, hash, lock, one, Problem, role, type Actor } from "./common";
import { requireStaffMfa } from "./auth";
import { requireStaffPermission } from "./rbac-admin";
import { assertWarehouseAccess, resolveScopedWarehouses } from "./label-templates";
import { frozenModuleCoverage } from "./measurement-execution";
import { commercialVideoSpecSchema, requireVideoTaskRoute } from "./commercial-video";
import { blocksPaidWork, inspectionWarehouseJoin, uncompiledPaidVideo } from "./inspection-queue";

const modules = ["M02", "M10"] as const;
type Module = typeof modules[number];
type Data = Record<string, any>;
const field = (code: Module) => code === "M02" ? "measurement_execution" : "commercial_videos";
const evidenceProblem = "The original paid scope is incomplete or has changed. Recheck the original records.";
const reviewProblem = "This request has already been handled or needs another reviewer.";
const action = z.enum(["propose", "withdraw", "approve", "reject", "revoke", "escalate"]);
export const paidScopeRecoverySchema = z.object({
  action, module_code: z.enum(modules), note: z.string().trim().min(4).max(1000),
  expected_hash: z.string().regex(/^[a-f0-9]{64}$/), previous_id: z.uuid().nullable(),
}).strict();

function digest(value: unknown) {
  return hash(JSON.stringify(value, (_key, v) => v && typeof v === "object" && !Array.isArray(v)
    ? Object.fromEntries(Object.entries(v).sort(([a],[b]) => a < b ? -1 : a > b ? 1 : 0)) : v));
}

function groupOf(source: Data | null | undefined, id: string): Data | undefined {
  if (!Array.isArray(source?.groups)) return;
  const matched = source.groups.filter((g: Data) => g?.group_id === id);
  if (matched.length === 1) return matched[0];
}

const point = z.object({
  point_id: z.string().regex(/^[a-z0-9_]{2,64}$/), name_en: z.string().min(1), name_zh: z.string().min(1),
  method_en: z.string().trim().min(1).max(200), unit: z.enum(["cm","inch"]), requires_photo: z.boolean(),
  precision_decimals: z.number().int().min(0).max(3), retest_threshold: z.number().nonnegative().nullable(),
});
const measurements = z.object({
  template_version_id: z.uuid(), option_code: z.enum(["points_3","points_5","points_8"]),
  selection_mode: z.enum(["all","specified"]).optional(), points: z.array(point).min(1).max(58),
});
const clips = z.array(commercialVideoSpecSchema.extend({
  code: z.string(), demonstration: z.string().trim().min(3).max(160),
  route: z.object({ warehouse_id: z.uuid(), warehouse_address_id: z.uuid(), product_group: z.string().min(1),
    qualification_hashes: z.array(z.string().regex(/^[a-f0-9]{64}$/)).min(1) }).strict().optional(),
})).min(1).max(20);

function coverageOf(attrs: Data, code: Module) {
  return Array.isArray(attrs.module_coverages) ? attrs.module_coverages.find((m: Data) => m?.module_code === code) : undefined;
}

function complete(code: Module, scope: unknown, cov: Data): boolean {
  if (code === "M10") {
    const result = clips.safeParse(scope);
    return result.success && result.data.length === cov.coverage_qty &&
      result.data.every((clip, index) => clip.code === "m10_" + (index + 1) && clip.max_clips >= result.data.length);
  }
  const result = measurements.safeParse(scope);
  if (!result.success) return false;
  const { points, option_code } = result.data;
  return (!cov.option_code || cov.option_code === option_code) &&
    points.length === Number(option_code.slice(7)) + (cov.extra_points ?? 0) &&
    new Set(points.map(p => p.point_id)).size === points.length;
}

function missing(attrs: Data, snapshot: Data | null, code: Module) {
  if (!frozenModuleCoverage(attrs, code)) return false;
  const raw = attrs[field(code)] ?? (code === "M02" ? groupOf(snapshot, attrs.service_group_id)?.measurement_execution : null);
  return !complete(code, raw, coverageOf(attrs, code));
}

// A partially preserved source may omit fields. It must never contradict a proposed replacement.
function agrees(fragment: unknown, candidate: any): boolean {
  if (fragment == null) return true;
  if (Array.isArray(fragment)) return Array.isArray(candidate) && fragment.length <= candidate.length &&
    fragment.every((v,i) => agrees(v,candidate[i]));
  if (typeof fragment === "object") return Boolean(candidate && typeof candidate === "object" &&
    Object.entries(fragment).every(([k,v]) => agrees(v,candidate[k])));
  return fragment === candidate;
}

type Origin = { order_line_id: string; org_id: string; order_id: string; service_group_id: string; public_no: string;
  order_state: string; attributes: Data; commercial_snapshot: Data | null; commerce_cart_id: string; paid_at: string;
  task_id: string; warehouse_id: string | null; compiled_modules: string[]; task_state: string; assignee_id: string | null };
type Event = { id: string; action: z.infer<typeof action>; actor_id: string; actor_name: string; task_id: string; note: string;
  evidence_hash: string; evidence: Data; module_code: Module; warehouse_id: string | null; created_at: string;
  ticket_no: string | null; exception_id: string | null; ticket_id: string | null };

async function originForTask(db: DB, actor: Actor, taskId: string, writing: boolean) {
  role(actor, "warehouse_admin","reviewer","super_admin");
  await requireStaffPermission(db,actor,"qc.exception_manage");
  if (writing) {
    const org = await one<{org_id: string}>(db,`SELECT l.org_id FROM inspection_tasks t
      JOIN order_lines l ON l.id=t.order_line_id WHERE t.id=$1`,[taskId]);
    await lock(db,"org:"+org.org_id);
  }
  const origin = await one<Origin>(db,`SELECT t.id task_id,t.state task_state,t.assignee_id,t.compiled_modules,t.order_line_id,
      l.org_id,l.order_id,l.attributes,o.public_no,o.state order_state,o.commercial_snapshot,o.commerce_cart_id,o.paid_at,
      g.id service_group_id, COALESCE(t.warehouse_id,sl.warehouse_id,p.warehouse_id,ps.warehouse_id) warehouse_id
    FROM inspection_tasks t JOIN order_lines l ON l.id=t.order_line_id JOIN orders o ON o.id=l.order_id AND o.org_id=l.org_id
    JOIN commerce_service_groups g ON g.id::text=l.attributes->>'service_group_id' AND g.org_id=l.org_id
      AND g.cart_id=o.commerce_cart_id AND g.converted_order_id=o.id
    LEFT JOIN order_line_item_links a ON a.id=t.assignment_id AND a.unlinked_at IS NULL
    LEFT JOIN warehouse_items wi ON wi.id=a.item_id LEFT JOIN storage_locations sl ON sl.id=wi.location_id
    LEFT JOIN packages p ON p.id=wi.package_id LEFT JOIN storage_locations ps ON ps.id=p.location_id
    WHERE t.id=$1 AND o.paid_at IS NOT NULL AND t.state<>'VOID'
      AND (t.warehouse_id IS NULL OR COALESCE(sl.warehouse_id,p.warehouse_id,ps.warehouse_id,t.warehouse_id)=t.warehouse_id)
      ${writing ? "FOR UPDATE OF o,t,l" : ""}`,[taskId]);
  if (!origin.warehouse_id) guard(await resolveScopedWarehouses(db,actor) === null,"WAREHOUSE_SCOPE_DENIED",
    "This historical task has no verified warehouse.",403);
  await assertWarehouseAccess(db, actor,origin.warehouse_id);
  return origin;
}

// Read only original, exactly linked sales and fulfilment records. Never accept point names,
// clip instructions, prices, replacement template versions, or original document ids from the request.
type SaleOrigin = Pick<Origin, "order_line_id"|"org_id"|"order_id"|"service_group_id"|"attributes"|"commercial_snapshot"|"paid_at"|"warehouse_id">;
async function paidSale(db: DB, origin: SaleOrigin, code: Module) {
  const { rows } = await db.query<Data>(`SELECT c.id cart_id,c.frozen_quote_snapshot quote,iq.id quote_id,
      g.id group_id,g.quoted_total_cents,mc.pricing_snapshot,mc.coverage_qty,mc.subtotal_cents,
      g.pricing_book_version_id,ci.snapshot->>'book_version_id' charge_book_id,mc.unit_cents,mc.overlap_mode,
      g.service_type,pt.code catalog_code,pt.group_code product_group,
      book.effective_snapshot->'module_rates'->'M10' video_rate,
      scoped.id linked_receivable,scoped.frozen_snapshot original_scope,
      p.id payment_id,p.amount_cents,pa.id allocation_id,pa.allocated_cents,ci.id charge_id,
      v.effective_snapshot->'points' archived_points,v.content_hash template_hash,
      pq.id pricing_quote_id,pq.compiled_task_plan->'measurement_execution' quoted_measurement
    FROM orders o JOIN commerce_carts c ON c.id=o.commerce_cart_id AND c.org_id=o.org_id AND c.converted_order_id=o.id
    JOIN commerce_service_groups g ON g.cart_id=c.id AND g.org_id=o.org_id AND g.converted_order_id=o.id AND g.id=$3
    JOIN commerce_group_module_coverages mc ON mc.service_group_id=g.id AND mc.org_id=o.org_id AND mc.module_code=$4
    JOIN payment_allocations pa ON pa.order_id=o.id AND pa.org_id=o.org_id AND pa.commerce_cart_id=c.id
      AND pa.service_group_id=g.id AND pa.allocation_kind='service_group' AND pa.currency=o.currency
    JOIN charge_items ci ON ci.id=pa.charge_item_id AND ci.org_id=o.org_id AND ci.applied_payment_id=pa.payment_id
      AND ci.amount_cents=o.price_cents AND ci.currency=o.currency AND ci.voided_at IS NULL
    JOIN payments p ON p.id=pa.payment_id AND p.charge_item_id=ci.id AND p.state='succeeded'
      AND p.amount_cents=ci.amount_cents AND p.currency=ci.currency
    JOIN inspection_quotes iq ON iq.id=ci.inspection_quote_id AND iq.order_id=o.id AND iq.accepted_at IS NOT NULL
      AND iq.amount_cents=ci.amount_cents AND iq.currency=ci.currency AND iq.id::text=o.submission_snapshot->>'quote_id'
    LEFT JOIN pricing_book_versions book ON $4='M10' AND book.id=g.pricing_book_version_id
    LEFT JOIN catalog_product_types pt ON $4='M10' AND pt.id=g.catalog_product_type_id
    LEFT JOIN commerce_quote_receivable_links scoped ON $4='M10' AND scoped.charge_item_id=ci.id AND scoped.status='paid'
      AND scoped.org_id=o.org_id AND scoped.cart_id=c.id AND scoped.order_id=o.id
    LEFT JOIN measurement_template_versions v ON v.id::text=mc.pricing_snapshot->>'measurement_template_version_id'
    LEFT JOIN pricing_quotes pq ON pq.id::text=mc.pricing_snapshot->>'pricing_quote_id' AND pq.org_id=o.org_id
      AND pq.book_version_id=g.pricing_book_version_id AND pq.currency=o.currency AND NOT pq.manual_quote_required
    WHERE o.id=$1 AND o.org_id=$2 AND o.paid_at IS NOT NULL AND c.status='converted' AND c.active_charge_item_id=ci.id
      AND ci.snapshot->>'commerce_cart_id'=c.id::text AND ci.snapshot->>'order_id'=o.id::text
      AND EXISTS (SELECT 1 FROM jsonb_array_elements(iq.line_snapshot) x
        WHERE x->>'service_group_id'=g.id::text AND x->>'order_line_id'=$5)
      AND ci.legal_entity_id IS NOT DISTINCT FROM o.legal_entity_id
      AND ci.merchant_instance_id IS NOT DISTINCT FROM o.merchant_instance_id
      AND pa.legal_entity_id IS NOT DISTINCT FROM o.legal_entity_id
      AND pa.merchant_instance_id IS NOT DISTINCT FROM o.merchant_instance_id
    LIMIT 2`,[origin.order_id,origin.org_id,origin.service_group_id,code,origin.order_line_id]);
  if (rows.length !== 1) return null;
  const src = rows[0], order = origin.commercial_snapshot, cart = src.quote;
  const ordered = groupOf(order, src.group_id), quoted = groupOf(cart, src.group_id);
  const cov = coverageOf(origin.attributes,code), pricing = src.pricing_snapshot;
  if (!ordered || !quoted || !pricing || !cov ||
      order?.cart_id !== src.cart_id || cart?.cart_id !== src.cart_id || order?.currency !== "USD" ||
      cart.currency !== order.currency || order.total_cents !== src.amount_cents || cart.total_cents !== src.amount_cents ||
      !order.book_version_id || order.book_version_id !== cart.book_version_id || order.book_version_id !== pricing.book_version_id ||
      quoted.subtotal_cents !== src.allocated_cents || ordered.subtotal_cents !== src.allocated_cents ||
      src.quoted_total_cents !== src.allocated_cents || cov.coverage_qty !== src.coverage_qty ||
      cov.subtotal_cents !== src.subtotal_cents || cov.option_code !== pricing.option_code ||
      !Array.isArray(ordered.line_items) || !isDeepStrictEqual(ordered.line_items,quoted.line_items)) return null;
  const billed = ordered.line_items.filter((item: Data) => item.module_code === code);
  if (billed.reduce((sum: number,item: Data) => sum + item.amount_cents,0) !== src.subtotal_cents ||
      !billed.some((item: Data) => item.option_code === cov.option_code && item.quantity === cov.coverage_qty)) return null;
  return { src, order, cart, ordered, quoted, pricing, cov, billed };
}

function recoverableScope(origin: SaleOrigin, code: Module, sale: NonNullable<Awaited<ReturnType<typeof paidSale>>>): Data | null {
  const { src, order, cart, ordered, quoted, pricing, cov } = sale;
  const scopes = [origin.attributes[field(code)], ordered[field(code)], quoted[field(code)]];
  if (code === "M10" && src.linked_receivable) {
    const linked = groupOf(src.original_scope, src.group_id);
    if (!linked || !isDeepStrictEqual(linked.line_items,ordered.line_items) ||
        src.original_scope.book_version_id !== order?.book_version_id ||
        src.original_scope.cart_id !== src.cart_id || src.original_scope.total_cents !== src.amount_cents) return null;
    // Another signed record may contradict a reconstruction, but never makes it sufficient by itself.
    if (linked.commercial_videos && !scopes.some(s => complete(code,s,cov))) return null;
    scopes.push(linked.commercial_videos);
  }
  if (code === "M02" && pricing.pricing_quote_id) {
    if (!src.pricing_quote_id || !src.quoted_measurement) return null;
    scopes.push(src.quoted_measurement);
  }
  const scope = scopes.find(s => complete(code,s,cov));
  if (!scope || scopes.some(s => !agrees(s,scope))) return null;
  if (code === "M02") {
    const selection = pricing.measurement_selection;
    if (!Array.isArray(src.archived_points) || !src.template_hash || scope.template_version_id !== pricing.measurement_template_version_id ||
        (selection && (selection.template_version_id !== scope.template_version_id || selection.mode !== scope.selection_mode ||
          !isDeepStrictEqual(selection.point_ids,scope.points.map((pt: Data) => pt.point_id))))) return null;
    if (scope.points.some((pt: Data) => !src.archived_points.some((p: Data) => p?.point_id === pt.point_id &&
        p.report_visible && p.value_type === "numeric" && p.method_en === pt.method_en && p.unit === pt.unit &&
        p.requires_photo === pt.requires_photo && p.precision_decimals === pt.precision_decimals &&
        p.retest_threshold === pt.retest_threshold))) return null;
    if (scope.reference && !ordered.measurement_execution?.reference) return null;
  } else {
    const specs = scope.map(({demonstration: _note,...spec}: Data) => spec);
    if (!isDeepStrictEqual(specs,pricing.commercial_video_spec) ||
        !isDeepStrictEqual(scope.map((s: Data)=>s.demonstration),pricing.video_requests) ||
        scope.some((s: Data) => s.route && s.route.warehouse_id !== origin.warehouse_id)) return null;
  }
  return { scope, order_id:origin.order_id, org_id:origin.org_id, order_line_id:origin.order_line_id, service_group_id:src.group_id,
    cart_id:src.cart_id, quote_id:src.quote_id, pricing_quote_id:src.pricing_quote_id, payment_id:src.payment_id,
    charge_id:src.charge_id, allocation_id:src.allocation_id, module_code:code, warehouse_id:origin.warehouse_id,
    paid_cents:src.amount_cents, allocated_cents:src.allocated_cents, module_cents:src.subtotal_cents, currency:"USD",
    paid_at:origin.paid_at, template_hash:src.template_hash, order_hash:digest(order), quote_hash:digest(cart),
    line_hash:digest(origin.attributes), coverage_hash:digest(pricing) };
}

async function recoverable(db: DB, origin: Origin, code: Module) {
  const sale = await paidSale(db,origin,code);
  return sale && recoverableScope(origin,code,sale);
}

// A paid line may have lost its per-clip instructions before it ever had a
// compiled task. A recovered candidate can qualify the ORIGINAL station only.
// It is not an approval, is never persisted here and cannot reach the operator.
async function checkArchivedVideoRoute(db:DB, origin:SaleOrigin, itemId:string) {
  const sale = await paidSale(db,origin,"M10");
  guard(sale && missing(origin.attributes,origin.commercial_snapshot,"M10") && origin.warehouse_id,
    "PAID_SCOPE_EVIDENCE_REQUIRED",evidenceProblem,409);
  const { src, order, ordered, quoted, cov, billed } = sale;
  guard(src.service_type === "inspection" && src.catalog_code && src.catalog_code === ordered.catalog_code &&
    src.catalog_code === quoted.catalog_code && ordered.service_type === "inspection" && quoted.service_type === "inspection" &&
    src.pricing_book_version_id === order?.book_version_id && src.charge_book_id === src.pricing_book_version_id &&
    src.overlap_mode === "allow_overlap" && cov.overlap_mode === src.overlap_mode && cov.unit_cents === src.unit_cents &&
    src.unit_cents > 0 && src.unit_cents * src.coverage_qty === src.subtotal_cents && billed.length === 1 &&
    billed[0].billing_unit === "per_video_duration_tier" && billed[0].unit_cents === src.unit_cents &&
    origin.attributes.module_coverages.filter((entry:Data)=>entry?.module_code==="M10").length === 1,
    "PAID_SCOPE_EVIDENCE_REQUIRED", evidenceProblem,409);
  const verified = recoverableScope(origin,"M10",sale);
  const tier = src.video_rate?.options?.[cov.option_code]?.video_spec;
  const route = verified?.scope[0]?.route;
  if (!verified || !route || !tier || route.product_group !== src.product_group ||
      verified.scope.some(({code: _code, demonstration: _note, route: r, ...spec}:Data) =>
        !isDeepStrictEqual(spec,tier) || !isDeepStrictEqual(r,route))) return "scope_unverified";
  const sameRoute = await db.query(`SELECT 1 FROM warehouses wh JOIN warehouse_addresses a
      ON a.id=wh.legacy_warehouse_address_id AND (a.warehouse_id IS NULL OR a.warehouse_id=wh.id)
    WHERE wh.id=$1 AND a.id=$2 FOR SHARE OF wh,a`,[origin.warehouse_id,route.warehouse_address_id]);
  if (!sameRoute.rowCount) return "scope_unverified";
  try {
    await requireVideoTaskRoute(db,{commercial_videos:verified.scope},origin.warehouse_id,[itemId],origin.order_line_id);
  } catch (error) {
    if (error instanceof Problem && error.code === "COMMERCIAL_VIDEO_STATION_REQUIRED") return "station_unavailable";
    throw error;
  }
  return null;
}

// The caller holds the original plan and order locks. A resolved case still
// belongs to that plan; reopening or transferring it is a support decision.
export async function preflightArchivedVideo(db:DB,actor:Actor,origin:SaleOrigin,planId:string,itemId:string,escalate:boolean) {
  if (escalate) {
    role(actor,"warehouse_admin","super_admin");
    await requireStaffPermission(db,actor,"qc.exception_manage");
  }
  guard(origin.warehouse_id,"WAREHOUSE_SCOPE_DENIED","A verified warehouse is required for this review.",403);
  await assertWarehouseAccess(db,actor,origin.warehouse_id);
  const reason = await checkArchivedVideoRoute(db,origin,itemId);
  if (!escalate) {
    guard(reason !== "scope_unverified","PAID_SCOPE_EVIDENCE_REQUIRED",evidenceProblem,409);
    guard(reason !== "station_unavailable","COMMERCIAL_VIDEO_STATION_REQUIRED",
      "Restore a qualified camera and station for this paid video tier before compiling the work.",409);
    return;
  }
  guard(reason,"PAID_SCOPE_REVIEW_CONFLICT",reviewProblem,409);
  const previous = (await db.query<{ticket_no:string;state:string;reason:string}>(`SELECT t.public_no ticket_no,t.state,
      a.after->>'reason' reason FROM audit_events a JOIN tickets t ON t.id::text=a.after->>'ticket_id'
     WHERE a.action='paid_video_scope_escalated' AND a.actor_type='staff' AND a.entity_type='sampling_plan_versions'
       AND t.org_id=$1 AND t.order_id=$2 AND a.entity_id=$3
       AND a.after->>'order_line_id'=$4 AND a.after->>'warehouse_id'=$5
     ORDER BY a.id LIMIT 1 FOR UPDATE OF t`,
    [origin.org_id,origin.order_id,planId,origin.order_line_id,origin.warehouse_id])).rows[0];
  const review = {plan_id:planId,module_code:"M10"};
  if (previous) return {paid_scope_review:{...review,...previous,reused:true}};
  const ticket = await one<{id:string;ticket_no:string;state:string}>(db,`INSERT INTO tickets
      (id,public_no,org_id,order_id,category,subject,state,next_action_at,source_channel,taxonomy_code,support_team,warehouse_id)
      VALUES(gen_random_uuid(),$1,$2,$3,'measurement_dispute','Review original video request','waiting_internal',
        now()+interval '24 hours','staff_portal','inspection_retest','qc_qa',$4)
      RETURNING id,public_no ticket_no,state`,
    [publicCode("WEX-",8),origin.org_id,origin.order_id,origin.warehouse_id]);
  await db.query(`INSERT INTO ticket_events(id,ticket_id,actor_type,actor_id,kind,visibility,source_channel,body,media_ids)
      VALUES(gen_random_uuid(),$1,'staff',$2,'internal_note','internal','staff_portal',$3,ARRAY[]::uuid[])`,
    [ticket.id,actor.id,"M10 · "+planId+" · "+(reason==="scope_unverified" ?
      "核查原已付录像逐段凭证及收货仓，不可按现行模板替代。" : "核查原收货仓获批录像工位资质，不可替换承诺仓。")]);
  await audit(db,actor,"paid_video_scope_escalated","sampling_plan_versions",planId,
    {ticket_id:ticket.id,order_line_id:origin.order_line_id,warehouse_id:origin.warehouse_id,reason});
  return {paid_scope_review:{...review,reason,ticket_no:ticket.ticket_no,state:ticket.state,reused:false}};
}

async function history(db: DB, lineId: string, code: Module) {
  return (await db.query<Event>(`SELECT e.*,u.display_name actor_name,t.public_no ticket_no
    FROM paid_scope_recovery_events e JOIN users u ON u.id=e.actor_id LEFT JOIN tickets t ON t.id=e.ticket_id
    WHERE e.order_line_id=$1 AND e.module_code=$2 ORDER BY e.event_no DESC`,[lineId,code])).rows;
}

type ApprovalRecord = Pick<Event, "action" | "evidence" | "evidence_hash">;

function validApproval(event: ApprovalRecord, lineId: string, attrs: Data, snapshot: Data | null, code: Module) {
  const ev = event.evidence;
  return event.action === "approve" && ev.order_line_id === lineId && ev.module_code === code &&
    ev.service_group_id === attrs.service_group_id && ev.cart_id === snapshot?.cart_id &&
    ev.line_hash === digest(attrs) && ev.order_hash === digest(snapshot) && digest(ev) === event.evidence_hash &&
    complete(code,ev.scope,coverageOf(attrs,code));
}

// Queue callers supply only lines already visible in their warehouse scope.
// Group by line, not task. Keep purchase records and approval proofs server-side.
export async function queuePaidScopeGaps(db: DB, tasks: Data[]) {
  const ids = [...new Set(tasks.filter(t => t.compiled_modules?.length===0 ||
    modules.some(code => t.compiled_modules?.includes(code))).map(t => t.order_line_id))];
  const gaps = new Map<string, (Module | typeof uncompiledPaidVideo)[]>();
  const uncompiledLines = new Set(tasks.filter(t=>t.compiled_modules?.length===0).map(t=>t.order_line_id));
  if (!ids.length) return gaps;
  const lines = (await db.query<Pick<Origin,"order_line_id"|"attributes"|"commercial_snapshot">>(
    `SELECT l.id order_line_id,l.attributes,o.commercial_snapshot
       FROM order_lines l JOIN orders o ON o.id=l.order_id AND o.org_id=l.org_id
      WHERE l.id=ANY($1::uuid[]) AND o.commerce_cart_id IS NOT NULL AND o.paid_at IS NOT NULL`, [ids])).rows;
  const byLine = new Map(lines.map(l=>[l.order_line_id,l]));
  for (const l of lines) {
    if (!l.attributes?.service_group_id) continue;
    const missingCodes = modules.filter(code => missing(l.attributes,l.commercial_snapshot,code));
    if (uncompiledLines.has(l.order_line_id) && frozenModuleCoverage(l.attributes,"M10")) {
      gaps.set(l.order_line_id,[...missingCodes,uncompiledPaidVideo]);
    } else if (missingCodes.length) gaps.set(l.order_line_id,missingCodes);
  }
  const pending=[...gaps.keys()].filter(id=>gaps.get(id)?.some(code=>code!==uncompiledPaidVideo));
  if (!pending.length) return gaps;
  const events = await db.query<ApprovalRecord & {order_line_id:string;module_code:Module}>(
    `SELECT DISTINCT ON (e.order_line_id,e.module_code)
       e.order_line_id,e.module_code,e.action,e.evidence,e.evidence_hash
     FROM paid_scope_recovery_events e JOIN order_lines l
       ON l.id=e.order_line_id AND l.order_id=e.order_id AND l.org_id=e.org_id
     WHERE e.order_line_id=ANY($1::uuid[]) ORDER BY e.order_line_id,e.module_code,e.event_no DESC`,
    [pending]);
  for (const event of events.rows) {
    const line = byLine.get(event.order_line_id);
    const codes = gaps.get(event.order_line_id);
    if (line && codes?.includes(event.module_code) && validApproval(event,event.order_line_id,line.attributes,line.commercial_snapshot,event.module_code)) {
      gaps.set(event.order_line_id,codes.filter(code => code !== event.module_code));
    }
  }
  return gaps;
}

// Only an effective, countersigned, immutable supplement can fill a gap. The order,
// line, payment, and any previous report are never rewritten by this read projection.
export async function applyPaidScope(db: DB, lineId: string, attrs: Data, snapshot: Data | null) {
  if (!attrs?.service_group_id) return attrs;
  const gaps = modules.filter(code => missing(attrs,snapshot,code));
  if (!gaps.length) return attrs;
  const result: Data = { ...attrs, paid_scope_blocked: [], paid_scope_proofs: [] };
  for (const code of gaps) {
    const [latest] = await history(db,lineId,code);
    if (latest && validApproval(latest,lineId,attrs,snapshot,code)) {
      result[field(code)] = latest.evidence.scope;
      result.paid_scope_proofs.push({module_code:code,decision_id:latest.id,evidence_hash:latest.evidence_hash});
    } else {
      delete result[field(code)];
      result.paid_scope_blocked.push(code);
    }
  }
  return result;
}

export async function hydratePaidTask(db: DB, task: Data, forWork = false) {
  if (!task.commerce_cart_id || !task.paid_at || !task.order_line_id) return;
  task.line_attributes = await applyPaidScope(db,task.order_line_id,task.line_attributes,task.commercial_snapshot);
  if (forWork) guard(!blocksPaidWork(task.compiled_modules,task.line_attributes?.paid_scope_blocked),
    "PAID_SCOPE_EVIDENCE_REQUIRED",evidenceProblem,409);
  // Intake may have queued this physical sample before a qualified video
  // assignment was compiled. A complete purchase is not that assignment.
  const attrs=task.line_attributes;
  if (task.compiled_modules?.length===0 && attrs?.service_group_id && frozenModuleCoverage(attrs,"M10")) {
    guard(!forWork,"COMMERCIAL_VIDEO_SCOPE_INVALID","Compile the paid video assignment before starting this sample.",409);
    // Keep missing evidence distinct from a complete purchase still awaiting
    // a qualified assignment. Only the latter has no evidence case to open.
    if (!attrs.paid_scope_blocked?.includes("M10")) task.paid_video_compilation_pending=true;
  }
}

function rights(actor: Actor, origin: Origin, latest?: Event) {
  const proposer = actor.roles.includes("warehouse_admin") || actor.roles.includes("super_admin");
  const reviewer = actor.roles.includes("reviewer") || actor.roles.includes("super_admin");
  const sameTask = !latest || (latest.task_id === origin.task_id && latest.warehouse_id === origin.warehouse_id);
  const open = latest?.action !== "propose" && latest?.action !== "approve";
  return {
    propose: open && proposer,
    withdraw: sameTask && latest?.action === "propose" && latest.actor_id === actor.id,
    approve: sameTask && latest?.action === "propose" && latest.actor_id !== actor.id && reviewer && origin.assignee_id !== actor.id,
    reject: sameTask && latest?.action === "propose" && latest.actor_id !== actor.id && reviewer,
    revoke: sameTask && latest?.action === "approve" && reviewer,
    escalate: open && proposer && latest?.action !== "escalate",
  };
}

export async function getPaidScopeRecovery(db: DB, actor: Actor, taskId: string) {
  const origin = await originForTask(db,actor,taskId,false);
  const items = [];
  for (const code of modules) {
    if (!origin.compiled_modules?.includes(code) || !missing(origin.attributes,origin.commercial_snapshot,code)) continue;
    const events = await history(db,origin.order_line_id,code);
    const latest = events[0], candidate = await recoverable(db,origin,code);
    const active = latest?.action === "approve" && validApproval(latest,origin.order_line_id,origin.attributes,origin.commercial_snapshot,code);
    const evidence = latest?.action === "propose" || latest?.action === "approve" ? latest.evidence : candidate;
    const current = candidate && evidence && digest(candidate) === digest(evidence);
    const allowed = rights(actor,origin,latest);
    const source = latest && ["propose","approve"].includes(latest.action) && latest.task_id !== taskId &&
      origin.warehouse_id && latest.warehouse_id === origin.warehouse_id &&
      (await db.query(`SELECT 1 FROM inspection_tasks t ${inspectionWarehouseJoin()}
         WHERE t.id=$1 AND t.order_line_id=$2 AND t.state<>'VOID' AND $3=ANY(t.compiled_modules)
           AND NOT task_scope.conflicting AND task_scope.warehouse_id=$4`,
        [latest.task_id,origin.order_line_id,code,origin.warehouse_id])).rowCount;
    items.push({
      ...(source ? {source_task_id:latest.task_id} : {}),
      module_code: code, status: active ? "approved" : latest?.action === "propose" ? "pending" : candidate ? "recoverable" : "unverified",
      evidence, previous_id: latest?.id ?? null, expected_hash: digest(evidence ?? {}),
      allowed: { ...allowed, propose: allowed.propose && !!current, approve: allowed.approve && !!current },
      history: events.map(({id,action,actor_name,note,created_at,evidence_hash,evidence,ticket_no}) =>
        ({id,action,actor_name,note,created_at,evidence_hash,evidence,ticket_no})),
    });
  }
  return { public_no:origin.public_no, items };
}

export async function writePaidScopeRecovery(db: DB, actor: Actor, taskId: string, raw: unknown, sessionHash: string) {
  const input = paidScopeRecoverySchema.parse(raw);
  const origin = await originForTask(db,actor,taskId,true);
  await requireStaffMfa(db,actor,sessionHash,10);
  const code = input.module_code, next = input.action;
  guard(origin.compiled_modules.includes(code) && missing(origin.attributes,origin.commercial_snapshot,code) &&
    !["cancelled","closed"].includes(origin.order_state),"PAID_SCOPE_EVIDENCE_REQUIRED",evidenceProblem,409);
  const events = await history(db,origin.order_line_id,code);
  const latest = events[0];
  guard(input.previous_id === (latest?.id ?? null) && rights(actor,origin,latest)[next],
    "PAID_SCOPE_REVIEW_CONFLICT",reviewProblem,409);
  const decision = next === "approve" || next === "reject" || next === "withdraw" || next === "revoke";
  const source = next === "propose" || next === "approve" || next === "escalate" ? await recoverable(db,origin,code) : null;
  const evidence = decision ? latest.evidence : source ?? {};
  const evidenceHash = digest(evidence);
  guard(input.expected_hash === evidenceHash && (!decision || latest.evidence_hash === evidenceHash) &&
    (!(next === "propose" || next === "approve") || (source && digest(source) === evidenceHash)),
  "PAID_SCOPE_EVIDENCE_REQUIRED",evidenceProblem,409);
  let exceptionId: string | null = null, ticketId: string | null = null;
  if (next === "escalate") {
    const existing = (await db.query<{id:string;ticket_id:string}>(`SELECT e.id,e.ticket_id FROM inspection_task_exceptions e
      JOIN tickets t ON t.id=e.ticket_id AND t.org_id=e.org_id AND t.order_id=e.order_id
      WHERE e.task_id=$1 AND e.check_key=$2 AND e.status<>'resolved' AND t.state NOT IN ('resolved','closed') LIMIT 1`,
    [taskId,"paid_scope_"+code])).rows[0];
    const { reportTaskWorkbenchException } = await import("./inspection-workbench");
    const incident = existing ?? await reportTaskWorkbenchException(db,actor,taskId,{
      exception_type:"uninspectable", check_key:"paid_scope_"+code,
      note_zh:"原委托的 "+code+" 范围缺乏完整凭证，请通过售后核查原始单据，勿按现行模板替代。",
      note_en:"The original "+code+" scope needs supporting records. Please contact support for review.",
      escalate_to_ticket:true,
    });
    exceptionId = String(incident.id);
    ticketId = String(incident.ticket_id);
  }
  const row = await one<{id:string}>(db,`INSERT INTO paid_scope_recovery_events(
    org_id,order_id,order_line_id,service_group_id,task_id,warehouse_id,module_code,previous_id,action,actor_id,
    note,evidence_hash,evidence,exception_id,ticket_id)
    VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15) RETURNING id`,
  [origin.org_id,origin.order_id,origin.order_line_id,origin.service_group_id,taskId,origin.warehouse_id,code,
    latest?.id ?? null,next,actor.id,input.note,evidenceHash,evidence,exceptionId,ticketId]);
  await audit(db,actor,"paid_scope_"+next,"paid_scope_recovery_events",row.id,
    {order_line_id:origin.order_line_id,task_id:taskId,module_code:code,evidence_hash:evidenceHash,previous_id:latest?.id ?? null,ticket_id:ticketId});
  return {id:row.id,action:next,module_code:code,evidence_hash:evidenceHash};
}

// Called under the same organisation lock as recovery. An already delivered release
// returns before this guard. A new approval does not resurrect older candidate bytes.
export async function assertOriginalPaidScopeValid(db: DB, orderId: string, candidate:
  { version_id: string } | { order_line_id: string; fact_version_id: string }) {
  const business = "fact_version_id" in candidate;
  const {rows} = await db.query<Event & {attributes: Data; commercial_snapshot: Data; order_line_id: string; reviewed_before_freeze: boolean}>(
    `SELECT DISTINCT ON (e.order_line_id,e.module_code) e.*,l.attributes,o.commercial_snapshot,
       CASE WHEN $2::uuid IS NULL THEN EXISTS (
         SELECT 1 FROM report_versions v JOIN reports r ON r.id=v.report_id AND r.order_id=o.id
         WHERE v.id=$3 AND e.created_at<=v.created_at
       ) ELSE EXISTS (
         SELECT 1 FROM report_fact_versions f JOIN report_business_reports b ON b.id=f.business_report_id
           AND b.order_id=o.id AND b.order_line_id=l.id AND b.org_id=l.org_id
         WHERE f.id=$3 AND f.status='frozen' AND e.created_at<=f.created_at
       ) END reviewed_before_freeze
     FROM paid_scope_recovery_events e JOIN order_lines l ON l.id=e.order_line_id AND l.org_id=e.org_id
     JOIN orders o ON o.id=l.order_id AND o.org_id=e.org_id
     WHERE e.order_id=$1 AND o.id=e.order_id AND ($2::uuid IS NULL OR e.order_line_id=$2)
     ORDER BY e.order_line_id,e.module_code,e.event_no DESC`,
    [orderId,business ? candidate.order_line_id : null,business ? candidate.fact_version_id : candidate.version_id]);
  for (const row of rows) {
    guard(row.reviewed_before_freeze && validApproval(row,row.order_line_id,row.attributes,row.commercial_snapshot,row.module_code),
      "PAID_SCOPE_EVIDENCE_REQUIRED",evidenceProblem,409);
  }
}
