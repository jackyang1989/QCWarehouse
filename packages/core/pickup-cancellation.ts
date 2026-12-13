import type {DB} from "../db";
import {audit,code,guard,organization,uuid,type Actor} from "./common";
import {itemWarehouseSql} from "./dispatch-availability";
import {currentPickup} from "./pickup-authorization";
import {prepareOutboundStorage,setOutboundStoragePhase} from "./ordinary-storage";

type Job={id:string;dispatch_batch_id:string;active_receivable_ids:string[]};
const review="Verify the original pickup, custody and recorded charges before cancellation.";
const blocked="DISPATCH_PAYMENT_IN_PROGRESS_OR_PAID";

// Called only from amendDispatchBatch after org, job, batch + member locks
// and the exact revision check. Never turn an old carrier quote into a pass.
export async function cancelSettledPickup(db:DB,actor:Actor,job:Job,remove:string[],reason:string) {
  const org=organization(actor),batch=job.dispatch_batch_id;
  const proof=(await db.query<{
    quote_id:string;amount_cents:number;quoted_total:number;legacy:boolean;revision:number;
    zero_cartons:boolean;
  }>(`SELECT q.id quote_id,q.amount_cents,b.revision,
    (quote.after->>'carrier_freight_usd_cents')::int+(quote.after->>'packing_handling_usd_cents')::int quoted_total,
    NOT EXISTS(SELECT FROM outbound_pickup_appointments a WHERE a.job_id=j.id) legacy,
    q.snapshot->>'billing_mode'='authorized_pickup' AND q.snapshot->>'pickup_job_id'=j.id::text
      AND q.snapshot->'carton_handling_cny_cents'='0'::jsonb AND q.snapshot->'packing_material_cny_cents'='0'::jsonb
      AND q.snapshot->'carrier_freight_usd_cents'='0'::jsonb AND NOT EXISTS(
        SELECT FROM outbound_pick_pack_cartons c LEFT JOIN packing_carton_templates t ON t.id=c.carton_template_id
        WHERE c.job_id=j.id AND c.status<>'voided' AND (t.id IS NULL OR c.packing_material_cny_cents<>0
          OR t.handling_sell_cny_cents<>0 OR t.material_sell_cny_cents<>0)) zero_cartons
   FROM outbound_pick_pack_jobs j JOIN dispatch_batches b ON b.id=j.dispatch_batch_id AND b.org_id=j.org_id
   JOIN dispatch_quote_versions q ON q.id=j.active_quote_version_id AND q.batch_id=b.id
   JOIN audit_events created ON created.entity_id=j.id AND created.entity_type='outbound_pick_pack_job'
     AND created.action='create_cross_order_consolidation_plan' AND created.actor_type='customer'
     AND created.actor_id=j.created_by AND created.after->>'batch_id'=b.id::text AND created.after->>'exit_channel'=j.exit_channel
   JOIN audit_events quote ON quote.entity_id=j.id AND quote.entity_type='outbound_pick_pack_job'
     AND quote.action='issue_actual_pack_formal_quote' AND quote.actor_type='staff' AND quote.actor_id IS NOT NULL
     AND quote.after->>'quote_id'=q.id::text AND quote.after->'receivable_ids'=to_jsonb(j.active_receivable_ids)
   JOIN customer_receiving_profiles p ON p.org_id=b.org_id AND p.user_id=j.created_by
   JOIN users u ON u.id=p.user_id AND u.status='active'
   WHERE j.id=$1 AND b.id=$2 AND j.org_id=$3 AND j.created_by=$4 AND j.status='quoted_pending_payment'
     AND j.pre_report_exit_reason IS NULL AND j.prepaid_label_info IS NULL AND j.destination_snapshot=b.destination_snapshot
     AND EXISTS(SELECT FROM audit_events e WHERE e.entity_id=b.id AND e.action='outbound_dispatch_financially_unlocked'
       AND e.after->>'job_id'=j.id::text AND e.after->'obligation_ids' @> to_jsonb(j.active_receivable_ids))
     AND NOT EXISTS(SELECT FROM charge_items c JOIN dispatch_quote_versions v ON v.id=c.dispatch_quote_id
       WHERE v.batch_id=b.id AND (c.applied_payment_id IS NOT NULL OR c.voided_at IS NULL))
     AND NOT EXISTS(SELECT FROM outbound_carton_dispatches d WHERE d.job_id=j.id AND d.dispatch_state<>'booking_cancelled'
       AND NOT EXISTS(SELECT FROM outbound_pickup_handoffs h WHERE h.shipment_id=d.shipment_id AND h.carton_id=d.carton_id
          AND h.pass_id=d.pickup_pass_id AND d.dispatch_state='handed_over'))
     AND NOT EXISTS(SELECT FROM shipments s WHERE s.batch_id=b.id AND NOT EXISTS(
       SELECT FROM outbound_pickup_handoffs h WHERE h.shipment_id=s.id AND h.pass_id=s.pickup_pass_id))`,
   [job.id,batch,org,actor.id])).rows;
  guard(proof.length===1,blocked,review,409);
  const q=proof[0]!;
  if(!q.legacy)guard(await currentPickup(db,job.id),"PICKUP_NOT_READY",review,409);

  const physical=(await db.query<{item_id:string;shipment_id:string|null;verified:boolean}>(`SELECT i.item_id,
    h.shipment_id,(d.created_by=$3::uuid AND d.authorization_snapshot->>'authorized_by'=$3::uuid::text AND
      d.authorization_snapshot->>'exit_channel'=j.exit_channel AND d.destination=j.destination_snapshot AND
      ((i.released_at IS NULL AND h.shipment_id IS NULL AND d.state='requested' AND w.custody_state IN ('received','stored')
        AND ${itemWarehouseSql("sl","p")}=j.warehouse_id)
       OR (h.shipment_id IS NOT NULL AND i.released_at=h.handed_at AND d.state='completed' AND w.custody_state='outbound'
         AND EXISTS (SELECT FROM shipment_items si WHERE si.shipment_id=h.shipment_id AND si.item_id=i.item_id)))) AS verified
    FROM dispatch_batch_items i JOIN outbound_pick_pack_jobs j ON j.dispatch_batch_id=i.batch_id AND j.id=$4
    JOIN disposition_requests d ON d.id=i.disposition_id AND d.org_id=i.org_id AND d.item_id=i.item_id
    JOIN warehouse_items w ON w.id=i.item_id AND w.org_id=i.org_id
    LEFT JOIN packages p ON p.id=w.package_id LEFT JOIN storage_locations sl ON sl.id=w.location_id
    LEFT JOIN outbound_pick_pack_cartons c ON c.job_id=j.id AND c.status='sealed' AND i.item_id=ANY(c.item_ids)
    LEFT JOIN outbound_pickup_handoffs h ON h.carton_id=c.id
    WHERE i.batch_id=$1 AND i.org_id=$2 AND c.id IS NOT NULL ORDER BY i.item_id FOR UPDATE OF w,d`,
    [batch,org,actor.id,job.id])).rows;
  const pending=physical.filter(i=>!i.shipment_id),handed=physical.filter(i=>i.shipment_id);
  const all=(await db.query("SELECT item_id FROM dispatch_batch_items WHERE batch_id=$1",[batch])).rows;
  guard(all.length===physical.length && new Set(physical.map(i=>i.item_id)).size===all.length &&
    physical.every(i=>i.verified) && pending.length===remove.length && pending.every(i=>remove.includes(i.item_id)) &&
    (!q.legacy || !handed.length),"PICKUP_NOT_READY",review,409);

  // Only fully traced original receipts can enter human review. Pending,
  // disputed or partially refunded records stay locked; never edit money.
  const allocations=(await db.query<{obligation_id:string;payment_intent_id:string;allocated_cents:number}>(`
    SELECT a.id AS allocation_id,a.obligation_id,a.payment_intent_id,a.statement_id,
      a.allocated_cents,a.currency,a.merchant_instance_id,a.legal_entity_id
    FROM receivable_obligations o JOIN billing_payment_allocations a ON a.obligation_id=o.id AND a.org_id=o.org_id
      AND a.payment_intent_id=o.applied_payment_intent_id AND a.allocated_cents=o.amount_cents AND a.currency=o.currency
    JOIN billing_payment_intents p ON p.id=a.payment_intent_id AND p.statement_id=a.statement_id AND p.org_id=a.org_id
      AND p.confirmed_by_server AND p.confirmed_at IS NOT NULL AND p.state='succeeded' AND p.reconciliation_reason IS NULL
      AND p.currency=a.currency AND p.merchant_instance_id=a.merchant_instance_id AND p.legal_entity_id=a.legal_entity_id
    JOIN billing_statements s ON s.id=p.statement_id AND s.applied_payment_intent_id=p.id AND s.org_id=p.org_id
      AND s.state='paid' AND s.paid_at IS NOT NULL AND s.total_cents=p.amount_cents
    WHERE o.org_id=$1 AND o.dispatch_batch_id=$2 AND o.quote_version_id=$3 AND o.id=ANY($4::uuid[])
      AND o.state='paid' AND o.voided_at IS NULL AND o.paid_cents=o.amount_cents AND o.refunded_cents=0
      AND NOT EXISTS(SELECT FROM billing_refunds r WHERE r.payment_intent_id=p.id AND r.state NOT IN ('failed','rejected'))
      AND NOT EXISTS(SELECT FROM billing_disputes d WHERE d.payment_intent_id=p.id AND d.state NOT IN ('won','warning_closed','resolved_by_staff'))
    ORDER BY o.id FOR UPDATE OF o`,[org,batch,q.quote_id,job.active_receivable_ids])).rows;
  const total=allocations.reduce((n,a)=>n+a.allocated_cents,0);
  const extras=await db.query(`SELECT 1 FROM receivable_obligations o WHERE o.dispatch_batch_id=$1
      AND (o.voided_at IS NULL OR o.paid_cents>0) AND NOT (o.id=ANY($2::uuid[]))`,[batch,job.active_receivable_ids]);
  guard(!extras.rowCount && allocations.length===job.active_receivable_ids.length && total===q.quoted_total &&
    (total>0 ? (q.legacy || total===q.amount_cents) : (!q.legacy && q.amount_cents===0 && q.zero_cartons)),blocked,review,409);
  const ticket=total>0 ? code("PAY-") : null;
  const details={batch_id:batch,job_id:job.id,quote_id:q.quote_id,legacy:q.legacy,removed_item_ids:remove,
    handed_shipment_ids:[...new Set(handed.map(i=>i.shipment_id))],allocations,reason,kind:"pickup_cancellation_review"};
  if(ticket) {
    await db.query(`INSERT INTO tickets(id,public_no,org_id,category,subject,details)
      VALUES($1,$2,$3,'payment_refund','Reconcile paid pickup cancellation',$4)`,[uuid(),ticket,org,details]);
  }
  const boundary=await prepareOutboundStorage(db,org,batch,remove);
  guard(boundary.itemIds.length===remove.length,"PICKUP_NOT_READY",review,409);
  await setOutboundStoragePhase(db,boundary,"customer",actor.id);
  await db.query(`UPDATE outbound_pick_pack_cartons SET status='voided',updated_at=clock_timestamp()
    WHERE job_id=$1 AND status='sealed' AND item_ids<@$2::uuid[]`,[job.id,remove]);
  await db.query(`UPDATE disposition_requests d SET state='cancelled',revision=revision+1
    FROM dispatch_batch_items i WHERE i.batch_id=$1 AND i.item_id=ANY($2::uuid[]) AND d.id=i.disposition_id`,[batch,remove]);
  await db.query(`UPDATE dispatch_batch_items SET released_at=clock_timestamp() WHERE batch_id=$1 AND item_id=ANY($2::uuid[])`,[batch,remove]);
  // Keep original quote and obligations visible for finance. Terminal job
  // and batch prevent outstanding passes being revealed, reissued or used.
  await db.query(`UPDATE outbound_pick_pack_jobs SET status='cancelled',revision=revision+1,updated_at=clock_timestamp()
    WHERE id=$1`,[job.id]);
  const state=handed.length?"completed":"cancelled";
  await db.query("UPDATE dispatch_batches SET state=$2,revision=revision+1 WHERE id=$1",[batch,state]);
  await audit(db,actor,"cancel_remaining_pickup","outbound_pick_pack_job",job.id,{
    ...details,refund_ticket_no:ticket,next_state:state});
  return {batch_id:batch,state,revision:q.revision+1,refund_ticket_no:ticket,refund_ticket_id:ticket};
}
