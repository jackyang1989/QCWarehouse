import { z } from "zod";
import type { DB } from "../db";
import { guard, type Actor } from "./common";
import { resolveScopedWarehouses } from "./label-templates";
import { computeEffectiveStaffPermissions } from "./rbac-admin";

// Alias p is a billing_payment_intents row. This exact same predicate protects
// both the ordinary case picker and its server-side write. A shared payment is
// one intent: the generic refund allocator cannot exclude a protected portion.
// A ticket label or customer id alone must never hide an unrelated payment.
export const cancelledPickupPaymentSql = `EXISTS (
  SELECT FROM billing_payment_allocations ca
  JOIN receivable_obligations co ON co.id=ca.obligation_id AND co.org_id=ca.org_id
  JOIN outbound_pick_pack_jobs cj ON cj.dispatch_batch_id=co.dispatch_batch_id AND cj.org_id=ca.org_id
  JOIN audit_events ce ON ce.action='cancel_remaining_pickup' AND ce.entity_type='outbound_pick_pack_job'
    AND ce.entity_id=cj.id AND ce.actor_type='customer' AND ce.actor_id=cj.created_by
    AND ce.after->>'kind'='pickup_cancellation_review' AND ce.after->>'job_id'=cj.id::text
    AND ce.after->>'batch_id'=cj.dispatch_batch_id::text AND ce.after->>'quote_id'=co.quote_version_id::text
    AND ce.after->'allocations' @> jsonb_build_array(jsonb_build_object(
      'allocation_id',ca.id,'obligation_id',ca.obligation_id,'payment_intent_id',ca.payment_intent_id,
      'statement_id',ca.statement_id,'currency',ca.currency,'allocated_cents',ca.allocated_cents,
      'merchant_instance_id',ca.merchant_instance_id,'legal_entity_id',ca.legal_entity_id))
  WHERE ca.payment_intent_id=p.id AND ca.statement_id=p.statement_id AND ca.org_id=p.org_id
)`;

const paymentProof = z.object({
  allocation_id:z.uuid(), obligation_id:z.uuid(), payment_intent_id:z.uuid(), statement_id:z.uuid(),
  allocated_cents:z.number().int().positive(), currency:z.enum(["USD","CNY"]),
  merchant_instance_id:z.uuid(), legal_entity_id:z.uuid(),
});
const pickupProof = z.object({
  kind:z.literal("pickup_cancellation_review"), job_id:z.uuid(), batch_id:z.uuid(), quote_id:z.uuid(),
  reason:z.string().min(1), removed_item_ids:z.array(z.uuid()).min(1), handed_shipment_ids:z.array(z.uuid()),
  allocations:z.array(paymentProof).min(1),
});
type Proof = z.infer<typeof pickupProof>;

type Charge = {
  statement_no:string; payment_intent_id:string; obligation_no:string; purpose:string;
  currency:string; allocated_cents:number; reserved_cents:number; refunded_cents:number;
  shared_payment:boolean; reconciliation_required:boolean;
};

export type PickupReview = { verified:false } | {
  verified:true; job_code:string; reason:string; removed_count:number; handed_count:number;
  handed_shipments:number; recorded_at:Date;
  // Presence is itself permission-dependent. A null ledger is not a zero payment.
  finance?:{charges:Charge[]}|null;
};

function sameIds(a:string[],b:string[]) {
  const expected=new Set(a);
  return a.length===b.length && expected.size===a.length && new Set(b).size===b.length &&
    b.every(id=>expected.has(id));
}

// Reconcile historical releases, not today's custody: a correctly released
// item can subsequently have returned or been sent on a different shipment.
async function custody(db:DB,org:string,proof:Proof) {
  const rows=(await db.query<{
    item_id:string;shipment_id:string|null;verified:boolean;counted_items:number|null;
  }>(`SELECT i.item_id,h.shipment_id,h.counted_items,
    (i.org_id=$2 AND d.created_by=j.created_by AND i.released_at IS NOT NULL AND (
      (h.shipment_id IS NULL AND d.state='cancelled' AND EXISTS (
        SELECT FROM outbound_pick_pack_cartons c WHERE c.job_id=j.id AND c.status='voided'
          AND i.item_id=ANY(c.item_ids)))
      OR (d.state='completed' AND i.released_at=h.handed_at AND h.verified)
    )) AS verified
    FROM dispatch_batch_items i
    JOIN outbound_pick_pack_jobs j ON j.id=$3 AND j.dispatch_batch_id=i.batch_id
    LEFT JOIN disposition_requests d ON d.id=i.disposition_id AND d.item_id=i.item_id AND d.org_id=i.org_id
    LEFT JOIN LATERAL (
      SELECT s.id shipment_id,r.handed_at,r.counted_items,
        r.identity_checked AND r.signature_confirmed AND c.id IS NOT NULL AS verified
      FROM shipment_items si JOIN shipments s ON s.id=si.shipment_id AND s.batch_id=i.batch_id
      LEFT JOIN outbound_pickup_handoffs r ON r.shipment_id=s.id AND r.pass_id=s.pickup_pass_id
      LEFT JOIN outbound_pick_pack_cartons c ON c.id=r.carton_id AND c.job_id=j.id AND i.item_id=ANY(c.item_ids)
      WHERE si.item_id=i.item_id
    ) h ON true
    WHERE i.batch_id=$1`,[proof.batch_id,org,proof.job_id])).rows;
  if (!rows.every(r=>r.verified) || new Set(rows.map(r=>r.item_id)).size!==rows.length) return null;
  const removed=rows.filter(r=>!r.shipment_id).map(r=>r.item_id);
  const shipped=rows.filter(r=>r.shipment_id);
  const cartons=new Map<string,number>();
  for (const {shipment_id:id} of shipped) if (id) cartons.set(id,(cartons.get(id)??0)+1);
  if (!sameIds(proof.removed_item_ids,removed)||!sameIds(proof.handed_shipment_ids,[...cartons.keys()])||
      !shipped.every(r=>r.counted_items===cartons.get(r.shipment_id!))) return null;
  return {removed_count:removed.length,handed_count:shipped.length,handed_shipments:cartons.size};
}

async function ledger(db:DB,org:string,proof:Proof) {
  const charges=(await db.query<Charge>(`
    WITH original AS (
      SELECT * FROM jsonb_to_recordset($1::jsonb) AS record(
        allocation_id uuid,obligation_id uuid,payment_intent_id uuid,statement_id uuid,allocated_cents int,
        currency text,merchant_instance_id uuid,legal_entity_id uuid)
    )
    SELECT s.statement_no,p.id payment_intent_id,o.obligation_no,o.purpose,
      a.currency,a.allocated_cents,r.reserved_cents,r.refunded_cents,
      EXISTS (SELECT FROM billing_payment_allocations other WHERE other.payment_intent_id=p.id
        AND other.id<>a.id) shared_payment,
      (p.reconciliation_reason IS NOT NULL OR s.state='disputed' OR o.state='disputed' OR
        o.refunded_cents<>r.refunded_cents OR r.reserved_cents+r.refunded_cents>a.allocated_cents OR
        EXISTS (SELECT FROM billing_refunds current_refund
          WHERE current_refund.payment_intent_id=p.id AND current_refund.state IN ('requested','approved','succeeded')
            AND (current_refund.org_id<>a.org_id OR current_refund.statement_id<>s.id OR current_refund.currency<>a.currency OR
              current_refund.amount_cents<>COALESCE((SELECT sum(ra.allocated_cents) FROM billing_refund_allocations ra
                WHERE ra.refund_id=current_refund.id AND ra.org_id=a.org_id),0))) OR
        EXISTS (SELECT FROM billing_disputes bd WHERE bd.payment_intent_id=p.id
          AND bd.state NOT IN ('won','warning_closed','resolved_by_staff'))) reconciliation_required
    FROM original ref
    JOIN billing_payment_allocations a ON a.id=ref.allocation_id AND a.org_id=$2
      AND a.payment_intent_id=ref.payment_intent_id AND a.statement_id=ref.statement_id
      AND a.obligation_id=ref.obligation_id AND a.allocated_cents=ref.allocated_cents AND a.currency=ref.currency
      AND a.merchant_instance_id=ref.merchant_instance_id AND a.legal_entity_id=ref.legal_entity_id
    JOIN receivable_obligations o ON o.id=a.obligation_id AND o.org_id=a.org_id
      AND o.dispatch_batch_id=$3 AND o.quote_version_id=$4 AND o.applied_payment_intent_id=a.payment_intent_id
      AND o.amount_cents=a.allocated_cents AND o.paid_cents=a.allocated_cents AND o.currency=a.currency
      AND o.voided_at IS NULL
    JOIN billing_statement_items bi ON bi.statement_id=a.statement_id AND bi.obligation_id=o.id
      AND bi.org_id=o.org_id AND bi.amount_cents=a.allocated_cents
    JOIN billing_payment_intents p ON p.id=a.payment_intent_id AND p.org_id=a.org_id AND p.statement_id=a.statement_id
      AND p.confirmed_by_server AND p.confirmed_at IS NOT NULL AND p.currency=a.currency
      AND p.merchant_instance_id=a.merchant_instance_id AND p.legal_entity_id=a.legal_entity_id
      AND p.state IN ('succeeded','partially_refunded','refunded')
    JOIN billing_statements s ON s.id=a.statement_id AND s.org_id=a.org_id AND s.applied_payment_intent_id=p.id
      AND s.currency=p.currency AND s.total_cents=p.amount_cents AND s.paid_at IS NOT NULL
      AND s.merchant_instance_id=p.merchant_instance_id AND s.legal_entity_id=p.legal_entity_id
      AND s.state IN ('paid','partially_refunded','refunded','disputed')
    CROSS JOIN LATERAL (
      SELECT COALESCE(sum(ra.allocated_cents) FILTER (WHERE br.state IN ('requested','approved')),0)::int reserved_cents,
        COALESCE(sum(ra.allocated_cents) FILTER (WHERE br.state='succeeded'),0)::int refunded_cents
      FROM billing_refund_allocations ra JOIN billing_refunds br ON br.id=ra.refund_id AND br.org_id=ra.org_id
      WHERE ra.org_id=a.org_id AND ra.obligation_id=o.id AND br.payment_intent_id=p.id
        AND br.statement_id=s.id AND br.currency=a.currency
    ) r
    WHERE p.amount_cents=(SELECT sum(t.allocated_cents) FROM billing_payment_allocations t
      WHERE t.payment_intent_id=p.id AND t.org_id=p.org_id AND t.statement_id=s.id AND t.currency=p.currency
        AND t.merchant_instance_id=p.merchant_instance_id AND t.legal_entity_id=p.legal_entity_id)
    ORDER BY s.statement_no,o.obligation_no`,[
      JSON.stringify(proof.allocations),org,proof.batch_id,proof.quote_id,
    ])).rows;
  if (charges.length!==proof.allocations.length) return null;
  return {charges};
}

// null = ordinary case. Missing or inconsistent evidence is deliberately NOT
// null: it can never turn this cancellation into a generic refund request.
export async function pickupFinanceReview(
  db:DB,actor:Actor,ticketId:string,includeFinance=true,
):Promise<PickupReview|null> {
  const records=(await db.query<{
    org_id:string;details:unknown;verified:boolean;job_code:string;warehouse_id:string;
    active_receivable_ids:string[];recorded_at:Date;next_state:string;
  }>(`SELECT k.org_id,k.details,j.job_code,j.warehouse_id,j.active_receivable_ids,
      e.at recorded_at,e.after->>'next_state' next_state,
      (k.category='payment_refund' AND k.order_id IS NULL AND k.org_id=j.org_id AND j.status='cancelled'
       AND (k.warehouse_id IS NULL OR k.warehouse_id=j.warehouse_id)
       AND j.exit_channel IN ('customer_self_pickup','customer_courier_pickup','forwarder_pickup')
       AND e.after->>'job_id'=j.id::text AND e.after->>'batch_id'=b.id::text AND e.after->>'quote_id'=q.id::text
       AND e.after->>'next_state'=b.state AND k.details=(e.after-'refund_ticket_no'-'next_state')
       AND EXISTS (SELECT FROM audit_events price WHERE price.entity_type='outbound_pick_pack_job'
          AND price.entity_id=j.id AND price.actor_type='staff' AND price.actor_id IS NOT NULL
          AND price.action='issue_actual_pack_formal_quote' AND price.after->>'quote_id'=q.id::text
          AND price.after->'receivable_ids'=to_jsonb(j.active_receivable_ids))) verified
    FROM tickets k
    LEFT JOIN audit_events e ON e.entity_type='outbound_pick_pack_job' AND e.action='cancel_remaining_pickup'
      AND e.actor_type='customer' AND e.after->>'refund_ticket_no'=k.public_no
    LEFT JOIN outbound_pick_pack_jobs j ON j.id=e.entity_id AND j.created_by=e.actor_id AND j.org_id=k.org_id
    LEFT JOIN dispatch_batches b ON b.id=j.dispatch_batch_id AND b.org_id=j.org_id
    LEFT JOIN dispatch_quote_versions q ON q.id=j.active_quote_version_id AND q.batch_id=b.id
    WHERE k.id=$1 AND (k.details->>'kind'='pickup_cancellation_review' OR e.id IS NOT NULL)
    LIMIT 2`,[ticketId])).rows;
  if (!records.length) return null;
  const row=records[0]!;
  if (row.warehouse_id) {
    const scope=await resolveScopedWarehouses(db,actor);
    guard(!scope||scope.includes(row.warehouse_id),"NOT_FOUND","Case not found.",404);
  }
  if (records.length!==1||!row.verified) return {verified:false};
  const parsed=pickupProof.safeParse(row.details);
  if (!parsed.success) return {verified:false};
  const proof=parsed.data;
  if (!sameIds(row.active_receivable_ids,proof.allocations.map(a=>a.obligation_id))||
      new Set(proof.allocations.map(a=>a.allocation_id)).size!==proof.allocations.length) return {verified:false};
  const counts=await custody(db,row.org_id,proof);
  if (!counts || (counts.handed_count?"completed":"cancelled")!==row.next_state) return {verified:false};
  const result:PickupReview={verified:true,...counts,reason:proof.reason,job_code:row.job_code,recorded_at:row.recorded_at};
  if (includeFinance && (await computeEffectiveStaffPermissions(db,actor)).permissions.includes("finance.read_receivables")) {
    result.finance=await ledger(db,row.org_id,proof);
  }
  return result;
}
