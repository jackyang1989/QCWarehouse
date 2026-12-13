import { z } from "zod";
import { receiptDecisionSql } from "./customer-order-actions";
import type { DB } from "../db";
import { requireCustomerActive } from "./auth";
import { assertOrgCommerceActive } from "./commerce-cart";
import { assertSiteAcceptingOrders } from "./global-config-inventory";
import { event, guard, isDemo, lock, one, organization, Problem, unresolvedQuotePayment, uuid, type Actor } from "./common";
import { inboundParcelOrders, inboundShortageConfirmed, orderAttributedParcelItems, orderInboundRegistration, orderQuotes, orderShipments } from "./fulfillment-reads";
import { scopeSupplementForOrder } from "./scope-payment";
import { customerItemHandlingHoldSql } from "./storage";
import { itemInspectionStageSql } from "./inspection-stage";
import { verifiedPhysicalReadiness, type PhysicalReadinessEvidence } from "./batch-readiness-evidence";

export const checkSchema = z.object({
  key:z.string().min(1).max(80), label:z.string().min(1).max(120), zh:z.string().min(1).max(120),
  type:z.enum(["boolean","number","text"]), unit:z.string().optional(), method:z.string().min(1), method_zh:z.string().min(1).optional(),
  required:z.boolean().default(true), evidence:z.boolean().default(false),
  kind:z.enum(["measurement","observation","shot","order_shot"]).optional(),
  component:z.string().min(1).max(40).optional(),
  precision:z.number().positive().optional(),
  diagram:z.string().max(200).nullable().optional(),
  derived:z.object({circumference_cm:z.string().optional()}).optional(),
  retry_threshold:z.number().positive().optional(),
  parts:z.array(z.string().min(1).max(60)).optional(),
  applies_if:z.record(z.string(),z.unknown()).optional(),
  required_if:z.record(z.string(),z.unknown()).optional(),
});
export const templateShotSchema = z.object({
  code:z.string().min(1).max(80),
  name:z.string().min(1).max(120),
  zh:z.string().max(120).optional(),
  required:z.boolean().default(true),
  component:z.string().min(1).max(40).optional(),
  required_if:z.record(z.string(),z.unknown()).optional(),
});
export const templateSchema=z.object({
  subcategory:z.string().max(60).optional(),
  checks:z.array(checkSchema).min(1).max(60),
  components:z.array(z.union([
    z.string().min(1).max(40),
    z.object({id:z.string().min(1).max(40),code:z.string().min(1).max(80)}),
  ])).optional(),
  diagram:z.string().max(200).nullable().optional(),
  parts:z.array(z.union([
    z.string().min(1).max(60),
    z.object({code:z.string().min(1).max(60),label:z.string().min(1).max(120)}),
  ])).optional(),
  measure_conditions:z.string().max(1000).optional(),
  measurement_policy:z.object({
    attempts:z.number().int().min(1).max(3).default(2),
    extra_attempt_on_difference:z.boolean().default(true),
    threshold_by_unit:z.record(z.string(),z.number().positive()).optional(),
  }).optional(),
  shots:z.array(templateShotSchema).optional(),
  order_shots:z.array(z.string().min(1).max(80)).optional(),
}).refine(
  t=>new Set(t.checks.map(c=>c.key)).size===t.checks.length,"Check keys must be unique.");
export const priceSchema=z.object({
  minimum:z.number().int().positive(),maximum:z.number().int().positive(),unit_cents:z.number().int().positive().optional(),
  package_cents:z.number().int().positive().optional(),business_days:z.number().int().positive(),demo:z.boolean().optional()
}).refine(p=>p.maximum>=p.minimum && Number(!!p.unit_cents)+Number(!!p.package_cents)===1);
// The compatibility URLs exist only to let old clients recover safely. Retain
// reads and obligations, never translate an obsolete SKU into a new charge.
export async function retiredOrderEntry(db: DB, actor: Actor, op: string): Promise<never> {
  // Existing client security/maintenance errors retain precedence. A permitted
  // account still cannot make a fresh legacy write, including in demo mode.
  if (op === "submitOrder") {
    await requireCustomerActive(db, actor);
    await assertSiteAcceptingOrders(db);
  }
  if (op === "createDraft" || op === "submitOrder") {
    await assertOrgCommerceActive(db, organization(actor));
  }
  throw new Problem("LEGACY_ORDER_ENTRY_RETIRED",
    "This order form has retired. Your previous data is unchanged. Review the details in your order history and use the inspection cart for new work.", 410);
}

export const referenceCategorySql=`coalesce(
  (select l.category_id::text from order_line_item_links a join order_lines l on l.id=a.order_line_id
   where a.item_id=r.item_id order by a.linked_at desc limit 1),
  r.authorization_snapshot->>'category_id'
)`;

const offersSql=`
  select o.id offer_id,o.sku_code,o.title,c.id category_id,c.slug category_slug,c.labels category,c.admission_snapshot,t.id template_version_id,t.content,
    st.code service,p.id price_version,p.rules
  from service_offers o join service_types st on st.id=o.service_type_id
  join offer_templates ot on ot.offer_id=o.id join categories c on c.id=ot.category_id
  join template_versions t on t.id=ot.template_version_id
  left join lateral(select * from sku_prices sp where sp.offer_id=o.id and effective_from<=now()
    and (effective_to is null or effective_to>now()) order by effective_from desc,version desc limit 1) p on true
  where o.enabled and c.status='ACTIVE' and c.admission_snapshot is not null and t.state='PUBLISHED'
    and exists(select 1 from template_capabilities tc where tc.template_version_id=t.id)
    and not exists(select 1 from template_capabilities tc join capabilities cap on cap.id=tc.capability_id
      where tc.template_version_id=t.id and (cap.revoked_at is not null or cap.approved_by is null))
`;
function allowOfferRow(row:{rules?:{demo?:boolean};admission_snapshot?:{demo?:boolean}},includeDemo=isDemo()) {
  return includeDemo || (row.rules?.demo!==true && row.admission_snapshot?.demo!==true);
}
export async function catalog(db:DB,includeDemo=isDemo()) {
  return (await db.query(offersSql+" order by o.sku_code,t.version desc")).rows
    .filter(row=>allowOfferRow(row,includeDemo))
    .map(({admission_snapshot: _admission, ...rest}) => rest);
}
export async function ownOrder(db:DB,actor:Actor,id:string,write=false) {
  const org=organization(actor);
  if(write) await lock(db,"org:"+org);
  return one(db,"select * from orders where id=$1 and org_id=$2"+(write?" for update":""),[id,org]);
}
export function orderDTO(o:{id:string;public_no:string;state:string;revision:number}) {
  return {id:o.id,public_no:o.public_no,state:o.state,revision:o.revision};
}
export const expiredManualInspectionPaymentSql=`o.state='awaiting_payment' and exists(
  select 1 from inspection_quotes q join charge_items c on c.inspection_quote_id=q.id and c.org_id=o.org_id
  where q.order_id=o.id and q.id::text=o.submission_snapshot->>'quote_id'
    and q.terms_snapshot ? 'manual_request_id' and q.accepted_at is not null and q.expires_at<=now()
    and c.scope_revision_id is null and c.instruction_id is null and c.voided_at is null and c.applied_payment_id is null and c.free_authorization is null
    and not ${unresolvedQuotePayment}
)`;
export const eligibleManualQuoteOrderSql=`(o.state='draft' or (${expiredManualInspectionPaymentSql}))`;

async function canRenewManualInspection(db:DB,id:string,state:string) {
  if(state!=="awaiting_payment") return false;
  return (await one<{renewable:boolean}>(db,`select (${expiredManualInspectionPaymentSql}) renewable from orders o where o.id=$1`,[id])).renewable;
}

export async function activatePaidOrder(db:DB,orderId:string) {
  await db.query(`insert into expected_items(order_line_id,position,declared_fields)
    select l.id,n,coalesce(l.draft_items->(n-1),'{}'::jsonb) from order_lines l
    cross join lateral generate_series(1,l.quantity) n where l.order_id=$1 on conflict do nothing`,[orderId]);
  await db.query("update orders set state='awaiting_samples',paid_at=now(),revision=revision+1 where id=$1",[orderId]);
  await readyOrder(db,orderId);
}

export function parseDateList(raw:unknown):Set<string> {
  if(!raw) return new Set();
  if(Array.isArray(raw)) {
    return new Set(raw.map(x=>String(x).trim()).filter(Boolean));
  }
  if(typeof raw!=="string") return new Set();
  const trimmed=raw.trim();
  if(!trimmed) return new Set();
  try {
    const parsed=JSON.parse(trimmed);
    if(Array.isArray(parsed)) return new Set(parsed.map(x=>String(x).trim()).filter(Boolean));
  } catch {
    // Fallback to comma/space separated YYYY-MM-DD strings
  }
  return new Set(trimmed.split(/[\s,]+/).map(x=>x.trim()).filter(Boolean));
}

export function businessDeadline(start:Date,days:number,holidays:Iterable<string>=[],extraWorkdays:Iterable<string>=[]) {
  const holidaySet=new Set(holidays);
  const extraSet=new Set(extraWorkdays);
  const d=new Date(start);
  while(days>0) {
    d.setUTCDate(d.getUTCDate()+1);
    const cn=new Date(d.valueOf()+8*3600000);
    const dateKey=cn.toISOString().slice(0,10);
    const dow=cn.getUTCDay();
    const isWorkday=extraSet.has(dateKey) || (dow!==0 && dow!==6 && !holidaySet.has(dateKey));
    if(isWorkday) days--;
  }
  return d;
}
export function orderItemReadiness(db:DB,id:string) {
  return one<{total:number;ready:number}>(db,`select count(*)::int total,count(*) filter(
    where w.identity_state='identified'
      and w.custody_state in ('received','stored')
      and (not coalesce(w.label_readback_required,false) or w.label_readback_verified_at is not null)
  )::int ready
    from order_lines l join expected_items e on e.order_line_id=l.id and e.in_scope
    left join order_line_item_links a on a.expected_item_id=e.id and a.unlinked_at is null
    left join warehouse_items w on w.id=a.item_id where l.order_id=$1`,[id]);
}

export const orderReceiptForDisplaySql=`CASE WHEN o.sampled_receipt_verified_at IS NOT NULL
  THEN o.sampled_receipt_verified_at
  WHEN NOT EXISTS (SELECT 1 FROM compiled_task_batches b WHERE b.order_id=o.id AND b.org_id=o.org_id)
  THEN o.samples_ready_at ELSE NULL END`;

export const orderAcceptsSampleAssignmentSql=`o.paid_at is not null and (
  o.state='awaiting_samples'
  or (o.state in ('queued','inspecting')
    and exists(select 1 from compiled_task_batches ctb where ctb.order_id=o.id and ctb.is_partial_batch and ctb.status<>'cancelled')
    and exists(select 1 from order_lines ol join expected_items ei on ei.order_line_id=ol.id and ei.in_scope
      where ol.order_id=o.id and not exists(select 1 from order_line_item_links a where a.expected_item_id=ei.id and a.unlinked_at is null)))
  or (o.state='on_hold' and o.held_from_state='awaiting_samples'
    and exists(select 1 from order_blocks b where b.order_id=o.id and b.reason='quantity_discrepancy'
      and b.resolved_at is null and exists(select 1 from tickets k where k.order_id=o.id and k.org_id=o.org_id
        and k.public_no like 'QTY-%' and k.details->>'package_id'=b.object_key and k.details->>'discrepancy_type'='shortage'))
    and not exists(select 1 from order_blocks b where b.order_id=o.id and b.reason<>'quantity_discrepancy' and b.resolved_at is null)
  )
)`;

// The order lock is held by both callers. Queuing one paid batch does not
// certify the receipt of any other commissioned item or change an old fact.
export async function recordSampledOrderReceipt(db: DB, id: string) {
  const {rows} = await db.query<PhysicalReadinessEvidence & {
    verified: boolean;
    not_after: Date;
  }>(`SELECT w.received_at AS "receivedAt", w.identified_at AS "identifiedAt",
        COALESCE(w.label_readback_required,false) AS "labelReadbackRequired",
        w.label_readback_verified_at AS "verifiedReadbackAt",
        COALESCE(w.identity_state='identified' AND p.state IN ('checked_in','stored') AND
          (w.custody_state IN ('received','stored') OR
            (w.custody_state IN ('outbound','disposed','shipped','dispatched','handed_over') AND
              EXISTS(SELECT 1 FROM inspection_tasks t
                WHERE t.order_line_id=l.id AND t.state IN ('SUBMITTED','QA_APPROVED')
                  AND (t.assignment_id=a.id OR EXISTS(SELECT 1 FROM group_members gm
                    WHERE gm.group_id=t.group_id AND gm.assignment_id=a.id AND gm.order_line_id=l.id))))),false) AS verified,
        statement_timestamp() AS not_after
      FROM orders o
      JOIN order_lines l ON l.order_id=o.id AND l.org_id=o.org_id
      JOIN expected_items e ON e.order_line_id=l.id AND e.in_scope
      LEFT JOIN order_line_item_links a ON a.expected_item_id=e.id AND a.order_line_id=l.id
        AND a.org_id=o.org_id AND a.unlinked_at IS NULL
      LEFT JOIN warehouse_items w ON w.id=a.item_id AND w.org_id=o.org_id
      LEFT JOIN packages p ON p.id=w.package_id AND p.org_id=o.org_id
      WHERE o.id=$1 AND o.sampled_receipt_verified_at IS NULL AND o.paid_at IS NOT NULL
        AND o.state IN ('awaiting_samples','queued','inspecting','qa_review')
        AND EXISTS(SELECT 1 FROM compiled_task_batches b
          WHERE b.order_id=o.id AND b.org_id=o.org_id AND b.status<>'cancelled')
        AND NOT EXISTS(SELECT 1 FROM order_blocks ob WHERE ob.order_id=o.id AND ob.resolved_at IS NULL)`, [id]);
  if (!rows.length || rows.some(r => !r.verified)) return;
  const readyAt = verifiedPhysicalReadiness(rows, rows[0]!.not_after);
  if (readyAt) await db.query(`UPDATE orders SET samples_ready_at=COALESCE(samples_ready_at,$2),
      sampled_receipt_verified_at=$2,revision=revision+1
    WHERE id=$1 AND sampled_receipt_verified_at IS NULL`, [id, readyAt]);
}

export async function refreshOrdersAfterSampleReadback(db: DB, verifiedItemIds: readonly string[]): Promise<string[]> {
  if (!verifiedItemIds.length) return [];
  let rows: {order_id:string}[];
  try {
    // Readback already holds the item lock; compilation can hold the order
    // lock first. Abort/retry rather than waiting in the opposite order.
    rows = (await db.query<{order_id:string}>(`
      SELECT o.id AS order_id FROM orders o
      WHERE EXISTS(SELECT 1 FROM order_line_item_links a
        JOIN order_lines l ON l.id=a.order_line_id AND l.org_id=a.org_id
        WHERE l.order_id=o.id AND l.org_id=o.org_id
          AND a.item_id=ANY($1::uuid[]) AND a.unlinked_at IS NULL)
        AND (o.state='awaiting_samples' OR
          (o.state IN ('queued','inspecting','qa_review') AND o.sampled_receipt_verified_at IS NULL
            AND EXISTS(SELECT 1 FROM compiled_task_batches b
              WHERE b.order_id=o.id AND b.org_id=o.org_id AND b.status<>'cancelled')))
      ORDER BY o.id FOR UPDATE OF o NOWAIT`, [verifiedItemIds])).rows;
  } catch (error) {
    guard((error as {code?:string}).code !== "55P03", "VERSION_CONFLICT",
      "Order preparation is changing. Reload the receiving list and retry the readback.", 409);
    throw error;
  }
  for (const row of rows) await readyOrder(db, row.order_id);
  return rows.map(row => row.order_id);
}

export async function readyOrder(db:DB,id:string) {
  const order=await one(db,"select * from orders where id=$1 for update",[id]);
  if (!order.sampled_receipt_verified_at && order.paid_at && ["queued","inspecting","qa_review"].includes(order.state)) {
    await recordSampledOrderReceipt(db, id);
  }
  if(order.state!=="awaiting_samples" || !order.paid_at) return;
  const samplingControlled=await one<{n:number}>(db,`select count(*)::int n
    from order_lines l
    left join commerce_service_groups g on g.id::text=l.options->>'service_group_id' and g.org_id=l.org_id
    where l.order_id=$1
      and (coalesce(g.is_full_batch_inbound,false)
        or (g.id is not null and g.sampling_strategy<>'full')
        or l.attributes->'module_coverages' @> '[{"variant_allocations":{}}]'::jsonb
        or exists(select 1 from sampling_plan_versions spv where spv.order_line_id=l.id and spv.status in ('locked','compiled')))`,[id]);
  if(samplingControlled.n>0) return;
  const counts=await orderItemReadiness(db,id);
  if(!counts.total || counts.total!==counts.ready || (await db.query("select 1 from order_blocks where order_id=$1 and resolved_at is null",[id])).rowCount) return;
  const lines=(await db.query(`select l.*,st.code service from order_lines l join service_offers o on o.id=l.offer_id join service_types st on st.id=o.service_type_id where l.order_id=$1`,[id])).rows;
  for(const line of lines) {
    const inScopeCount=await one<{n:number}>(db,"select count(*)::int n from expected_items where order_line_id=$1 and in_scope",[line.id]);
    if(!inScopeCount.n) continue;
    if(line.service==="inspection") {
      await db.query(`insert into inspection_tasks(order_line_id,template_version_id,assignment_id,state)
        select a.order_line_id,$2,a.id,'READY' from order_line_item_links a join expected_items e on e.id=a.expected_item_id
        where a.order_line_id=$1 and a.unlinked_at is null and e.in_scope on conflict do nothing`,[line.id,line.template_version_id]);
      continue;
    }
    const referenceId=line.options.reference_id??null;
    if(line.service==="reference_match") {
      const ref=(await db.query(`select r.id from reference_samples r join warehouse_items w on w.id=r.item_id where r.id=$1
        and r.org_id=$2 and r.state='active' and r.expires_at>now() and w.custody_state='stored'
        and not exists(select 1 from reference_reservations where reference_id=r.id and released_at is null)
        and not exists(select 1 from disposition_requests where item_id=w.id and state not in ('completed','cancelled')) for update of r,w`,[referenceId,order.org_id])).rows[0];
      guard(ref,"REFERENCE_UNAVAILABLE","The selected reference sample is expired or unavailable.");
    }
    const group=await one<{id:string}>(db,`insert into inspection_groups(order_line_id,purpose,reference_id) values($1,$2,$3) returning id`,[line.id,line.service,referenceId]);
    await db.query(`insert into group_members(group_id,assignment_id,order_line_id)
      select $1,a.id,a.order_line_id from order_line_item_links a join expected_items e on e.id=a.expected_item_id
      where a.order_line_id=$2 and a.unlinked_at is null and e.in_scope`,[group.id,line.id]);
    if(referenceId) await db.query("insert into reference_reservations(id,reference_id,group_id,reserved_at) values($1,$2,$3,now())",[uuid(),referenceId,group.id]);
    await db.query("insert into inspection_tasks(order_line_id,template_version_id,group_id,state) values($1,$2,$3,'READY')",[line.id,line.template_version_id,group.id]);
  }
  const calendarRows=(await db.query<{key:string;value:string}>("select key,value from app_config where key in ('calendar.holidays','business_holidays','calendar.extra_workdays')")).rows;
  const holidays=new Set<string>();
  const extraWorkdays=new Set<string>();
  for(const row of calendarRows) {
    const parsed=parseDateList(row.value);
    if(row.key==="calendar.extra_workdays") parsed.forEach(d=>extraWorkdays.add(d));
    else parsed.forEach(d=>holidays.add(d));
  }
  const days=Math.max(...order.submission_snapshot.lines.map((x:{business_days:number})=>x.business_days));
  await db.query("update orders set state='queued',samples_ready_at=coalesce(samples_ready_at,now()),sla_due_at=coalesce(sla_due_at,$2),revision=revision+1 where id=$1",
    [id,businessDeadline(new Date(),days,holidays,extraWorkdays)]);
  await event(db,"order.ready",{order_id:id});
}
export type ExpectedLineBreakdown={
  order_line_id:string;
  expected_line_id:string;
  sku_code:string;
  product_name:string;
  color_declared:string;
  size_label:string;
  supplier_alias:string;
  tracking_no:string;
  carrier_code:string;
  purchase_order_ref:string;
  unit_price_note:string;
  expected_qty:number;
  arrived_qty:number;
  identified_qty:number;
  mismatch_qty:number;
  damaged_qty:number;
  missing_qty:number;
  unverified_short_qty:number;
  confirmed_short_qty:number;
  unidentified_pending_qty:number;
  extra_qty:number;
  inspected_qty:number;
  outstanding_qty:number;
  linked_item_codes:string[];
  evidence_ids:string[];
};

export type ParcelReconciliationRow={
  advice_id:string;
  tracking_norm:string;
  carrier_code:string|null;
  carrier_name:string|null;
  package_code:string|null;
  warehouse_state:string|null;
  received_at:Date|string|null;
  outer_condition:string|null;
  supplier_alias:string;
  contents_unknown:boolean;
  declared_qty:number;
  logged_item_count:number;
  identified_item_count:number;
  unidentified_item_count:number;
  damaged_item_count:number;
  short_qty:number;
  unverified_short_qty:number;
  confirmed_short_qty:number;
  extra_qty:number;
  item_codes:string[];
};

export function summarizeExpectedLines(
  lines:{id:string;quantity:number;attributes?:Record<string,unknown>|null;draft_items?:unknown[]|null}[],
  expectedRows:{
    id?:string;
    expected_item_id?:string;
    order_line_id:string;
    position?:number;
    declared_fields?:Record<string,unknown>|null;
    item_id?:string|null;
    linked_item_id?:string|null;
    code?:string|null;
    identity_state?:string|null;
    condition_state?:string|null;
    inspection_stage?:string|null;
  }[],
  parcelRows:{
    id:string;
    tracking_norm:string;
    carrier_code?:string|null;
    carrier_name?:string|null;
    package_code?:string|null;
    warehouse_state?:string|null;
    received_at?:Date|string|null;
    outer_condition?:string|null;
    received_quantity?:number|null;
    logged_item_count?:number|null;
    identified_item_count?:number|null;
    damaged_item_count?:number|null;
    item_codes?:string[]|null;
    shared_parcel?:boolean;
    shortage_confirmed?:boolean;
  }[]=[]
) {
  const breakdown:ExpectedLineBreakdown[]=[];
  const purchaseEvidences:Record<string,unknown>[]=[];
  const plannedParcels:Record<string,unknown>[]=[];
  const supplierSet=new Set<string>();
  const waybillSet=new Set<string>();
  const normTrack=(v:unknown)=>String(v??"").replace(/\s+/g,"").toUpperCase();

  for(const line of lines) {
    const attrs=(line.attributes??{}) as Record<string,unknown>;
    if(Array.isArray(attrs.purchase_evidences)) {
      for(const ev of attrs.purchase_evidences) {
        if(ev && typeof ev==="object") purchaseEvidences.push({...(ev as Record<string,unknown>),order_line_id:line.id});
      }
    }
    if(Array.isArray(attrs.planned_parcels)) {
      for(const pp of attrs.planned_parcels) {
        if(pp && typeof pp==="object") {
          const rec=pp as Record<string,unknown>;
          plannedParcels.push({...rec,order_line_id:line.id});
          const tn=normTrack(rec.tracking_no);
          if(tn && tn.length>=5) waybillSet.add(tn);
          const sup=String(rec.supplier_alias??"").trim();
          if(sup) supplierSet.add(sup);
        }
      }
    }
    const lineRows=expectedRows.filter(r=>r.order_line_id===line.id && (r.id || r.expected_item_id));
    const draftFallback=Array.isArray(line.draft_items)?(line.draft_items as Record<string,unknown>[]):[];
    const declaredExpected=Array.isArray(attrs.expected_lines)?(attrs.expected_lines as Record<string,unknown>[]):[];

    if(declaredExpected.length>0) {
      const assignedRowIds=new Set<string>();
      const matchedByIdx:(typeof lineRows)[]=[];
      const bucketMeta:Array<{
        el:Record<string,unknown>;elId:string;skuCode:string;productName:string;colorDeclared:string;
        sizeLabel:string;supplierAlias:string;trackingNo:string;carrierCode:string;poRef:string;
        unitPriceNote:string;declaredQty:number;
      }>=[];
      for(let idx=0;idx<declaredExpected.length;idx++) {
        const el=declaredExpected[idx]??{};
        const elId=String(el.id??`EL-${idx+1}`);
        const skuCode=String(el.sku_code??"").trim();
        const productName=String(el.product_name??attrs.name??"").trim();
        const colorDeclared=String(el.color_declared??"").trim();
        const sizeLabel=String(el.size_label??"").trim();
        const supplierAlias=String(el.supplier_alias??attrs.supplier_alias??attrs.supplier_ref??"").trim();
        const trackingNo=normTrack(el.tracking_no??attrs.tracking_no);
        const carrierCode=String(el.carrier_code??"").trim().toUpperCase();
        const poRef=String(el.purchase_order_ref??"").trim();
        const unitPriceNote=String(el.unit_price_note??"").trim();
        const declaredQty=Math.max(0,Number(el.quantity??0)||0);
        if(supplierAlias) supplierSet.add(supplierAlias);
        if(trackingNo && trackingNo.length>=5) waybillSet.add(trackingNo);

        const matched=lineRows.filter(r=>{
          const rowKey=String(r.expected_item_id??r.id);
          if(assignedRowIds.has(rowKey)) return false;
          const df=(r.declared_fields??{}) as Record<string,unknown>;
          if(df.expected_line_id && String(df.expected_line_id)===elId) return true;
          const rSku=String(df.sku_code??df.sample_code??"").trim();
          const rColor=String(df.color_declared??df.color??"").trim();
          const rSize=String(df.size_label??df.size??"").trim();
          return !df.expected_line_id && (
            (skuCode && rSku===skuCode)
            || (!skuCode && colorDeclared && sizeLabel && rColor===colorDeclared && rSize===sizeLabel)
          );
        });
        const boundedMatched=matched.slice(0,declaredQty||matched.length);
        for(const m of boundedMatched) assignedRowIds.add(String(m.expected_item_id??m.id));
        matchedByIdx.push(boundedMatched);
        bucketMeta.push({el,elId,skuCode,productName,colorDeclared,sizeLabel,supplierAlias,trackingNo,carrierCode,poRef,unitPriceNote,declaredQty});
      }
      const leftoverRows=lineRows.filter(r=>!assignedRowIds.has(String(r.expected_item_id??r.id)));
      for(let idx=0;idx<bucketMeta.length&&leftoverRows.length>0;idx++) {
        const cap=bucketMeta[idx].declaredQty;
        const cur=matchedByIdx[idx];
        while((cap===0||cur.length<cap)&&leftoverRows.length>0) {
          cur.push(leftoverRows.shift()!);
        }
      }
      for(let idx=0;idx<bucketMeta.length;idx++) {
        const {el,elId,skuCode,productName,colorDeclared,sizeLabel,supplierAlias,trackingNo,carrierCode,poRef,unitPriceNote,declaredQty}=bucketMeta[idx];
        const boundedMatched=matchedByIdx[idx];
        const arrivedQty=boundedMatched.filter(r=>Boolean(r.item_id||r.linked_item_id)).length;
        const identifiedQty=boundedMatched.filter(r=>r.identity_state==="identified").length;
        const mismatchQty=boundedMatched.filter(r=>r.identity_state==="mismatch").length;
        const damagedQty=boundedMatched.filter(r=>Boolean(r.item_id||r.linked_item_id)&&r.condition_state&&!["good","unchecked"].includes(r.condition_state)).length;
        const inspectedQty=boundedMatched.filter(r=>r.inspection_stage==="inspected").length;
        const extraQty=Math.max(0,arrivedQty-declaredQty);
        const linkedItemCodes=boundedMatched.map(r=>String(r.code??"").trim()).filter(Boolean);
        const evidenceIds=Array.isArray(el.evidence_ids)?el.evidence_ids.map(x=>String(x)):[];
        breakdown.push({
          order_line_id:line.id,
          expected_line_id:elId,
          sku_code:skuCode,
          product_name:productName,
          color_declared:colorDeclared,
          size_label:sizeLabel,
          supplier_alias:supplierAlias,
          tracking_no:trackingNo,
          carrier_code:carrierCode,
          purchase_order_ref:poRef,
          unit_price_note:unitPriceNote,
          expected_qty:declaredQty,
          arrived_qty:arrivedQty,
          identified_qty:identifiedQty,
          mismatch_qty:mismatchQty,
          damaged_qty:damagedQty,
          missing_qty:0,
          unverified_short_qty:0,
          confirmed_short_qty:0,
          unidentified_pending_qty:0,
          extra_qty:extraQty,
          inspected_qty:inspectedQty,
          outstanding_qty:Math.max(0,declaredQty-identifiedQty),
          linked_item_codes:linkedItemCodes,
          evidence_ids:evidenceIds,
        });
      }
      continue;
    }

    // Legacy / item-level fallback: group identical variant tuples
    const groupMap=new Map<string,{item:ExpectedLineBreakdown;ids:Set<string>}>();
    const sourceRows=lineRows.length>0
      ?lineRows.map(r=>({
        rowId:String(r.expected_item_id??r.id),
        df:(r.declared_fields??{}) as Record<string,unknown>,
        code:String(r.code??"").trim(),
        arrived:Boolean(r.item_id||r.linked_item_id),
        identified:r.identity_state==="identified",
        mismatch:r.identity_state==="mismatch",
        damaged:Boolean(r.item_id||r.linked_item_id)&&Boolean(r.condition_state)&&!["good","unchecked"].includes(String(r.condition_state)),
        inspected:r.inspection_stage==="inspected",
      }))
      :draftFallback.map((df,idx)=>({
        rowId:`draft-${idx}`,
        df,
        code:"",
        arrived:false,
        identified:false,
        mismatch:false,
        damaged:false,
        inspected:false,
      }));
    for(const entry of sourceRows) {
      const df=entry.df;
      const sku=String(df.sku_code??df.sample_code??attrs.sample_code_prefix??"").trim();
      const prod=String(df.name??attrs.name??"").trim();
      const color=String(df.color_declared??df.color??attrs.color_declared??"").trim();
      const size=String(df.size_label??df.size??attrs.size_label??"").trim();
      const sup=String(df.supplier_alias??df.supplier??attrs.supplier_alias??attrs.supplier_ref??"").trim();
      const track=normTrack(df.declared_tracking_no??df.tracking_no??attrs.tracking_no);
      if(sup) supplierSet.add(sup);
      if(track && track.length>=5) waybillSet.add(track);
      const groupKey=[line.id,prod,color,size,sup,track,sourceRows.length<=3?sku:""].join("|");
      let bucket=groupMap.get(groupKey);
      if(!bucket) {
        bucket={
          item:{
            order_line_id:line.id,
            expected_line_id:String(df.expected_line_id??`LEGACY-${groupMap.size+1}`),
            sku_code:sku,
            product_name:prod,
            color_declared:color,
            size_label:size,
            supplier_alias:sup,
            tracking_no:track,
            carrier_code:String(df.carrier_code??"").trim().toUpperCase(),
            purchase_order_ref:String(df.purchase_order_ref??"").trim(),
            unit_price_note:String(df.unit_price_note??"").trim(),
            expected_qty:0,
            arrived_qty:0,
            identified_qty:0,
            mismatch_qty:0,
            damaged_qty:0,
            missing_qty:0,
            unverified_short_qty:0,
            confirmed_short_qty:0,
            unidentified_pending_qty:0,
            extra_qty:0,
            inspected_qty:0,
            outstanding_qty:0,
            linked_item_codes:[],
            evidence_ids:[],
          },
          ids:new Set(),
        };
        groupMap.set(groupKey,bucket);
      }
      bucket.item.expected_qty+=1;
      if(entry.arrived) bucket.item.arrived_qty+=1;
      if(entry.identified) bucket.item.identified_qty+=1;
      if(entry.mismatch) bucket.item.mismatch_qty+=1;
      if(entry.damaged) bucket.item.damaged_qty+=1;
      if(entry.inspected) bucket.item.inspected_qty+=1;
      if(entry.code) bucket.item.linked_item_codes.push(entry.code);
      bucket.item.outstanding_qty=Math.max(0,bucket.item.expected_qty-bucket.item.identified_qty);
    }
    for(const b of groupMap.values()) breakdown.push(b.item);
  }

  const expectedUnitsTotal=breakdown.reduce((s,r)=>s+r.expected_qty,0) || lines.reduce((s,l)=>s+(Number(l.quantity)||0),0);
  const arrivedUnitsTotal=breakdown.reduce((s,r)=>s+r.arrived_qty,0);
  const identifiedUnitsTotal=breakdown.reduce((s,r)=>s+r.identified_qty,0);
  const inspectedUnitsTotal=breakdown.reduce((s,r)=>s+r.inspected_qty,0);
  const mismatchUnitsTotal=breakdown.reduce((s,r)=>s+r.mismatch_qty,0);
  const checkedInParcels=parcelRows.filter(p=>Boolean(p.warehouse_state));
  const parcelLoggedTotal=checkedInParcels.reduce((s,p)=>s+(Number(p.logged_item_count??p.received_quantity??0)||0),0);
  const loggedUnitsTotal=Math.max(parcelLoggedTotal,arrivedUnitsTotal);
  const unidentifiedUnitsTotal=Math.max(0,parcelLoggedTotal-identifiedUnitsTotal-mismatchUnitsTotal);
  const parcelDamagedTotal=checkedInParcels.reduce((s,p)=>s+(Number(p.damaged_item_count??0)||0),0);
  const damagedUnitsTotal=Math.max(parcelDamagedTotal,breakdown.reduce((s,r)=>s+r.damaged_qty,0));
  const anyContentsUnknown=plannedParcels.some(pp=>Boolean(pp.contents_unknown));
  const allExpectedParcelsCheckedIn=checkedInParcels.length>0
    && checkedInParcels.length===parcelRows.length
    && (plannedParcels.length===0 || checkedInParcels.length>=plannedParcels.length);
  const allExpectedParcelsCounted=allExpectedParcelsCheckedIn&&checkedInParcels.every(p=>
    p.shortage_confirmed||Number(p.logged_item_count??p.received_quantity??0)>0);

  const parcelReconciliation:ParcelReconciliationRow[]=parcelRows.map(p=>{
    const tn=normTrack(p.tracking_norm);
    const matchingPlanned=plannedParcels.find(pp=>normTrack(pp.tracking_no)===tn);
    const matchingLines=breakdown.filter(b=>b.tracking_no===tn);
    const trackingDeclaredQty=matchingLines.reduce((s,b)=>s+b.expected_qty,0);
    const singleBoxFallback=parcelRows.length===1 && plannedParcels.length<=1 && !anyContentsUnknown && breakdown.every(b=>!b.tracking_no);
    const declaredQty=trackingDeclaredQty>0?trackingDeclaredQty:singleBoxFallback?expectedUnitsTotal:0;
    const contentsUnknown=Boolean(matchingPlanned?.contents_unknown)||(trackingDeclaredQty===0 && parcelRows.length>1);
    const loggedCount=Number(p.logged_item_count??p.received_quantity??0)||0;
    const identifiedCount=Number(p.identified_item_count??0)||0;
    const unidentifiedCount=Math.max(0,loggedCount-identifiedCount);
    const damagedCount=Number(p.damaged_item_count??0)||0;
    const checkedIn=Boolean(p.warehouse_state);
    const shortQty=checkedIn && (p.shortage_confirmed||loggedCount>0&&!p.shared_parcel)&&declaredQty>0?Math.max(0,declaredQty-loggedCount):0;
    const extraQty=checkedIn && declaredQty>0?Math.max(0,loggedCount-declaredQty):0;
    const confirmedShortQty=p.shortage_confirmed&&unidentifiedCount===0?shortQty:0;
    const unverifiedShortQty=shortQty-confirmedShortQty;
    return {
      advice_id:p.id,
      tracking_norm:p.tracking_norm,
      carrier_code:p.carrier_code??null,
      carrier_name:p.carrier_name??null,
      package_code:p.package_code??null,
      warehouse_state:p.warehouse_state??null,
      received_at:p.received_at??null,
      outer_condition:p.outer_condition??null,
      supplier_alias:String(matchingPlanned?.supplier_alias??"").trim()||matchingLines.map(m=>m.supplier_alias).filter(Boolean).join(", ")||"—",
      contents_unknown:contentsUnknown,
      declared_qty:declaredQty,
      logged_item_count:loggedCount,
      identified_item_count:identifiedCount,
      unidentified_item_count:unidentifiedCount,
      damaged_item_count:damagedCount,
      short_qty:shortQty,
      unverified_short_qty:unverifiedShortQty,
      confirmed_short_qty:confirmedShortQty,
      extra_qty:extraQty,
      item_codes:Array.isArray(p.item_codes)?p.item_codes:[],
    };
  });

  // Never attribute per-SKU Missing to in-transit parcels or while physically logged units are awaiting SKU identification
  for(const row of breakdown) {
    const rowCheckedIn=row.tracking_no
      ?checkedInParcels.some(p=>p.shortage_confirmed&&normTrack(p.tracking_norm)===row.tracking_no)
      :parcelRows.length===1&&parcelRows.some(p=>p.shortage_confirmed);
    if(!rowCheckedIn) {
      row.unidentified_pending_qty=0;
      row.missing_qty=0;
      row.unverified_short_qty=0;
      row.confirmed_short_qty=0;
    } else if(unidentifiedUnitsTotal>0) {
      row.unidentified_pending_qty=Math.max(0,row.expected_qty-row.identified_qty);
      row.missing_qty=0;
      row.unverified_short_qty=0;
      row.confirmed_short_qty=0;
    } else if(row.arrived_qty<row.expected_qty) {
      const short=Math.max(0,row.expected_qty-row.arrived_qty);
      row.missing_qty=short;
      row.confirmed_short_qty=short;
      row.unverified_short_qty=0;
      row.unidentified_pending_qty=0;
    }
  }

  const parcelDeclaredSum=parcelReconciliation.reduce((s,pr)=>s+pr.declared_qty,0);
  const canUseOrderTotalShort=allExpectedParcelsCounted&&!parcelRows.some(p=>p.shared_parcel)
    && (plannedParcels.length===0 || parcelDeclaredSum>=expectedUnitsTotal);
  const shortUnitsTotal=canUseOrderTotalShort
    ?Math.max(0,expectedUnitsTotal-loggedUnitsTotal)
    :parcelReconciliation.reduce((s,pr)=>s+pr.short_qty,0);
  const extraUnitsTotal=allExpectedParcelsCounted
    ?Math.max(0,loggedUnitsTotal-expectedUnitsTotal)
    :parcelReconciliation.reduce((s,pr)=>s+pr.extra_qty,0);
  const unarrivedUnitsTotal=canUseOrderTotalShort
    ?0
    :Math.max(0,expectedUnitsTotal-loggedUnitsTotal-shortUnitsTotal);
  const confirmedShortUnitsTotal=Math.min(shortUnitsTotal,parcelReconciliation.reduce((s,p)=>s+p.confirmed_short_qty,0));
  const unverifiedShortUnitsTotal=shortUnitsTotal-confirmedShortUnitsTotal;
  const reconciliationStatus=checkedInParcels.length===0
    ?"awaiting_arrival"
    :confirmedShortUnitsTotal>0
      ?"confirmed_shortage"
      :(unverifiedShortUnitsTotal>0 || extraUnitsTotal>0 || damagedUnitsTotal>0 || mismatchUnitsTotal>0)
        ?"discrepancy_under_review"
        :unidentifiedUnitsTotal>0||allExpectedParcelsCheckedIn&&!allExpectedParcelsCounted
          ?"received_pending_identification"
          :!allExpectedParcelsCheckedIn||unarrivedUnitsTotal>0
            ?"awaiting_arrival"
            :"matched";
  const hasIntakeDiscrepancy=checkedInParcels.length>0 && (
    shortUnitsTotal>0
    || extraUnitsTotal>0
    || parcelReconciliation.some(pr=>["crushed","torn","wet"].includes(String(pr.outer_condition??"")))
    || damagedUnitsTotal>0
    || mismatchUnitsTotal>0
  );

  return {
    lines_breakdown:breakdown,
    expected_lines_count:breakdown.length,
    expected_units_total:expectedUnitsTotal,
    arrived_units_total:arrivedUnitsTotal,
    logged_units_total:loggedUnitsTotal,
    identified_units_total:identifiedUnitsTotal,
    unidentified_units_total:unidentifiedUnitsTotal,
    unarrived_units_total:unarrivedUnitsTotal,
    short_units_total:shortUnitsTotal,
    unverified_short_units_total:unverifiedShortUnitsTotal,
    confirmed_short_units_total:confirmedShortUnitsTotal,
    reconciliation_status:reconciliationStatus,
    extra_units_total:extraUnitsTotal,
    damaged_units_total:damagedUnitsTotal,
    mismatch_units_total:mismatchUnitsTotal,
    checked_in_parcels_count:checkedInParcels.length,
    all_expected_parcels_checked_in:allExpectedParcelsCheckedIn,
    any_contents_unknown:anyContentsUnknown,
    has_intake_discrepancy:hasIntakeDiscrepancy,
    parcel_reconciliation:parcelReconciliation,
    inspected_units_total:inspectedUnitsTotal,
    outstanding_units_total:Math.max(0,expectedUnitsTotal-identifiedUnitsTotal),
    suppliers:[...supplierSet],
    declared_waybills:[...waybillSet],
    purchase_evidences:purchaseEvidences,
    planned_parcels:plannedParcels,
  };
}

// The pointer on reports describes the legacy full-order report. Modern
// deliveries are per business report. Use its latest customer release, never
// draft facts; the order timestamp alone cannot prove a release.
export const orderBusinessReportStateSql=`case when exists (
    select 1 from report_business_reports br
    join lateral (
      select rel.id from report_publish_releases rel
      where rel.business_report_id=br.id and rel.org_id=br.org_id and rel.order_id=br.order_id
      order by rel.published_at desc,rel.created_at desc limit 1
    ) latest on true
    where br.org_id=o.org_id and br.order_id=o.id
      and not exists(select 1 from report_release_status_overrides ov where ov.release_id=latest.id and ov.status='revoked')
  ) then case when o.report_published_at is null then 'partial' else 'published' end end`;

// Both callers supply active inbound records already scoped by order/org.
// Never infer a physical association from a display code or declared waybill.
export function uniqueInboundByPackage<T extends {package_id?:string|null}>(parcels:T[]) {
  const byPackage=new Map<string,T|null>();
  for(const parcel of parcels) if(parcel.package_id)
    byPackage.set(parcel.package_id,byPackage.has(parcel.package_id)?null:parcel);
  return byPackage;
}

export async function orderDetail(db:DB,actor:Actor,id:string) {
  const order=await ownOrder(db,actor,id);
  const lines=(await db.query(`select l.id,l.offer_id,l.category_id,l.template_version_id,l.quantity,l.options,l.attributes,l.draft_items,
    so.title,so.sku_code,st.code service
    from order_lines l join service_offers so on so.id=l.offer_id join service_types st on st.id=so.service_type_id
    where l.order_id=$1 order by l.id`,[id])).rows;
  const rows=(await db.query(`select e.id,e.position,e.declared_fields,e.in_scope,l.id as order_line_id,l.quantity,so.title,st.code service,
    w.id item_id,w.code,w.identity_state,w.condition_state,w.custody_state,w.storage_until,pkg.code package_code,pkg.id package_id,
    ${itemInspectionStageSql} inspection_stage,
    ${customerItemHandlingHoldSql} handling_hold,
    (select max(p.ends_at) from storage_periods p where p.item_id=w.id) paid_storage_until,
    (select jsonb_build_object('id',d.id,'action',d.action,'state',d.state,
      'awaiting_batch',d.action<>'retain' and not exists(select 1 from dispatch_batch_items bi where bi.disposition_id=d.id and bi.released_at is null),
      'can_cancel',d.state='requested' and not exists(
        select 1 from dispatch_batch_items bi join dispatch_batches b on b.id=bi.batch_id and b.org_id=bi.org_id
        where bi.disposition_id=d.id and bi.org_id=d.org_id and bi.released_at is null and b.state<>'draft'))
      from disposition_requests d where d.item_id=w.id and d.org_id=w.org_id and d.state not in ('completed','cancelled')) instruction
    from order_lines l join service_offers so on so.id=l.offer_id join service_types st on st.id=so.service_type_id
    left join expected_items e on e.order_line_id=l.id and e.in_scope
    left join order_line_item_links a on a.expected_item_id=e.id and a.unlinked_at is null
    left join warehouse_items w on w.id=a.item_id and w.org_id=$2
    left join packages pkg on pkg.id=w.package_id and pkg.org_id=w.org_id
    where l.order_id=$1 order by l.id,e.position`,[id,order.org_id])).rows;
  const progress=await one(db,`select r.published_version,${orderBusinessReportStateSql} business_report_state,${scopeSupplementForOrder} scope_payment,
    ${orderReceiptForDisplaySql} samples_ready_confirmed_at,
    inbound_registration.parcel_registration_due,inbound_registration.unregistered_waybills
    from orders o left join reports r on r.order_id=o.id ${orderInboundRegistration}
    where o.id=$1 and o.org_id=$2`,[id,order.org_id]);
  const manualQuoteRenewable=await canRenewManualInspection(db,id,order.state);
  const manual=(order.state==="draft"||manualQuoteRenewable)?(await db.query(`
    select case when r.state='offered' and q.id is null then 'expired' else r.state end state,
      q.id,q.order_id,q.revision,q.amount_cents,q.expires_at,q.line_snapshot
    from manual_quote_requests r left join inspection_quotes q on q.id=r.accepted_quote_id
      and q.expires_at>now() and q.accepted_at is null
    where r.order_id=$1 and r.revision=$2`,[id,order.revision])).rows[0]:null;
  const parcels=(await db.query(`select ao.advice_id id,t.tracking_norm,t.carrier_code,c.labels->>'en' carrier_name,
    t.transport_state,t.sync_state,p.id package_id,p.code package_code,p.state warehouse_state,p.received_quantity,
    p.received_at,
    substring(p.condition_note from '^\\[outer:(intact|crushed|torn|wet)\\]') outer_condition,
    attributed.logged logged_item_count,attributed.identified identified_item_count,
    attributed.damaged damaged_item_count,attributed.item_codes,${inboundParcelOrders}>1 shared_parcel,
    ${inboundShortageConfirmed} shortage_confirmed,receipt.needs_response discrepancy_response_due,
    case when receipt.needs_response then receipt.pending_kind end discrepancy_kind,
    case when receipt_case.id is not null then jsonb_build_object('id',receipt_case.id,'public_no',receipt_case.public_no,
      'state',receipt_case.state,'discrepancy_resolution',receipt_case.resolution,'created_at',receipt_case.created_at) end discrepancy_case
    from advice_orders ao join orders o on o.id=ao.order_id and o.org_id=ao.org_id
    join tracking_records t on t.advice_id=ao.advice_id and t.org_id=ao.org_id and t.direction='inbound' and t.closed_at is null
    left join packages p on p.id=t.package_id and p.org_id=ao.org_id and (p.advice_id is null or p.advice_id=ao.advice_id)
    ${orderAttributedParcelItems}
    ${receiptDecisionSql()}
    left join carriers c on c.code=t.carrier_code
    where ao.order_id=$1 and ao.org_id=$2 order by t.tracking_norm`,[id,order.org_id])).rows;
  const trackingByPackage=uniqueInboundByPackage(parcels);
  const items=rows.map(({package_id,...row})=>{
    const inbound=package_id?trackingByPackage.get(package_id):null;
    return {...row,inbound_advice_id:inbound?.id??null,inbound_tracking_norm:inbound?.tracking_norm??null};
  });
  const cases=(await db.query(`select id,public_no,subject,state from tickets
    where order_id=$1 and org_id=$2 order by created_at desc limit 50`,[id,order.org_id])).rows;
  const lateSampleRegistration=(await db.query(`select 1 from scope_revisions where order_id=$1 and accepted_at is not null
    and proposed_snapshot->>'conversion'='three_to_two' limit 1`,[id])).rowCount===1;
  // Preserve the old single-parcel read shape only where it is unambiguous.
  const discrepancyResolutionRecord=parcels.length===1&&parcels[0].discrepancy_case?.discrepancy_resolution
    ?parcels[0].discrepancy_case:null;
  const consents=(await db.query(`select c.id,c.created_at,c.acknowledgements,
    jsonb_agg(jsonb_build_object('kind',t.kind,'version',t.version) order by t.kind) policies
    from consents c join terms_versions t on t.id=any(c.terms_version_ids)
    where c.order_id=$1 group by c.id order by c.created_at desc,c.id`,[id])).rows;
  const shipments=await orderShipments(db,id,order.org_id);
  const quotes=(await orderQuotes(db,id,order.org_id)).map(({id,revision,purpose,action,state,amount_cents,expires_at,batch_id,item_codes,unified_dispatch_billing})=>
    ({id,revision,purpose,action,state,amount_cents,expires_at,batch_id:batch_id??null,item_codes:item_codes??null,unified_dispatch_billing}));
  const tasks=(await db.query(`select t.id,t.state,tv.template_key,w.code item_code,
    so.title->>'en' service_title,st.code service,
    e.declared_fields->>'name' product_name,e.declared_fields->>'sku_code' sku_code,
    e.declared_fields->>'color_declared' color_declared,e.declared_fields->>'size_label' size_label
    from inspection_tasks t join order_lines l on l.id=t.order_line_id
    join service_offers so on so.id=l.offer_id join service_types st on st.id=so.service_type_id
    join template_versions tv on tv.id=t.template_version_id
    left join order_line_item_links a on a.id=t.assignment_id
    left join expected_items e on e.id=a.expected_item_id
    left join warehouse_items w on w.id=a.item_id
    where l.order_id=$1 and t.state<>'VOID'
    order by l.id,w.code nulls last,t.id`,[id])).rows;
  const tasks_summary={
    total:tasks.length,
    ready:tasks.filter(t=>t.state==="READY").length,
    in_progress:tasks.filter(t=>t.state==="IN_PROGRESS").length,
    submitted:tasks.filter(t=>t.state==="SUBMITTED").length,
    completed:tasks.filter(t=>["QA_APPROVED","COMPLETED"].includes(t.state)).length,
    returned:tasks.filter(t=>order.state==="inspecting"&&t.state==="IN_PROGRESS").length,
  };
  const expected_lines_summary={...summarizeExpectedLines(lines,rows,parcels),discrepancy_resolution_record:discrepancyResolutionRecord};
  return {...orderDTO(order as Parameters<typeof orderDTO>[0]),price_cents:order.price_cents,
    late_sample_registration:lateSampleRegistration,
    customer_notes:order.customer_notes??null,held_at:order.held_at??null,held_from_state:order.held_from_state??null,hold_reason:order.hold_reason??null,
    created_at:order.created_at,report_published_at:order.report_published_at??null,closed_at:order.closed_at??null,paid_at:order.paid_at??null,samples_ready_at:order.samples_ready_at??null,
    samples_ready_confirmed_at:progress.samples_ready_confirmed_at,sla_due_at:order.sla_due_at??null,
    lines,items,expected_lines_summary,tasks_summary,tasks,business_report_state:progress.business_report_state,report_version:progress.published_version??null,scope_payment:progress.scope_payment,manual_quote:manual??null,manual_quote_renewable:manualQuoteRenewable,
    parcel_registration_due:progress.parcel_registration_due,unregistered_waybills:progress.unregistered_waybills,
    parcels,cases,shipments,quotes,consents};
}
