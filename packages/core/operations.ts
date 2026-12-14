import { deploymentHealth, recoveryEvidenceSql, recoveryObjective } from "./deployment-health";
import { z } from "zod";
import type { DB } from "../db";
import { requireCustomerActive, requireStaffMfa } from "./auth";
import { syncOrderSlaOnCancel, syncOrderSlaOnHold, syncOrderSlaOnResume } from "./capacity-sla-engine";
import { audit, code, event, guard, hash, isDemo, lock, one, organization, revision, role, uuid, type Actor } from "./common";
import { recordDirectConfigPublishVersion } from "./global-config-inventory";
import { emailSettings, integrationPreflight, stripeSettingsFromDb } from "./integrations";
import { demoTermsVersion, demoWarehouseAddressZh } from "./demo-fixtures";
import { savePhoto } from "./intake";
import { activatePaidOrder, catalog, orderItemReadiness, priceSchema, readyOrder, templateSchema } from "./orders";
import { scopeSupplementState } from "./scope-payment";
import { assertItemNotFrozen, assertZonePurpose, requestedReferenceDisposition, requireSpace } from "./storage";
import { newQuoteValidity } from "./quote-policy";
import { inspectLocalStorageDisk, resolveValidatedLocalStorageRoot } from "./local-object-storage";
import { getStorageRuntimeSettings } from "./storage-hub";
import { orderAttributedParcelItems } from "./fulfillment-reads";
import { openMismatchSql, receiptDecisionSql } from "./customer-order-actions";
import { invalidatePaymentLinksAndRemindersForStatement } from "./unified-receivables";
import { buildCustomerPrivacyExport, createPrivacyRequestRecord } from "./privacy-closure";

// The samples view joins the current, non-detached order links to physical stock.
// As in report corrections, only received/stored samples can be inspected again.
// Missing links are not evidence that a shipment took place.
async function orderReinspectionScope(db:DB,orderId:string,orgId:string,lockSamples:boolean) {
  const {rows}=await db.query<{id:string;custody_state:string}>(
    `select s.id,s.custody_state from samples s
       join order_lines l on l.id=s.order_line_id and l.org_id=s.org_id
       where l.order_id=$1 and s.org_id=$2 order by s.id${lockSamples?" for share of s,l":""}`,
    [orderId,orgId],
  );
  const itemIds=rows.filter(r=>r.custody_state==="received"||r.custody_state==="stored").map(r=>r.id);
  const available=itemIds.length;
  const state=!rows.length?"unknown":available===rows.length?"in_warehouse":available?"partial":
    rows.every(r=>r.custody_state==="outbound")?"fully_outbound":
    rows.every(r=>r.custody_state==="disposed"||r.custody_state==="outbound")?"unavailable":"unknown";
  return {scope:{state,available,total:rows.length},itemIds};
}

export function canRequestOrderReinspection(state:string) {
  return state==="report_ready"||state==="action_pending";
}

type RefundReviewOptions={platform_fault?:boolean;restricted_item?:boolean};

export async function computeOrderRefundStage(db:DB,orderId:string,opts?:RefundReviewOptions) {
  return (await resolveOrderRefundStage(db,orderId,opts)).preview;
}

async function resolveOrderRefundStage(db:DB,orderId:string,opts?:RefundReviewOptions,lockReinspection=false) {
  const o=await one<{id:string;org_id:string;state:string}>(
    db,
    `select id,org_id,state from orders where id=$1${lockReinspection?" for share":""}`,
    [orderId]
  );
  const {assigned_count,received_pkg_count,started_task_count}=await one<{assigned_count:number;received_pkg_count:number;started_task_count:number}>(
    db,
    `select
       (select count(*)::int from order_lines l join order_line_item_links a on a.order_line_id=l.id and a.unlinked_at is null where l.order_id=$1) assigned_count,
       (select count(*)::int from advice_orders ao join tracking_records tr on tr.advice_id=ao.advice_id where ao.order_id=$1 and tr.package_id is not null) received_pkg_count,
       (select count(*)::int from order_lines l join inspection_tasks t on t.order_line_id=l.id where l.order_id=$1 and t.state in ('IN_PROGRESS','SUBMITTED','QA_APPROVED')) started_task_count`,
    [orderId]
  );
  const {paid_cents,refundable_cents}=await one<{paid_cents:number;refundable_cents:number}>(
    db,
    `select
       coalesce(sum(p.amount_cents),0)::int paid_cents,
       coalesce(sum(p.amount_cents - coalesce((select sum(r.amount_cents) from refunds r where r.payment_id=p.id and r.state in ('approved','succeeded')),0)),0)::int refundable_cents
     from inspection_quotes q
     join charge_items c on c.inspection_quote_id=q.id
     join payments p on p.charge_item_id=c.id
     where q.order_id=$1 and p.state in ('succeeded','partially_refunded')`,
    [orderId]
  );
  const reviewable=canRequestOrderReinspection(o.state);
  const reinspection=!opts?.restricted_item&&(reviewable||o.state==="closed")
    ?await orderReinspectionScope(db,orderId,o.org_id,lockReinspection):null;
  let stage:"before_receipt"|"received_before_inspection"|"inspecting"|"report_published"|"restricted_item";
  let refundableRatio:number;
  let policySummary:string;
  if(opts?.restricted_item) {
    stage="restricted_item";
    refundableRatio=1;
    policySummary="Restricted item unable to inspect: 100% service fee refund";
  } else if(["report_ready","action_pending","closed"].includes(o.state)) {
    stage="report_published";
    refundableRatio=opts?.platform_fault?1:0;
    policySummary=opts?.platform_fault
      ?"Report published with verified platform error: 100% service fee refund"
      :"Report published: 0% standard refund; you can request a review of possible platform errors";
  } else if(["inspecting","qa_review"].includes(o.state) || started_task_count>0) {
    stage="inspecting";
    refundableRatio=opts?.platform_fault?1:0.5;
    policySummary=opts?.platform_fault
      ?"Inspection in progress with platform fault: 100% service fee refund"
      :"Inspection in progress (before report publication): 50% service fee refund";
  } else if(assigned_count>0 || received_pkg_count>0) {
    stage="received_before_inspection";
    refundableRatio=1;
    policySummary="Received at warehouse before inspection starts: 100% service fee refund (outbound shipping billed separately)";
  } else {
    stage="before_receipt";
    refundableRatio=1;
    policySummary="Before warehouse receipt: 100% service fee refund";
  }
  const recommendedRefundCents=Math.min(refundable_cents,Math.round(paid_cents*refundableRatio));
  const preview={
    order_id:o.id,
    state:o.state,
    can_request_reinspection:reviewable&&(reinspection?.itemIds.length??0)>0,
    reinspection_scope:reinspection?.scope??null,
    stage,
    refundable_ratio:refundableRatio,
    refund_rate_pct:Math.round(refundableRatio*100),
    paid_cents,
    already_refunded_cents:Math.max(0,paid_cents-refundable_cents),
    refundable_cents,
    recommended_refund_cents:recommendedRefundCents,
    policy_summary:policySummary,
    assigned_count,
    started_task_count,
  };
  return {preview,eligibleItemIds:reinspection?.itemIds??[]};
}

export async function cancelOrder(
  db:DB,
  actor:Actor,
  id:string,
  rev:number,
  opts?:{allowStaffOrgId?:string}
) {
  let org:string;
  if(opts?.allowStaffOrgId) {
    role(actor,"support","super_admin");
    org=opts.allowStaffOrgId;
  } else {
    org=organization(actor);
  }
  await lock(db,"org:"+org);
  const o=await one(db,"select * from orders where id=$1 and org_id=$2 for update",[id,org]);
  revision(o.revision,rev);
  guard(["draft","awaiting_payment","awaiting_samples","queued","inspecting","qa_review","on_hold"].includes(o.state),
    "CANCELLATION_UNAVAILABLE","Contact support about an already completed order.");
  const preview=o.paid_at?await computeOrderRefundStage(db,id):null;
  await db.query(`update charge_items c set voided_at=now() from inspection_quotes q where q.id=c.inspection_quote_id
    and q.order_id=$1 and c.applied_payment_id is null and c.voided_at is null`,[id]);
  await db.query(`update inspection_tasks t set state='VOID',revision=t.revision+1 from order_lines l
    where l.id=t.order_line_id and l.order_id=$1 and t.state<>'QA_APPROVED'`,[id]);
  await db.query(`update reference_reservations r set released_at=now() from inspection_groups g,order_lines l
    where r.group_id=g.id and g.order_line_id=l.id and l.order_id=$1 and r.released_at is null`,[id]);
  await db.query("update order_blocks set resolved_at=now() where order_id=$1 and resolved_at is null",[id]);
  await db.query(
    `update scope_revisions
     set declined_at=now(), declined_by=$2, decline_reason='order_cancelled'
     where order_id=$1 and accepted_at is null and declined_at is null`,
    [id, actor.id],
  );
  const cancelledObs=(await db.query<{id:string}>(
    `update receivable_obligations
     set state='cancelled',
         voided_at=coalesce(voided_at,now()),
         void_reason='order_cancelled',
         updated_at=now()
     where order_id=$1
       and voided_at is null
       and state in ('estimated','pending_confirmation','open','failed','expired')
     returning id`,
    [id],
  )).rows.map(r=>r.id);
  if(cancelledObs.length>0) {
    const openStmtIds=(await db.query<{id:string}>(
      `select bs.id
       from billing_statements bs
       where bs.state='open'
         and exists (
           select 1 from billing_statement_items bsi
           where bsi.statement_id=bs.id and bsi.obligation_id=any($1::uuid[])
         )
       for update`,
      [cancelledObs],
    )).rows.map(r=>r.id);
    if(openStmtIds.length>0) {
      await db.query(`update billing_statements set state='superseded',updated_at=now() where id=any($1::uuid[])`,[openStmtIds]);
      await db.query(`update billing_statement_items set is_active=false where statement_id=any($1::uuid[]) and is_active=true`,[openStmtIds]);
      for(const stmtId of openStmtIds) {
        await invalidatePaymentLinksAndRemindersForStatement(db, stmtId, "canceled", {
          actorId: actor.id,
          reason: `order_cancelled:${id}`,
        });
      }
    }
  }
  await db.query(
    `update location_reservations
     set status='released', released_at=coalesce(released_at,now())
     where status='active'
       and (
         reference_id=$1::uuid::text
         or (reference_type='inbound_advice' and reference_id in (select advice_id::text from advice_orders where order_id=$1::uuid))
         or (reference_type='qc_task' and reference_id in (
           select it.id::text from inspection_tasks it join order_lines ol on ol.id=it.order_line_id where ol.order_id=$1::uuid
         ))
       )`,
    [id],
  );
  const cancelledInstrs=(await db.query<{id:string;ticket_id:string|null}>(
    `update order_inspection_instructions
     set status='cancelled',decline_exit_action='withdraw_request',declined_at=coalesce(declined_at,now()),revision=revision+1,updated_at=now()
     where order_id=$1 and status in ('requested','clarification','assessed','awaiting_acceptance','awaiting_payment')
     returning id,ticket_id`,
    [id],
  )).rows;
  for(const ci of cancelledInstrs) {
    const nextVer=(await db.query<{v:number}>(
      `select coalesce(max(version),0)::int+1 as v from order_instruction_versions where instruction_id=$1`,[ci.id],
    )).rows[0]!.v;
    await db.query(
      `insert into order_instruction_versions(instruction_id,org_id,version,event_type,status_snapshot,actor_id,actor_role,snapshot)
       values($1,$2,$3,'cancelled_with_order','cancelled',$4,$5,$6::jsonb)`,
      [ci.id,org,nextVer,actor.id,actor.kind==="customer"?"customer":actor.roles.join(","),JSON.stringify({order_id:id,reason:"Customer cancelled order"})],
    );
    if(ci.ticket_id) {
      await db.query(
        `update tickets set state='closed',resolved_at=coalesce(resolved_at,now()),next_action_at=null,revision=revision+1
         where id=$1 and state<>'closed'`,
        [ci.ticket_id],
      );
    }
  }
  await db.query("update orders set state='cancelled',held_at=null,held_from_state=null,hold_reason=null,revision=revision+1 where id=$1",[id]);
  if(!o.paid_at && o.structured_manual_quote_id) {
    await db.query(
      `update structured_manual_quote_claims set payment_status='cancelled',updated_at=now()
       where converted_order_id=$1 and org_id=$2 and payment_status='awaiting_payment'`,
      [id, org],
    );
    await db.query(
      `update inquiry_requests ir set status='assigned',revision=ir.revision+1,updated_at=now()
       from structured_manual_quotes q
       where q.id=$1 and ir.id=q.inquiry_id and ir.status='accepted'`,
      [o.structured_manual_quote_id],
    );
    if(o.commerce_cart_id) {
      await db.query(
        `update commerce_carts set status='abandoned',revision=revision+1,updated_at=now()
         where id=$1 and org_id=$2 and status in ('draft','quoted')`,
        [o.commerce_cart_id, org],
      );
    }
  }
  await syncOrderSlaOnCancel(db,actor,id,"Customer cancelled order");
  if(o.paid_at && preview) {
    await db.query(
      `insert into tickets(id,public_no,org_id,order_id,category,subject,details)
       values($1,$2,$3,$4,'payment_refund','Review cancellation and refundable amount',$5)`,
      [
        uuid(),
        code("C-"),
        org,
        id,
        {
          stage:preview.stage,
          refundable_ratio:preview.refundable_ratio,
          recommended_refund_cents:preview.recommended_refund_cents,
          paid_cents:preview.paid_cents,
        },
      ]
    );
  }
  await audit(db,actor,"cancel_order","orders",id,preview?{stage:preview.stage,recommended_refund_cents:preview.recommended_refund_cents}:undefined);
  await event(db,"order.cancelled",{order_id:id});
  return {
    state:"cancelled",
    ...(preview?{
      refund_stage:preview.stage,
      refundable_ratio:preview.refundable_ratio,
      recommended_refund_cents:preview.recommended_refund_cents,
    }:{}),
  };
}

export async function requestOrderAfterSales(
  db:DB,
  actor:Actor,
  orderId:string,
  input:{
    kind?:"re_inspect"|"service_refund";
    resolution_type?:"re_inspect"|"service_refund";
    reason:string;
    platform_fault?:boolean;
    restricted_item?:boolean;
  }
) {
  const kind=input.kind??input.resolution_type??"service_refund";
  const org=actor.kind==="customer"?organization(actor):null;
  if(org===null) role(actor,"support","super_admin");
  const o=await one<{id:string;org_id:string;state:string}>(
    db,
    "select id,org_id,state from orders where id=$1 and ($2::uuid is null or org_id=$2)",
    [orderId,org]
  );
  await lock(db,"org:"+o.org_id);
  // Recheck and hold the order, active links and original stock through ticket creation.
  const {preview,eligibleItemIds}=await resolveOrderRefundStage(db,orderId,{
    platform_fault:input.platform_fault,
    restricted_item:input.restricted_item,
  },kind==="re_inspect");
  if(kind==="re_inspect") {
    guard(preview.can_request_reinspection,"REINSPECT_UNAVAILABLE",
      "Re-inspection requires an eligible published order and original samples still in warehouse custody.");
  }
  const ticketId=uuid(),publicNo=code("TKT-");
  const category=kind==="re_inspect"?"measurement_dispute":"payment_refund";
  const subject=kind==="re_inspect"?"After-sales re-inspection request":"Stage-based service refund request";
  await db.query(
    `insert into tickets(id,public_no,org_id,order_id,category,state,subject,details,next_action_at)
     values($1,$2,$3,$4,$5,'open',$6,$7,now()+interval '24 hours')`,
    [
      ticketId,
      publicNo,
      o.org_id,
      orderId,
      category,
      subject,
      {
        after_sales_kind:kind,
        // Staff review snapshot, not authority to run a retest. Corrections recheck live custody.
        ...(kind==="re_inspect"?{reinspection_scope:preview.reinspection_scope,reinspection_item_ids:eligibleItemIds}:{}),
        reason:input.reason.trim(),
        platform_fault:Boolean(input.platform_fault),
        restricted_item:Boolean(input.restricted_item),
        stage:preview.stage,
        refundable_ratio:preview.refundable_ratio,
        recommended_refund_cents:preview.recommended_refund_cents,
      },
    ]
  );
  await db.query(
    `insert into ticket_events(id,ticket_id,actor_type,actor_id,kind,body)
     values($1,$2,$3,$4,'message',$5)`,
    [uuid(),ticketId,actor.kind==="staff"?"staff":"customer",actor.id,input.reason.trim()]
  );
  await audit(db,actor,"request_order_after_sales","orders",orderId,{
    ticket_id:ticketId,
    kind,
    stage:preview.stage,
    recommended_refund_cents:preview.recommended_refund_cents,
  });
  return {
    ticket_id:ticketId,
    public_no:publicNo,
    ticket_no:publicNo,
    kind,
    resolution_type:kind,
    ...preview,
  };
}
export async function holdOrder(db:DB,actor:Actor,id:string,reason:string) {
  role(actor,"receiver","warehouse_admin","inspector","reviewer","support","finance","template_admin","super_admin");
  const initial=await one(db,"select org_id from orders where id=$1",[id]);
  await lock(db,"org:"+initial.org_id);
  const o=await one(db,"select * from orders where id=$1 for update",[id]);
  if(o.state==="on_hold") return {id:o.id,state:"on_hold",revision:o.revision,held_from_state:o.held_from_state};
  guard(["draft","awaiting_payment","awaiting_samples","queued","inspecting","qa_review"].includes(o.state),
    "ORDER_HOLD_UNAVAILABLE","This order cannot be placed on hold.");
  const updated=await one(db,`update orders set state='on_hold',held_at=now(),held_from_state=state,hold_reason=$2,revision=revision+1
    where id=$1 returning id,state,revision,held_from_state`,[id,reason.trim()]);
  await db.query(`insert into order_blocks(id,order_id,reason,object_key,opened_at)
    values($1,$2,'staff_hold','order',now())
    on conflict(order_id,reason,object_key) where resolved_at is null do nothing`,[uuid(),id]);
  await syncOrderSlaOnHold(db,actor,id,reason.trim());
  await audit(db,actor,"hold_order","orders",id,{reason:reason.trim(),from_state:o.state});
  await event(db,"order.held",{order_id:id});
  return updated;
}
export async function resumeOrder(db:DB,actor:Actor,id:string,reason:string) {
  role(actor,"receiver","warehouse_admin","inspector","reviewer","support","finance","template_admin","super_admin");
  const initial=await one(db,"select org_id from orders where id=$1",[id]);
  await lock(db,"org:"+initial.org_id);
  const o=await one(db,"select * from orders where id=$1 for update",[id]);
  guard(o.state==="on_hold" && o.held_from_state,"ORDER_NOT_ON_HOLD","This order is not currently on hold.");
  await db.query("update order_blocks set resolved_at=now() where order_id=$1 and reason='staff_hold' and resolved_at is null",[id]);
  if(o.held_from_state==="awaiting_samples") {
    const counts=await orderItemReadiness(db,id);
    if(counts.total>0&&counts.ready===counts.total) {
      const {rows}=await db.query<{id:string}>(`update order_blocks b set resolved_at=now()
        where b.order_id=$1 and b.reason='quantity_discrepancy' and b.resolved_at is null
        and exists(select 1 from tickets k where k.order_id=b.order_id and k.org_id=$2
          and k.public_no like 'QTY-%' and k.details->>'package_id'=b.object_key
          and k.details->>'discrepancy_type'='shortage' and k.state in ('resolved','closed'))
        and not exists(select 1 from tickets k where k.order_id=b.order_id and k.org_id=$2
          and k.public_no like 'QTY-%' and k.details->>'package_id'=b.object_key
          and (k.details->>'discrepancy_type' is distinct from 'shortage' or k.state not in ('resolved','closed')))
        returning b.id`,[id,o.org_id]);
      for(const block of rows) await audit(db,actor,"reconcile_quantity_shortage","order_blocks",block.id,{order_id:id});
    }
  }
  const openBlocks=(await db.query("select reason from order_blocks where order_id=$1 and resolved_at is null",[id])).rowCount;
  guard(!openBlocks,"ORDER_BLOCKED","Resolve all active order blocks before resuming.");
  const fromState=o.held_from_state as string;
  const paidWhileHeld=fromState==="awaiting_payment" && o.submission_snapshot?.quote_id &&
    (await db.query(`select 1 from charge_items where inspection_quote_id=$1 and voided_at is null
      and (applied_payment_id is not null or free_authorization is not null)`,[o.submission_snapshot.quote_id])).rowCount;
  await db.query(`update orders set state=$2,
    sla_due_at=case when sla_due_at is not null and held_at is not null then sla_due_at+greatest(now()-held_at,interval '0 seconds') else sla_due_at end,
    held_at=null,held_from_state=null,hold_reason=null,revision=revision+1 where id=$1`,[id,fromState]);
  await syncOrderSlaOnResume(db,actor,id,reason.trim());
  if(paidWhileHeld) {
    await activatePaidOrder(db,id);
  } else if(["awaiting_samples","queued","inspecting","qa_review"].includes(fromState)) {
    await readyOrder(db,id);
  }
  const updated=await one(db,"select id,state,revision,sla_due_at from orders where id=$1",[id]);
  await audit(db,actor,"resume_order","orders",id,{reason:reason.trim(),resumed_state:updated.state});
  await event(db,"order.resumed",{order_id:id});
  return updated;
}
export async function setAddress(
  db:DB,
  actor:Actor,
  data:{address_zh:string;address_en:string;contact_name:string;contact_phone:string;is_default?:boolean;region_id?:string;warehouse_id?:string}
) {
  role(actor,"super_admin");
  await lock(db,"warehouse_default_address");
  if(data.region_id) {
    const activeDataset=(await db.query<{id:string}>("select id from region_dataset_versions where status='active' limit 1")).rows[0];
    const reg=activeDataset
      ? (await db.query<{id:string}>("select id from regions where id=$1 and version_id=$2 and status='active' limit 1",[data.region_id,activeDataset.id])).rows[0]
      : (await db.query<{id:string}>("select id from regions where id=$1 and status='active' limit 1",[data.region_id])).rows[0];
    guard(reg,"INVALID_REGION_REFERENCE","region_id must reference an active region in the current active region dataset.",422);
  }
  if(data.warehouse_id) {
    const wh=(await db.query<{id:string}>("select id from warehouses where id=$1 and status='active' limit 1",[data.warehouse_id])).rows[0];
    guard(wh,"INVALID_REGION_REFERENCE","warehouse_id must reference an active warehouse.",422);
  }
  const isDefault=data.is_default!==false;
  let previousDefault:string|undefined;
  if(isDefault) {
    previousDefault=(await db.query<{id:string}>("update warehouse_addresses set is_default=false where is_default returning id")).rows[0]?.id;
  }
  const a=await one<{id:string;is_default:boolean;active:boolean;region_id:string|null;warehouse_id:string|null}>(
    db,
    `insert into warehouse_addresses(id,address_zh,address_en,contact_name,contact_phone,active,is_default,region_id,warehouse_id)
     values($1,$2,$3,$4,$5,true,$6,$7,$8)
     returning id,is_default,active,region_id,warehouse_id`,
    [uuid(),data.address_zh,data.address_en,data.contact_name,data.contact_phone,isDefault,data.region_id??null,data.warehouse_id??null]
  );
  await audit(db,actor,isDefault?"set_default_address":"create_warehouse_address","warehouse_addresses",a.id,
    {is_default:a.is_default,active:a.active,region_id:a.region_id,warehouse_id:a.warehouse_id,previous_default_address_id:previousDefault});
  return a;
}

export async function updateWarehouseAddress(
  db:DB,
  actor:Actor,
  id:string,
  input:{is_default?:boolean;active?:boolean}
) {
  role(actor,"super_admin");
  await lock(db,"warehouse_default_address");
  const addr=await one<{id:string;is_default:boolean;active:boolean}>(
    db,
    "select id,is_default,active from warehouse_addresses where id=$1 for update",
    [id]
  );
  if(input.is_default===true) {
    const previousDefault=(await db.query<{id:string}>("update warehouse_addresses set is_default=false where is_default and id<>$1 returning id",[id])).rows[0]?.id;
    const updated=await one<{id:string;is_default:boolean;active:boolean}>(
      db,
      "update warehouse_addresses set active=true,is_default=true where id=$1 returning id,is_default,active",
      [id]
    );
    await audit(db,actor,"set_default_address","warehouse_addresses",id,{is_default:true,active:true,previous_default_address_id:previousDefault});
    return updated;
  }
  if(input.active===false) {
    guard(!addr.is_default,"DEFAULT_ADDRESS_REQUIRED","Promote another warehouse address to default before deactivating the current default address.",409);
    const updated=await one<{id:string;is_default:boolean;active:boolean}>(
      db,
      "update warehouse_addresses set active=false where id=$1 returning id,is_default,active",
      [id]
    );
    await audit(db,actor,"deactivate_warehouse_address","warehouse_addresses",id,{is_default:false,active:false});
    return updated;
  }
  if(input.active===true && !addr.active) {
    const updated=await one<{id:string;is_default:boolean;active:boolean}>(
      db,
      "update warehouse_addresses set active=true where id=$1 returning id,is_default,active",
      [id]
    );
    await audit(db,actor,"activate_warehouse_address","warehouse_addresses",id,{is_default:updated.is_default,active:true});
    return updated;
  }
  return addr;
}

export async function updateBusinessCalendar(
  db:DB,
  actor:Actor,
  input:{holidays:string[];extra_workdays?:string[]}
) {
  role(actor,"super_admin");
  const holidays=[...new Set(input.holidays.map(d=>d.trim()).filter(Boolean))].sort();
  const extraWorkdays=[...new Set((input.extra_workdays??[]).map(d=>d.trim()).filter(Boolean))].sort();
  const prevHolRow=(await db.query<{value:unknown}>("select value from app_config where key='calendar.holidays'")).rows[0];
  const prevWorkRow=(await db.query<{value:unknown}>("select value from app_config where key='calendar.extra_workdays'")).rows[0];
  await db.query(
    `insert into app_config(key,value,updated_by,updated_at)
     values('calendar.holidays',$1::jsonb,$2,now())
     on conflict(key) do update set value=excluded.value,updated_by=excluded.updated_by,updated_at=now()`,
    [JSON.stringify(holidays),actor.id]
  );
  await db.query(
    `insert into app_config(key,value,updated_by,updated_at)
     values('calendar.extra_workdays',$1::jsonb,$2,now())
     on conflict(key) do update set value=excluded.value,updated_by=excluded.updated_by,updated_at=now()`,
    [JSON.stringify(extraWorkdays),actor.id]
  );
  await recordDirectConfigPublishVersion(db,actor,{
    key:"calendar.holidays",
    domain_id:"warehouse_calendar",
    value:holidays,
    previous_value:prevHolRow?prevHolRow.value:[],
    reason:"Updated business calendar holidays",
  });
  await recordDirectConfigPublishVersion(db,actor,{
    key:"calendar.extra_workdays",
    domain_id:"warehouse_calendar",
    value:extraWorkdays,
    previous_value:prevWorkRow?prevWorkRow.value:[],
    reason:"Updated business calendar extra workdays",
  });
  await audit(db,actor,"update_business_calendar","app_config",null,{
    count:holidays.length,
    days:extraWorkdays.length,
  });
  return {holidays,extra_workdays:extraWorkdays};
}

export async function createTermsVersion(
  db:DB,
  actor:Actor,
  input:{
    kind:"terms"|"privacy"|"restricted_items"|"report_notice";
    version:string;
    content_md:string;
    publish_now?:boolean;
  }
) {
  role(actor,"super_admin");
  await lock(db,"terms:"+input.kind);
  const contentMd=input.content_md.trim();
  const contentHash=hash(contentMd);
  const publishNow=Boolean(input.publish_now);
  const row=await one<{
    id:string;
    kind:string;
    version:string;
    effective_at:Date|null;
    content_hash:string;
  }>(
    db,
    `insert into terms_versions(id,kind,version,effective_at,content_md,content_hash)
     values($1,$2,$3,case when $4 then now() else null end,$5,$6)
     returning id,kind,version,effective_at,content_hash`,
    [uuid(),input.kind,input.version.trim(),publishNow,contentMd,contentHash]
  );
  await audit(db,actor,publishNow?"publish_terms_version":"create_terms_version","terms_versions",row.id,{
    kind:row.kind,
    version:row.version,
    active:publishNow,
  });
  return {
    ...row,
    state:row.effective_at?"published":"draft",
  };
}

export async function publishTermsVersion(db:DB,actor:Actor,id:string) {
  role(actor,"super_admin");
  const existing=await one<{id:string;kind:string;version:string;effective_at:Date|null}>(
    db,
    "select id,kind,version,effective_at from terms_versions where id=$1 for update",
    [id]
  );
  await lock(db,"terms:"+existing.kind);
  const updated=await one<{id:string;kind:string;version:string;effective_at:Date;content_hash:string}>(
    db,
    "update terms_versions set effective_at=coalesce(effective_at,now()) where id=$1 returning id,kind,version,effective_at,content_hash",
    [id]
  );
  await audit(db,actor,"publish_terms_version","terms_versions",id,{
    kind:updated.kind,
    version:updated.version,
    active:true,
  });
  return {
    ...updated,
    state:"published",
  };
}
export async function newTemplate(db:DB,actor:Actor,input:{template_key:string;category_id:string;service_type_id:string;content:unknown;capability_ids:string[]}) {
  role(actor,"template_admin","super_admin");
  const content=templateSchema.parse(input.content);
  await lock(db,"template:"+input.template_key);
  const v=await one<{n:number}>(db,"select coalesce(max(version),0)::int+1 n from template_versions where template_key=$1",[input.template_key]);
  const t=await one(db,`insert into template_versions(template_key,category_id,service_type_id,version,content,content_hash,state,author_id)
    values($1,$2,$3,$4,$5,$6,'IN_REVIEW',$7) returning id,version,state`,[input.template_key,input.category_id,input.service_type_id,v.n,content,hash(JSON.stringify(content)),actor.id]);
  for(const id of input.capability_ids) {
    await one(db,"select id from capabilities where id=$1 and approved_by is not null and revoked_at is null",[id]);
    await db.query("insert into template_capabilities values($1,$2)",[t.id,id]);
  }
  await audit(db,actor,"submit_template","template_versions",t.id);
  return t;
}
export async function publishTemplate(db:DB,actor:Actor,id:string) {
  role(actor,"reviewer","super_admin");
  const t=await one(db,"select * from template_versions where id=$1 for update",[id]);
  guard(t.state==="IN_REVIEW" && t.author_id!==actor.id,"SELF_REVIEW_FORBIDDEN","Independent template review is required.");
  const caps=(await db.query(`select c.approved_by,c.revoked_at from template_capabilities t join capabilities c on c.id=t.capability_id where t.template_version_id=$1`,[id])).rows;
  guard(caps.length && caps.every(c=>c.approved_by&&!c.revoked_at),"CAPABILITY_UNAVAILABLE","Approve the required capabilities first.");
  await db.query("update template_versions set reviewer_id=$2,state='PUBLISHED',published_at=now() where id=$1",[id,actor.id]);
  await audit(db,actor,"publish_template","template_versions",id);
  return {id,state:"PUBLISHED"};
}
export async function createCapability(db:DB,actor:Actor,input:{code:string;method:string;approval?:Record<string,unknown>}) {
  role(actor,"template_admin","super_admin");
  await lock(db,"capability:"+input.code);
  const cap=await one<{id:string;code:string;method:string}>(db,`insert into capabilities(id,code,method,approval,approved_by)
    values($1,$2,$3,$4,null) returning id,code,method`,
    [uuid(),input.code,input.method,{...(input.approval??{}),author_id:actor.id,submitted_at:new Date().toISOString()}]);
  await audit(db,actor,"create_capability","capabilities",cap.id,{code:cap.code});
  return {...cap,state:"pending_approval"};
}
export async function approveCapability(db:DB,actor:Actor,id:string) {
  role(actor,"reviewer","super_admin");
  const cap=await one(db,"select * from capabilities where id=$1 for update",[id]);
  guard(!cap.revoked_at,"CAPABILITY_UNAVAILABLE","Revoked capabilities cannot be approved.");
  guard(cap.approval?.author_id!==actor.id,"SELF_REVIEW_FORBIDDEN","Independent capability approval is required.");
  await db.query("update capabilities set approved_by=$2 where id=$1",[id,actor.id]);
  await audit(db,actor,"approve_capability","capabilities",id,{code:cap.code});
  return {id,code:cap.code,state:"approved"};
}
export async function revokeCapability(db:DB,actor:Actor,id:string,reason:string) {
  role(actor,"super_admin");
  const cap=await one(db,"select * from capabilities where id=$1 for update",[id]);
  await db.query(`update capabilities set revoked_at=now(),
    approval=approval||jsonb_build_object('revoked_by',$2::uuid,'revoked_reason',$3::text) where id=$1`,[id,actor.id,reason.trim()]);
  await audit(db,actor,"revoke_capability","capabilities",id,{code:cap.code,reason:reason.trim()});
  return {id,code:cap.code,state:"revoked"};
}
export async function createCategory(db:DB,actor:Actor,input:{slug:string;labels:{en:string;"zh-CN":string};parent_id?:string}) {
  role(actor,"template_admin","super_admin");
  await lock(db,"category:"+input.slug);
  guard(!(await db.query("select 1 from category_label_drafts where slug=$1 and state='draft'",[input.slug])).rowCount,
    "RECORD_CONFLICT","This category name is awaiting catalog review.",409);
  const cat=await one(db,`insert into categories(id,slug,parent_id,labels,status,admission_snapshot)
    values($1,$2,$3,$4,'PLANNED',null) returning id,slug,labels,status,revision`,
    [uuid(),input.slug,input.parent_id??null,input.labels]);
  await audit(db,actor,"create_category","categories",cat.id,{code:cat.slug});
  return cat;
}
export async function updateCategoryStatus(db:DB,actor:Actor,id:string,input:{
  status:"PLANNED"|"ACTIVE"|"PAUSED"|"RESTRICTED"|"RETIRED";
  admission_snapshot?:Record<string,unknown>;
}) {
  role(actor,"super_admin");
  const cat=await one(db,"select * from categories where id=$1 for update",[id]);
  const nextAdmission=input.admission_snapshot?{...(cat.admission_snapshot??{}),...input.admission_snapshot}:cat.admission_snapshot;
  if(input.status==="ACTIVE") {
    const missing:string[]=[];
    if(typeof nextAdmission?.sop_ref!=="string" || !nextAdmission.sop_ref.trim()) missing.push("sop_ref");
    if(nextAdmission?.training_completed!==true) missing.push("training_completed");
    if(nextAdmission?.equipment_verified!==true) missing.push("equipment_verified");
    if(typeof nextAdmission?.pilot_evidence!=="string" || !nextAdmission.pilot_evidence.trim()) missing.push("pilot_evidence");
    guard(missing.length===0,"CATEGORY_ADMISSION_INCOMPLETE",
      `Category admission requires SOP, training, equipment verification, and pilot evidence (missing: ${missing.join(", ")}).`,422);
    const publishedTpl=(await db.query(`
      select t.id from template_versions t where t.category_id=$1 and t.state='PUBLISHED'
        and exists(select 1 from template_capabilities tc where tc.template_version_id=t.id)
        and not exists(select 1 from template_capabilities tc join capabilities cap on cap.id=tc.capability_id
          where tc.template_version_id=t.id and (cap.revoked_at is not null or cap.approved_by is null))
      limit 1`,[id])).rowCount;
    guard(publishedTpl,"CATEGORY_ADMISSION_INCOMPLETE","Category activation requires at least one published template with approved capabilities.",422);
  }
  const updated=await one(db,`update categories set status=$2,admission_snapshot=$3,revision=revision+1
    where id=$1 returning id,slug,labels,status,revision,admission_snapshot`,[id,input.status,nextAdmission]);
  if(updated.slug==="apparel" && input.status==="ACTIVE") {
    await db.query("select ensure_apparel_subcategory_catalog()");
  }
  await audit(db,actor,"update_category_status","categories",id,{code:cat.slug,active:input.status==="ACTIVE"});
  return updated;
}
// Keep the historical URL so an exact, previously successful request can be
// replayed. Do not issue any more prices from the fixed SKU schedule.
export async function retireSkuPriceWrite(_db:DB,actor:Actor):Promise<never> {
  role(actor,"super_admin");
  guard(false,"LEGACY_SKU_PRICING_RETIRED","Manage commercial rates in the versioned pricing book.",410);
}
export async function setOfferEnabled(db:DB,actor:Actor,skuCode:string,input:{enabled:boolean}) {
  role(actor,"super_admin");
  const offer=await one<{id:string;sku_code:string;enabled:boolean}>(
    db,
    "update service_offers set enabled=$2 where sku_code=$1 returning id,sku_code,enabled",
    [skuCode,input.enabled]
  );
  await audit(db,actor,"update_offer_status","service_offers",offer.id,{code:offer.sku_code,enabled:offer.enabled});
  return offer;
}
export async function upsertOffer(db:DB,actor:Actor,input:{
  sku_code:string;category_id:string;service_type_id:string;template_version_id:string;
  title:{en:string;"zh-CN":string};enabled?:boolean;rules?:z.infer<typeof priceSchema>;
}) {
  role(actor,"super_admin");
  const tpl=await one(db,"select * from template_versions where id=$1 and category_id=$2 and service_type_id=$3",
    [input.template_version_id,input.category_id,input.service_type_id]);
  guard(tpl.state==="PUBLISHED","TEMPLATE_NOT_PUBLISHED","Only published templates can be bound to a service.");
  if (input.rules) return retireSkuPriceWrite(db,actor);
  const offer=await one<{id:string;sku_code:string;enabled:boolean}>(db,`
    insert into service_offers(id,sku_code,service_type_id,title,enabled)
    values($1,$2,$3,$4,$5)
    on conflict(sku_code) do update set title=excluded.title,enabled=excluded.enabled
    where service_offers.service_type_id=excluded.service_type_id
    returning id,sku_code,enabled`,[uuid(),input.sku_code,input.service_type_id,input.title,input.enabled??true]);
  await db.query(`insert into offer_templates(offer_id,category_id,service_type_id,template_version_id)
    values($1,$2,$3,$4) on conflict do nothing`,[offer.id,input.category_id,input.service_type_id,input.template_version_id]);
  await audit(db,actor,"publish_offer","service_offers",offer.id,{code:offer.sku_code,template_version_id:tpl.id});
  return {...offer,template_version_id:tpl.id,price_version:null,version:tpl.version};
}
export const orderCaseCategory=z.enum(["receipt_mismatch","measurement_dispute","return_info_incomplete","damage_or_loss","payment_refund"]);
export const discrepancyResolutionKind=z.enum(["proceed_with_received","wait_remaining","replace_or_dispute"]);
export async function reportIssue(
  db:DB,
  actor:Actor,
  subject:string,
  message:string,
  orderId?:string,
  category?:z.infer<typeof orderCaseCategory>,
  parcelId?:string,
  photo?:Buffer|Buffer[],
  discrepancyResolution?:z.infer<typeof discrepancyResolutionKind>,
  discrepancyKind?:"shortage"|"overage"|"damaged_outer"
) {
  const org=organization(actor);
  guard(!discrepancyKind||discrepancyResolution,"SUPPORT_CONTEXT_MISMATCH","Choose a response for this discrepancy.",422);
  guard(!category||orderId,"ORDER_REQUIRED","Select an order for this type of support case.",422);
  if(discrepancyResolution) {
    guard(orderId&&parcelId&&(category==="receipt_mismatch"||category==="damage_or_loss"),
      "SUPPORT_CONTEXT_MISMATCH","Select an affected parcel for this order.",422);
    // Intake/assignment uses this same transaction lock. Re-read after
    // acquiring it so a second decision cannot create a duplicate ticket.
    await lock(db,"org:"+org);
  }
  if(orderId) await one(db,"select id from orders where id=$1 and org_id=$2"+(discrepancyResolution?" for update":""),[orderId,org]);
  if(parcelId) {
    const parcel=await one<{matches_order:boolean}>(db,`select exists(
      select 1 from advice_orders ao where ao.advice_id=a.id and ao.org_id=a.org_id and ao.order_id=$3
    ) matches_order from package_advices a where a.id=$1 and a.org_id=$2`,[parcelId,org,orderId??null]);
    guard(!orderId||parcel.matches_order,"SUPPORT_CONTEXT_MISMATCH","Choose a parcel linked to this order.",409);
  }
  let packageId:string|undefined;
  let pendingKind:string|undefined;
  let quantities:{expected_qty:number;actual_qty:number}|undefined;
  if(discrepancyResolution) {
    const parcel=(await db.query<{package_id:string;needs_response:boolean;pending_kind:string;multiple:boolean;expected_qty:number;actual_qty:number}>(
      `select p.id package_id,receipt.needs_response,receipt.pending_kind,declared.cnt expected_qty,attributed.logged actual_qty,
        (receipt_issue.quantity_issue and receipt_issue.outer_issue) multiple
      from advice_orders ao join orders o on o.id=ao.order_id and o.org_id=ao.org_id
      join tracking_records t on t.advice_id=ao.advice_id and t.org_id=ao.org_id and t.direction='inbound' and t.closed_at is null
      join packages p on p.id=t.package_id and p.org_id=ao.org_id and (p.advice_id is null or p.advice_id=ao.advice_id)
      ${orderAttributedParcelItems}
      ${receiptDecisionSql()}
      where ao.order_id=$1 and ao.org_id=$2 and ao.advice_id=$3 for update of p`,[orderId,org,parcelId])).rows;
    guard(parcel.length===1&&parcel[0].needs_response,"SUPPORT_CONTEXT_MISMATCH",
      "No unanswered discrepancy matches this parcel. Refresh the order to check the current case.",409);
    guard(discrepancyKind?discrepancyKind===parcel[0].pending_kind:!parcel[0].multiple,
      "SUPPORT_CONTEXT_MISMATCH","The discrepancy changed. Refresh the order and review the affected parcel.",409);
    pendingKind=parcel[0].pending_kind;
    if(pendingKind!=="damaged_outer") quantities={expected_qty:parcel[0].expected_qty,actual_qty:parcel[0].actual_qty};
    packageId=parcel[0].package_id;
  }
  const id=uuid();
  const details:Record<string,unknown>={
    ...(parcelId?{parcel_advice_id:parcelId}:{}),
    ...(discrepancyResolution?{package_id:packageId,...quantities,discrepancy_kind:pendingKind,discrepancy_resolution:discrepancyResolution}:{}),
  };
  const ticket=await one(db,`insert into tickets(id,public_no,org_id,order_id,category,subject,next_action_at,details)
    values($1,$2,$3,$4,$5,$6,now()+interval '24 hours',$7) returning id,public_no,state`,
    [id,code("C-"),org,orderId??null,category??"non_standard_quote",subject,details]);
  const photos=Array.isArray(photo)?photo:photo?[photo]:[];
  const mediaIds:string[]=[];
  for(const bytes of photos) mediaIds.push((await savePhoto(db,actor,bytes,"attachment")).id);
  await db.query("insert into ticket_events(id,ticket_id,actor_type,actor_id,kind,body,media_ids) values($1,$2,'customer',$3,'message',$4,$5)",
    [uuid(),id,actor.id,message,mediaIds]);
  await audit(db,actor,"create_ticket","tickets",id,discrepancyResolution?{discrepancy_resolution:discrepancyResolution}:undefined);
  return ticket;
}
export async function moveItem(
  db:DB,
  actor:Actor,
  id:string,
  rev:number,
  location:string,
  options?:{scanned_item_code?:string;scanned_location_code?:string;seal_code?:string}
) {
  role(actor,"receiver","warehouse_admin");
  const initial=await one(db,"select org_id from warehouse_items where id=$1",[id]);
  if(initial.org_id) await lock(db,"org:"+initial.org_id);
  const w=await one(db,"select * from warehouse_items where id=$1 for update",[id]);
  revision(w.revision,rev);
  guard(["stored","received"].includes(w.custody_state),"ITEM_UNAVAILABLE","This item is not in storage.");
  await assertItemNotFrozen(db,[id],"ITEM_UNAVAILABLE");
  const packed=(await db.query("select 1 from shipment_items si join shipments s on s.id=si.shipment_id where si.item_id=$1 and s.state='packed' limit 1",[id])).rowCount;
  guard(!packed,"ITEM_UNAVAILABLE","Items packed in an active outbound shipment cannot be moved to a storage bin.");
  if(options?.scanned_item_code) {
    guard(
      options.scanned_item_code.trim().toUpperCase()===String(w.code).toUpperCase(),
      "SCAN_CONFIRMATION_MISMATCH",
      `Scanned item barcode (${options.scanned_item_code.trim()}) does not match target item ${w.code}.`,
      409
    );
  }
  const refRow=(await db.query<{id:string;state:string;seal_code:string|null;disposition_id:string|null;created_by:string|null}>(
    `select r.id,r.state,r.authorization_snapshot->>'seal_code' seal_code,d.id disposition_id,d.created_by
      from reference_samples r left join disposition_requests d on ${requestedReferenceDisposition}
      where r.item_id=$1 and (r.state='active' or (r.state='pending_safe_storage' and d.id is not null))
      order by r.revision desc limit 1`,
    [id]
  )).rows[0]??null;
  const targetLoc=await assertZonePurpose(db,location,{
    hasOwner:Boolean(w.org_id),
    quarantined:w.identity_state==="quarantined" || w.condition_state==="restricted",
    isReferenceSample:Boolean(refRow),
  });
  if(refRow?.state==="active" && targetLoc.zone!=="reference") {
    guard(false,"ITEM_UNAVAILABLE","Active sealed Golden Samples cannot leave the reference zone until released.",409);
  }
  if(options?.scanned_location_code) {
    guard(
      options.scanned_location_code.trim().toUpperCase()===String(targetLoc.code).toUpperCase(),
      "SCAN_CONFIRMATION_MISMATCH",
      `Scanned destination location barcode (${options.scanned_location_code.trim()}) does not match target location ${targetLoc.code}.`,
      409
    );
  }
  const sealsReference=targetLoc.zone==="reference"&&refRow?.state==="pending_safe_storage";
  const changesLocation=w.location_id!==location;
  guard(changesLocation||sealsReference,"LOCATION_UNCHANGED","Choose a different storage location.");
  const sealCode=sealsReference?options?.seal_code?.trim()||null:null;
  if(sealsReference) {
    guard(options?.scanned_item_code?.trim()&&options.scanned_location_code?.trim(),
      "SCAN_CONFIRMATION_REQUIRED","Scan the item and destination labels before sealing this Golden Sample.",409);
    guard(sealCode,"SEAL_REQUIRED","Enter the applied tamper-evident seal before completing safe storage.",409);
    guard(refRow.seal_code&&sealCode.toUpperCase()===refRow.seal_code.toUpperCase(),
      "SEAL_CODE_MISMATCH","The scanned seal does not match the seal assigned to this Golden Sample.",409);
  }
  if(changesLocation) await requireSpace(db,location,1);
  await db.query("update warehouse_items set location_id=$2,revision=revision+1 where id=$1",[id,location]);
  if(changesLocation) await db.query("insert into storage_events(item_id,from_location_id,to_location_id,action,operator_id) values($1,$2,$3,'move',$4)",[id,w.location_id,location,actor.id]);

  if(sealsReference) {
    const metaPatch=JSON.stringify({
      seal_code:refRow.seal_code,
      sealed_at:new Date().toISOString(),
      sealed_by:actor.id,
      pending_safe_storage:false,
      safe_location_id:targetLoc.id,
      safe_location_code:targetLoc.code,
    });
    await db.query(
        `update reference_samples
         set state='active',
             authorization_snapshot=coalesce(authorization_snapshot,'{}'::jsonb)||$2::jsonb
         where id=$1`,
        [refRow.id,metaPatch]
    );
    await db.query(
        `update disposition_requests
         set state='completed',
             revision=revision+1,
             authorization_snapshot=coalesce(authorization_snapshot,'{}'::jsonb)||$2::jsonb
         where id=$1`,
        [refRow.disposition_id,metaPatch]
    );
    const linkedOrder=(await db.query<{order_id:string}>(
      `select l.order_id from order_line_item_links a join order_lines l on l.id=a.order_line_id
       where a.item_id=$1 and a.unlinked_at is null limit 1`,
      [id]
    )).rows[0]?.order_id??null;
    if(linkedOrder) {
      const open=(await db.query(
        `select 1 from order_lines l join order_line_item_links a on a.order_line_id=l.id and a.unlinked_at is null
         left join disposition_requests d on d.item_id=a.item_id and d.state='completed'
         where l.order_id=$1 and d.id is null`,
        [linkedOrder]
      )).rowCount;
      if(!open) {
        await db.query("update orders set state='closed',revision=revision+1 where id=$1 and state='action_pending'",[linkedOrder]);
      }
    }
    if(refRow.created_by) {
      await db.query(
        `insert into notifications(id,user_id,order_id,template,locale,payload,dedupe_key)
         values($1,$2,$3,'reference.sealed','en',$4::jsonb,$5)
         on conflict(dedupe_key) do nothing`,
        [
          uuid(),
          refRow.created_by,
          linkedOrder??null,
          JSON.stringify({
            item_id:id,
            item_code:w.code,
            seal_code:refRow.seal_code,
            location_code:targetLoc.code,
            reference_id:refRow.id,
          }),
          `reference.sealed:${refRow.id}`,
        ]
      );
    }
    await event(db,"reference.sealed",{item_id:id,item_code:w.code,seal_code:refRow.seal_code,location_code:targetLoc.code});
  }

  await audit(db,actor,changesLocation?"move_item":"seal_reference_sample","warehouse_items",id,{
    from_location_id:w.location_id,
    location_id:location,
    to_location_code:targetLoc.code,
    to_zone:targetLoc.zone,
    ...(options?.scanned_item_code?{scanned_item_code:options.scanned_item_code.trim().toUpperCase()}:{}),
    ...(options?.scanned_location_code?{scanned_location_code:options.scanned_location_code.trim().toUpperCase()}:{}),
    ...(sealsReference?{seal_code:refRow.seal_code,reference_activated:true}:{}),
  });
  return {
    id,
    revision:rev+1,
    to_location_code:targetLoc.code,
    to_zone:targetLoc.zone,
    ...(sealsReference?{reference_activated:true,reference_state:"active",seal_code:refRow.seal_code}:{}),
  };
}
export type ScopeAddition={order_line_id:string;count:number;declared_fields?:Record<string,unknown>[]};
export async function scopeProposal(
  db:DB,
  actor:Actor,
  id:string,
  input:{revision:number;reason:string;positions:string[];additions?:ScopeAddition[]}
) {
  if(actor.kind==="staff") role(actor,"support","super_admin");
  const first=await one(db,"select org_id from orders where id=$1 and ($2::uuid is null or org_id=$2)",[id,actor.org]);
  await lock(db,"org:"+first.org_id);
  const o=await one(db,"select * from orders where id=$1 for update",[id]);
  revision(o.revision,input.revision);
  guard(o.state==="awaiting_samples","SCOPE_UNAVAILABLE","Scope can change before inspection begins.");
  const allPositions=(await db.query<{id:string;order_line_id:string;in_scope:boolean;options:unknown;service:string}>(
    `select e.id,e.order_line_id,e.in_scope,l.options,st.code service
     from expected_items e join order_lines l on l.id=e.order_line_id
     join service_offers so on so.id=l.offer_id join service_types st on st.id=so.service_type_id
     where l.order_id=$1`,
    [id]
  )).rows;
  const currentInScope=allPositions.filter(p=>p.in_scope);
  const currentInScopeIds=new Set(currentInScope.map(p=>p.id));
  const ids=new Set(input.positions);
  const additions=(input.additions??[]).filter(a=>a.count>0);
  const hasAdditions=additions.length>0;
  const changedPositions=ids.size!==currentInScopeIds.size || [...ids].some(pid=>!currentInScopeIds.has(pid));
  guard(
    ids.size===input.positions.length &&
      (changedPositions || hasAdditions) &&
      input.positions.every(p=>allPositions.some(x=>x.id===p)),
    "SCOPE_UNAVAILABLE",
    "Choose the exact set of items to retain or add."
  );
  const base=o.submission_snapshot.lines as {order_line_id:string;quantity:number;amount_cents:number;business_days?:number}[];
  const addByLine=new Map<string,ScopeAddition>();
  for(const add of additions) {
    guard(!addByLine.has(add.order_line_id) && base.some(l=>l.order_line_id===add.order_line_id),
      "SCOPE_UNAVAILABLE","Specify valid order lines for added positions.",422);
    addByLine.set(add.order_line_id,add);
  }
  let adjustment=0;
  for(const l of base) {
    const lineAll=allPositions.filter(x=>x.order_line_id===l.order_line_id);
    const existing=lineAll.filter(x=>x.in_scope);
    const next=lineAll.filter(x=>ids.has(x.id)).length;
    const addCount=addByLine.get(l.order_line_id)?.count??0;
    if(next===existing.length && addCount===0) continue;
    guard(lineAll[0]?.service==="inspection","SCOPE_REVIEW_REQUIRED","A comparison or reference scope change requires staff pricing.");
    const unitCents=Math.floor(l.amount_cents/l.quantity);
    adjustment+=(next-existing.length+addCount)*unitCents;
  }
  const seq=await one<{n:number}>(db,"select coalesce(max(revision),0)::int+1 n from scope_revisions where order_id=$1",[id]);
  const row=await one(db,`insert into scope_revisions(id,order_id,revision,previous_snapshot,proposed_snapshot,reason,adjustment_cents)
    values($1,$2,$3,$4,$5,$6,$7) returning id as scope_revision_id,adjustment_cents,revision`,
    [
      uuid(),
      id,
      seq.n,
      {positions:currentInScope.map(x=>x.id),order_revision:o.revision},
      {positions:input.positions,...(hasAdditions?{additions}:{})},
      input.reason,
      adjustment,
    ]);
  await audit(db,actor,"propose_scope","orders",id,{scope_revision_id:row.scope_revision_id,adjustment_cents:adjustment});
  return row;
}
export async function scopeReview(db:DB,actor:Actor,id:string) {
  const org=actor.kind==="customer"?organization(actor):null;
  if(org===null)role(actor,"support","super_admin");
  const order=await one<{id:string;revision:number;state:string;public_no:string;hold_reason:string|null}>(db,
    "select id,revision,state,public_no,hold_reason from orders where id=$1 and ($2::uuid is null or org_id=$2)",[id,org]);
  const positions=(await db.query(`select e.id,e.position,e.in_scope,e.declared_fields,l.id line_id,s.title,st.code service,
    w.id item_id,w.code item_code,w.identity_state,
    (e.in_scope and w.id is not null and ${openMismatchSql}) mismatch_pending
    from expected_items e join order_lines l on l.id=e.order_line_id join service_offers s on s.id=l.offer_id
    join service_types st on st.id=s.service_type_id
    left join order_line_item_links a on a.expected_item_id=e.id and a.order_line_id=l.id and a.org_id=l.org_id and a.unlinked_at is null
    left join warehouse_items w on w.id=a.item_id and w.org_id=l.org_id
    where l.order_id=$1 order by l.id,e.position`,[id])).rows;
  const proposals=(await db.query(`select s.id,s.revision,s.reason,s.adjustment_cents,s.accepted_at,
    s.previous_snapshot->'positions' previous_positions,s.proposed_snapshot->'positions' proposed_positions,
    coalesce(s.proposed_snapshot->'additions','[]'::jsonb) proposed_additions,
    case when s.accepted_at is not null then 'accepted'
      when $2='awaiting_samples' and s.previous_snapshot->>'order_revision'=$3::text then 'pending' else 'stale' end state,
    (select jsonb_build_object('id',k.id,'state',k.state) from tickets k
      where k.order_id=s.order_id and k.category='payment_refund' and k.details->>'scope_revision_id'=s.id::text
      order by k.created_at desc limit 1) refund_case,
    (select jsonb_build_object(
      'id',c.id,'amount_cents',c.amount_cents,'quote_revision',q.revision,'expires_at',q.expires_at,
      'paid',c.applied_payment_id is not null or c.free_authorization is not null,
      'voided',c.voided_at is not null,'state',${scopeSupplementState}
    ) from charge_items c join inspection_quotes q on q.id=c.inspection_quote_id
      where c.scope_revision_id=s.id limit 1) supplemental_charge
    from scope_revisions s join orders o on o.id=s.order_id where s.order_id=$1 order by s.revision desc`,[id,order.state,order.revision])).rows;
  return {order,positions,proposals};
}

export async function applyScopePositionsAndAdditions(
  db:DB,
  orderId:string,
  previousPositions:string[],
  proposedPositions:string[],
  additions:ScopeAddition[]=[]
) {
  const dropped=previousPositions.filter((p:string)=>!proposedPositions.includes(p));
  if(dropped.length) {
    await db.query("update expected_items set in_scope=false where id=any($1::uuid[])",[dropped]);
    await db.query("update order_line_item_links set unlinked_at=now(),reason='scope_reduced' where expected_item_id=any($1::uuid[]) and unlinked_at is null",[dropped]);
  }
  const restored=proposedPositions.filter((p:string)=>!previousPositions.includes(p));
  if(restored.length) {
    await db.query("update expected_items set in_scope=true where id=any($1::uuid[])",[restored]);
  }
  for(const add of additions) {
    if(!add.count || add.count<=0) continue;
    const maxPos=await one<{m:number}>(db,"select coalesce(max(position),0)::int m from expected_items where order_line_id=$1",[add.order_line_id]);
    for(let i=0;i<add.count;i++) {
      const pos=maxPos.m+i+1;
      const fields=(add.declared_fields?.[i]??{}) as Record<string,unknown>;
      await db.query(
        "insert into expected_items(order_line_id,position,declared_fields,in_scope) values($1,$2,$3,true)",
        [add.order_line_id,pos,JSON.stringify({position:pos,sample_code:fields.sample_code??`ADD-P${String(pos).padStart(2,"0")}`,...fields})]
      );
    }
    await db.query("update order_lines set quantity=quantity+$2 where id=$1",[add.order_line_id,add.count]);
  }
}

async function createSupplementalScopeCharge(db:DB,actor:Actor,orderId:string,scopeId:string,orderRevision:number,
  amountCents:number,lineSnapshot:unknown) {
  const org=organization(actor);
  const nextQuote=await one<{n:number}>(db,"select coalesce(max(revision),0)::int+1 n from inspection_quotes where order_id=$1",[orderId]);
  const validity=await newQuoteValidity(db,"inspection");
  const quote=await one<{id:string;revision:number}>(db,`insert into inspection_quotes
    (id,order_id,revision,line_snapshot,terms_snapshot,amount_cents,currency,expires_at,accepted_at)
    values($1,$2,$3,$4,$5,$6,'USD',$7,now()) returning id,revision`,
  [uuid(),orderId,nextQuote.n,JSON.stringify(lineSnapshot),JSON.stringify({scope_revision_id:scopeId,order_revision:orderRevision,quote_validity:validity.snapshot}),amountCents,validity.expires_at]);
  const charge=await one<{id:string}>(db,`insert into charge_items
    (id,org_id,purpose,inspection_quote_id,scope_revision_id,amount_cents,currency,snapshot)
    values($1,$2,'inspection',$3,$4,$5,'USD',$6) returning id`,
  [uuid(),org,quote.id,scopeId,amountCents,{order_id:orderId,scope_revision_id:scopeId,quote_revision:quote.revision}]);
  await db.query(`insert into order_blocks(id,order_id,reason,object_key,opened_at)
    values($1,$2,'scope_payment_pending',$3,now())
    on conflict(order_id,reason,object_key) where resolved_at is null do nothing`,[uuid(),orderId,scopeId]);
  return charge.id;
}

export async function renewScopeSupplement(db:DB,actor:Actor,id:string,chargeId:string) {
  const org=organization(actor);
  await requireCustomerActive(db,actor);
  await lock(db,"org:"+org);
  const row=await one(db,`select s.*,o.revision order_revision,c.amount_cents,q.line_snapshot,
    ${scopeSupplementState} payment_state
    from scope_revisions s join orders o on o.id=s.order_id
    join charge_items c on c.scope_revision_id=s.id and c.org_id=o.org_id
    join inspection_quotes q on q.id=c.inspection_quote_id and q.order_id=o.id
    where s.id=$1 and o.org_id=$2 and c.id=$3 for update of s,o,c`,[id,org,chargeId]);
  guard(row.payment_state==="expired"&&row.adjustment_cents>0&&row.adjustment_cents===row.amount_cents,
    "SCOPE_UNAVAILABLE","This scope charge cannot be renewed. Check its current payment status.");
  const replacement=await one<{id:string}>(db,`insert into scope_revisions
    (id,order_id,revision,previous_snapshot,proposed_snapshot,reason,adjustment_cents,accepted_at,accepted_by)
    select $1,s.order_id,(select max(revision)+1 from scope_revisions where order_id=s.order_id),
      s.previous_snapshot,s.proposed_snapshot,s.reason,s.adjustment_cents,now(),$2
    from scope_revisions s where s.id=$3 returning id`,[uuid(),actor.id,id]);
  const newCharge=await createSupplementalScopeCharge(db,actor,row.order_id,replacement.id,row.order_revision,row.amount_cents,row.line_snapshot);
  await db.query("update charge_items set voided_at=now() where id=$1",[chargeId]);
  await db.query(`update order_blocks set resolved_at=now() where order_id=$1 and reason='scope_payment_pending'
    and object_key=$2 and resolved_at is null`,[row.order_id,id]);
  await audit(db,actor,"renew_scope_supplement","orders",row.order_id,
    {previous_scope_revision_id:id,previous_charge_item_id:chargeId,scope_revision_id:replacement.id,charge_item_id:newCharge});
  return {scope_revision_id:replacement.id,state:"awaiting_supplemental_payment"};
}

export async function acceptScope(db:DB,actor:Actor,id:string,rev:number) {
  const org=organization(actor);
  await lock(db,"org:"+org);
  const row=await one(db,`select s.*,o.revision order_revision,o.state,o.submission_snapshot from scope_revisions s join orders o on o.id=s.order_id where s.id=$1 and o.org_id=$2 for update of s,o`,[id,org]);
  revision(row.revision,rev);
  guard(!row.accepted_at && row.state==="awaiting_samples" && row.previous_snapshot.order_revision===row.order_revision,
    "SCOPE_UNAVAILABLE","This scope proposal is no longer applicable.");
  await db.query(
    `update charge_items set voided_at=now()
     where scope_revision_id in (select id from scope_revisions where order_id=$1)
       and applied_payment_id is null and voided_at is null`,
    [row.order_id]
  );
  await db.query(
    "update order_blocks set resolved_at=now() where order_id=$1 and reason='scope_payment_pending' and resolved_at is null",
    [row.order_id]
  );
  const additions=(Array.isArray(row.proposed_snapshot.additions)?row.proposed_snapshot.additions:[]) as ScopeAddition[];
  if(row.adjustment_cents>0) {
    await db.query("update scope_revisions set accepted_at=now(),accepted_by=$2 where id=$1",[id,actor.id]);
    const chargeId=await createSupplementalScopeCharge(db,actor,row.order_id,id,row.order_revision,row.adjustment_cents,row.submission_snapshot?.lines??[]);
    await audit(db,actor,"accept_upward_scope","orders",row.order_id,{scope_revision_id:id,charge_item_id:chargeId,amount_cents:row.adjustment_cents});
    return {
      scope_revision_id:id,
      state:"awaiting_supplemental_payment",
    };
  }
  await applyScopePositionsAndAdditions(db,row.order_id,row.previous_snapshot.positions,row.proposed_snapshot.positions,additions);
  await db.query("update scope_revisions set accepted_at=now(),accepted_by=$2 where id=$1",[id,actor.id]);
  await db.query("update orders set revision=revision+1 where id=$1",[row.order_id]);
  if(row.adjustment_cents<0) await db.query(`insert into tickets(id,public_no,org_id,order_id,category,subject,details)
    values($1,$2,$3,$4,'payment_refund','Scope reduction refund review',$5)`,[uuid(),code("C-"),org,row.order_id,{scope_revision_id:id,amount_cents:-row.adjustment_cents}]);
  await audit(db,actor,"accept_scope","orders",row.order_id,{scope_revision_id:id});
  await readyOrder(db,row.order_id);
  return {scope_revision_id:id,state:"accepted"};
}

export async function respondOrderMismatch(
  db:DB,
  actor:Actor,
  orderId:string,
  input:{
    revision?:number;
    expected_item_id?:string;
    sample_label?:string;
    item_id?:string;
    decision:"proceed_as_received"|"replace_sample"|"return_sample";
    note?:string;
  }
) {
  const org=organization(actor);
  await lock(db,"org:"+org);
  const order=await one(db,"select * from orders where id=$1 and org_id=$2 for update",[orderId,org]);
  if(input.revision!==undefined) revision(order.revision,input.revision);
  guard(["awaiting_samples","on_hold"].includes(order.state),"ORDER_NOT_EDITABLE","Mismatch responses can only be submitted before inspection begins.");
  const candidates=(await db.query<{
    expected_item_id:string;
    position:number;
    declared_fields:Record<string,unknown>;
    order_line_id:string;
    assignment_id:string;
    item_id:string;
    item_code:string;
    identity_state:string;
    mismatch_pending:boolean;
  }>(
    `select e.id as expected_item_id,e.position,e.declared_fields,l.id as order_line_id,
            a.id as assignment_id,w.id as item_id,w.code as item_code,w.identity_state,${openMismatchSql} mismatch_pending
     from order_lines l
     join expected_items e on e.order_line_id=l.id and e.in_scope
     join order_line_item_links a on a.expected_item_id=e.id and a.order_line_id=l.id and a.org_id=l.org_id and a.unlinked_at is null
     join warehouse_items w on w.id=a.item_id and w.org_id=l.org_id
     where l.order_id=$1
     order by l.id,e.position`,
    [orderId]
  )).rows;
  const label=(input.sample_label??"").trim();
  // Explicit identifiers must all refer to the same live assignment. The
  // legacy no-selector form is valid solely for one outstanding mismatch.
  const explicit=input.expected_item_id!==undefined||input.item_id!==undefined||input.sample_label!==undefined;
  const matches=explicit?candidates.filter(c=>
    (input.expected_item_id===undefined||c.expected_item_id===input.expected_item_id)&&
    (input.item_id===undefined||c.item_id===input.item_id)&&
    (input.sample_label===undefined||!!label&&(c.item_code===label||c.declared_fields?.sample_code===label||
      c.declared_fields?.label===label||String(c.position)===label))
  ):candidates.filter(c=>c.mismatch_pending);
  guard(matches.length===1,"MISMATCH_NOT_FOUND","Select one matching sample position to respond to.",422);
  const target=matches[0];
  guard(target.mismatch_pending,"MISMATCH_NOT_FOUND","This sample position does not have an open identity mismatch.",409);
  await db.query(
    "update order_blocks set resolved_at=now() where order_id=$1 and reason='identity_mismatch' and object_key=$2 and resolved_at is null",
    [orderId,target.expected_item_id]
  );
  if(input.decision==="proceed_as_received") {
    await db.query("update warehouse_items set identity_state='identified',custody_state='stored',revision=revision+1 where id=$1",[target.item_id]);
    await db.query(
      "update expected_items set declared_fields=declared_fields||jsonb_build_object('accepted_mismatch',true,'mismatch_decision','proceed_as_received') where id=$1",
      [target.expected_item_id]
    );
  } else {
    const unlinkReason=input.decision==="replace_sample"?"mismatch_replace":"mismatch_return";
    await db.query("update order_line_item_links set unlinked_at=now(),reason=$2 where id=$1",[target.assignment_id,unlinkReason]);
    await db.query("update warehouse_items set identity_state='identified',custody_state='stored',revision=revision+1 where id=$1",[target.item_id]);
    await db.query(
      "update expected_items set declared_fields=(declared_fields - 'actual_label_info' - 'mismatch_note')||jsonb_build_object('mismatch_decision',$2::text) where id=$1",
      [target.expected_item_id,input.decision]
    );
  }
  const openTicket=(await db.query<{id:string}>(
    `select id from tickets where order_id=$1 and category='receipt_mismatch'
       and details->>'expected_item_id'=$2 and state in ('open','waiting_customer','waiting_internal')
       and org_id=$3 and (not (details ? 'item_id') or details->>'item_id'=$4)
     order by created_at desc limit 1 for update`,
    [orderId,target.expected_item_id,org,target.item_id]
  )).rows[0];
  if(openTicket) {
    await db.query(
      `update tickets set state='resolved',resolved_at=now(),next_action_at=null,revision=revision+1,
         details=details||$2::jsonb where id=$1`,
      [openTicket.id,{customer_decision:input.decision,customer_note:input.note??null}]
    );
    await db.query(
      `insert into ticket_events(id,ticket_id,actor_type,actor_id,kind,body)
       values($1,$2,'customer',$3,'message',$4)`,
      [uuid(),openTicket.id,actor.id,input.note?.trim()||`Customer selected: ${input.decision}`]
    );
  }
  const remainingBlocks=(await db.query("select 1 from order_blocks where order_id=$1 and resolved_at is null",[orderId])).rowCount;
  if(order.state==="on_hold" && !remainingBlocks) {
    const fromState=(order.held_from_state as string|null)??"awaiting_samples";
    await db.query(
      `update orders set state=$2,
         sla_due_at=case when sla_due_at is not null and held_at is not null then sla_due_at+greatest(now()-held_at,interval '0 seconds') else sla_due_at end,
         held_at=null,held_from_state=null,hold_reason=null,revision=revision+1
       where id=$1`,
      [orderId,fromState]
    );
  } else {
    await db.query("update orders set revision=revision+1 where id=$1",[orderId]);
  }
  await audit(db,actor,"respond_order_mismatch","orders",orderId,{
    expected_item_id:target.expected_item_id,
    item_id:target.item_id,
    decision:input.decision,
  });
  await readyOrder(db,orderId);
  const updated=await one<{id:string;state:string;revision:number}>(db,"select id,state,revision from orders where id=$1",[orderId]);
  return {
    order_id:updated.id,
    state:updated.state,
    revision:updated.revision,
    expected_item_id:target.expected_item_id,
    item_id:target.item_id,
    decision:input.decision,
  };
}

export async function extendOrderArrival(
  db:DB,
  actor:Actor,
  orderId:string,
  input:{revision:number;extend_days:number;reason:string}
) {
  const org=organization(actor);
  await lock(db,"org:"+org);
  const order=await one(db,"select * from orders where id=$1 and org_id=$2 for update",[orderId,org]);
  revision(order.revision,input.revision);
  guard(order.state==="awaiting_samples","EXTENSION_UNAVAILABLE","Sample arrival windows can only be extended while awaiting samples.");
  const extendedUntil=new Date(Date.now()+input.extend_days*86400_000).toISOString();
  const nextSource={...(order.source??{}),arrival_extension:{extend_days:input.extend_days,reason:input.reason.trim(),extended_until:extendedUntil,requested_at:new Date().toISOString()}};
  const updated=await one<{id:string;state:string;revision:number;sla_due_at:string|null}>(
    db,
    "update orders set source=$2,revision=revision+1,updated_at=now() where id=$1 returning id,state,revision,sla_due_at",
    [orderId,nextSource]
  );
  await audit(db,actor,"extend_order_arrival","orders",orderId,{extend_days:input.extend_days,reason:input.reason.trim(),extended_until:extendedUntil});
  return {...updated,extended_until:extendedUntil};
}

export async function convertOrderToTwo(
  db:DB,
  actor:Actor,
  orderId:string,
  input:{revision?:number;expected_item_id?:string;drop_label?:string;reason?:string}
) {
  const org=actor.kind==="customer"?organization(actor):null;
  if(org===null) role(actor,"support","warehouse_admin","super_admin");
  const initial=await one<{org_id:string}>(db,"select org_id from orders where id=$1 and ($2::uuid is null or org_id=$2)",[orderId,org]);
  await lock(db,"org:"+initial.org_id);
  const order=await one(db,"select * from orders where id=$1 for update",[orderId]);
  if(input.revision!==undefined) revision(order.revision,input.revision);
  guard(order.state==="awaiting_samples","CONVERT_TO_TWO_UNAVAILABLE","Three-to-two conversion is only available while awaiting samples before inspection starts.");
  const comparePositions=(await db.query<{
    id:string;
    position:number;
    declared_fields:Record<string,unknown>;
    order_line_id:string;
    attributes:Record<string,unknown>;
    category_id:string;
    offer_id:string;
    template_version_id:string;
    service_type_id:string;
    linked_item_id:string|null;
  }>(
    `select e.id,e.position,e.declared_fields,l.id as order_line_id,l.attributes,l.category_id,l.offer_id,l.template_version_id,
            so.service_type_id,a.item_id as linked_item_id
     from order_lines l
     join service_offers so on so.id=l.offer_id
     join service_types st on st.id=so.service_type_id
     join expected_items e on e.order_line_id=l.id and e.in_scope
     left join order_line_item_links a on a.expected_item_id=e.id and a.unlinked_at is null
     where l.order_id=$1 and st.code='compare'
     order by l.id,e.position`,
    [orderId]
  )).rows;
  guard(comparePositions.length===3,"CONVERT_TO_TWO_UNAVAILABLE","Three-to-two conversion requires an active 3-item comparison line.");
  const dropLabel=(input.drop_label??"").trim();
  const dropped=comparePositions.find(p=>{
    if(input.expected_item_id && p.id===input.expected_item_id) return true;
    if(dropLabel && (p.declared_fields?.sample_code===dropLabel || p.declared_fields?.label===dropLabel || String(p.position)===dropLabel || ["A","B","C"][p.position-1]===dropLabel.toUpperCase())) return true;
    return false;
  }) ?? (comparePositions.filter(p=>!p.linked_item_id).length===1?comparePositions.find(p=>!p.linked_item_id):undefined);
  guard(dropped,"CONVERT_TO_TWO_UNAVAILABLE","Select the unreceived sample position to drop.",422);
  guard(!dropped.linked_item_id,"CONVERT_TO_TWO_UNAVAILABLE","Only a sample position that has not yet arrived can be dropped in a 3-to-2 conversion.");
  const lineId=dropped.order_line_id;
  const serviceGroupId=typeof dropped.attributes?.service_group_id==="string"?dropped.attributes.service_group_id:null;
  const alreadyConverted=(await db.query(
    "select 1 from scope_revisions where order_id=$1 and accepted_at is not null and proposed_snapshot->>'conversion'='three_to_two' and proposed_snapshot->>'order_line_id'=$2",
    [orderId,lineId]
  )).rowCount;
  guard(!alreadyConverted,"CONVERT_TO_TWO_UNAVAILABLE","This comparison line has already been converted from 3 to 2 items.");
  const snapshotLines=(order.submission_snapshot?.lines??[]) as {order_line_id:string;quantity:number;amount_cents:number}[];
  const allocPlan=Array.isArray(order.commercial_snapshot?.allocation_plan)
    ?(order.commercial_snapshot.allocation_plan as Array<{allocation_kind?:string;service_group_id?:string|null;allocated_cents?:number}>)
    :[];
  const snapGroups=Array.isArray(order.commercial_snapshot?.groups)
    ?(order.commercial_snapshot.groups as Array<{group_id?:string;subtotal_cents?:number}>)
    :[];
  const groupAllocAmount=serviceGroupId
    ?(allocPlan.find(a=>a.allocation_kind==="service_group"&&a.service_group_id===serviceGroupId)?.allocated_cents
      ?? snapGroups.find(g=>g.group_id===serviceGroupId)?.subtotal_cents)
    :undefined;
  const origAmountCents=
    (typeof groupAllocAmount==="number" ? groupAllocAmount : undefined) ??
    snapshotLines.find(l=>l.order_line_id===lineId)?.amount_cents ??
    Number(order.price_cents);
  guard(Number.isFinite(origAmountCents) && origAmountCents>=0,"CONVERT_TO_TWO_UNAVAILABLE","Original line price snapshot is missing.");

  const twoOffer=serviceGroupId ? undefined : (await db.query<{offer_id:string;rules:{package_cents?:number;unit_cents?:number}}>(
    `select so.id as offer_id,sp.rules
     from service_offers so
     join offer_templates ot on ot.offer_id=so.id and ot.category_id=$1 and ot.service_type_id=$2 and ot.template_version_id=$3
     join lateral (
       select rules from sku_prices p
       where p.offer_id=so.id and p.effective_from<=coalesce($4::timestamptz,now())
       order by p.effective_from desc,p.version desc limit 1
     ) sp on true
     where (sp.rules->>'minimum')::int<=2 and (sp.rules->>'maximum')::int>=2
     order by (sp.rules->>'minimum')::int desc limit 1`,
    [dropped.category_id,dropped.service_type_id,dropped.template_version_id,order.paid_at??order.created_at]
  )).rows[0];

  const bookVersionId=
    order.commercial_snapshot?.book_version_id ??
    order.commercial_snapshot?.pricing_book_version_id ??
    null;
  let twoCents:number;
  if(twoOffer) {
    twoCents=twoOffer.rules.package_cents??(twoOffer.rules.unit_cents!*2);
  } else if(serviceGroupId && bookVersionId) {
    const pb=(await db.query<{effective_snapshot:{service_rules?:{compare_2_items_cents?:number;compare_3_items_cents?:number}}}>(
      `select effective_snapshot from pricing_book_versions where id=$1`,
      [bookVersionId]
    )).rows[0];
    const sr=pb?.effective_snapshot?.service_rules;
    if(sr && typeof sr.compare_3_items_cents==="number" && typeof sr.compare_2_items_cents==="number") {
      const compareFeeDelta=Math.max(0,sr.compare_3_items_cents-sr.compare_2_items_cents);
      const nonCompareShare=Math.max(0,origAmountCents-sr.compare_3_items_cents);
      const perSampleShare=Math.floor(nonCompareShare/3);
      twoCents=Math.max(0,origAmountCents-compareFeeDelta-perSampleShare);
    } else {
      twoCents=Math.floor((origAmountCents*2)/3);
    }
  } else {
    twoCents=Math.floor((origAmountCents*2)/3);
  }
  const adjustmentCents=Math.min(0,twoCents-origAmountCents);
  await db.query("update expected_items set in_scope=false where id=$1",[dropped.id]);
  await db.query("update order_lines set quantity=2,offer_id=coalesce($2,offer_id) where id=$1",[lineId,twoOffer?.offer_id??null]);
  if(serviceGroupId) {
    await db.query(
      "update commerce_service_groups set purchased_base_inspection_qty=2,expected_inbound_qty=least(expected_inbound_qty,2),updated_at=now() where id=$1 and converted_order_id=$2 and service_type='compare' and purchased_base_inspection_qty=3",
      [serviceGroupId,orderId]
    );
    await db.query(
      "update commerce_group_module_coverages set coverage_qty=least(coverage_qty,2),updated_at=now() where service_group_id=$1 and coverage_qty>2",
      [serviceGroupId]
    );
  }
  const allInScope=(await db.query<{id:string}>(
    "select e.id from expected_items e join order_lines l on l.id=e.order_line_id where l.order_id=$1 and e.in_scope",
    [orderId]
  )).rows.map(r=>r.id);
  const seq=await one<{n:number}>(db,"select coalesce(max(revision),0)::int+1 n from scope_revisions where order_id=$1",[orderId]);
  const revId=uuid();
  const reason=(input.reason??"Convert 3-item comparison to 2-item comparison for unreceived sample").trim();
  await db.query(
    `insert into scope_revisions(id,order_id,revision,previous_snapshot,proposed_snapshot,reason,accepted_by,accepted_at,adjustment_cents)
     values($1,$2,$3,$4,$5,$6,$7,now(),$8)`,
    [
      revId,
      orderId,
      seq.n,
      {positions:[...allInScope,dropped.id],order_revision:order.revision,offer_id:dropped.offer_id},
      {positions:allInScope,conversion:"three_to_two",order_line_id:lineId,dropped_expected_item_id:dropped.id,offer_id:twoOffer?.offer_id??dropped.offer_id},
      reason,
      actor.id,
      adjustmentCents,
    ]
  );
  let refundTicketId:string|null=null;
  if(adjustmentCents<0) {
    refundTicketId=uuid();
    await db.query(
      `insert into tickets(id,public_no,org_id,order_id,category,subject,details)
       values($1,$2,$3,$4,'payment_refund','3-to-2 comparison conversion refund review',$5)`,
      [
        refundTicketId,
        code("C-"),
        initial.org_id,
        orderId,
        {scope_revision_id:revId,order_line_id:lineId,dropped_expected_item_id:dropped.id,amount_cents:-adjustmentCents},
      ]
    );
  }
  await db.query("update orders set revision=revision+1 where id=$1",[orderId]);
  await audit(db,actor,"convert_order_to_two","orders",orderId,{
    scope_revision_id:revId,
    dropped_expected_item_id:dropped.id,
    adjustment_cents:adjustmentCents,
    refund_ticket_id:refundTicketId,
  });
  await readyOrder(db,orderId);
  const updated=await one<{id:string;state:string;revision:number}>(db,"select id,state,revision from orders where id=$1",[orderId]);
  return {
    order_id:updated.id,
    state:updated.state,
    revision:updated.revision,
    scope_revision_id:revId,
    dropped_expected_item_id:dropped.id,
    adjustment_cents:adjustmentCents,
    refund_ticket_id:refundTicketId,
  };
}
export async function exportCustomerPrivacyData(db:DB,actor:Actor) {
  return buildCustomerPrivacyExport(db,actor);
}

export async function requestCustomerPrivacyAction(
  db:DB,
  actor:Actor,
  input:{kind:"export"|"deletion"|"access_export"|"rectification"|"erasure_closure"|"consent_withdrawal";note?:string;target_fields?:string[]},
  sessionHash:string
) {
  return createPrivacyRequestRecord(db,actor,input,sessionHash);
}

export async function systemHealthAndBackupCheck(db:DB,actor:Actor) {
  role(actor,"super_admin");
  const started=Date.now();
  const dbMeta=await one<{database_name:string}>(db,"select current_database() database_name");
  const dbLatencyMs=Math.max(0,Date.now()-started);
  const counts=await one<{
    users_count:number;
    orders_count:number;
    items_count:number;
    payments_count:number;
    reports_count:number;
    audit_count:number;
    pending_jobs_count:number;
    failed_jobs_count:number;
    exhausted_jobs_count:number;
    private_files_count:number;
    private_files_bytes:number;
  }>(
    db,
    `select
       (select count(*)::int from users) users_count,
       (select count(*)::int from orders) orders_count,
       (select count(*)::int from warehouse_items) items_count,
       (select count(*)::int from payments) payments_count,
       (select count(*)::int from report_versions where state='published') reports_count,
       (select count(*)::int from audit_events) audit_count,
       (select count(*)::int from outbox_events where processed_at is null and attempts=0) pending_jobs_count,
       (select count(*)::int from outbox_events where processed_at is null and attempts>0 and attempts<5) failed_jobs_count,
       (select count(*)::int from outbox_events where processed_at is null and attempts>=5) exhausted_jobs_count,
       (select count(*)::int from private_files) private_files_count,
       (select coalesce(sum(octet_length(data)),0)::bigint from private_files)::double precision private_files_bytes`
  );
  const schema=await deploymentHealth(db);
  const triggers=schema.triggers;
  const recoveryRuns=(await db.query<{
    id:string;
    restored_to:Date;
    started_at:Date;
    finished_at:Date|null;
    reconciliation:Record<string,unknown>;
    approved_by:string;
  }>(
    "select id,restored_to,started_at,finished_at,reconciliation,approved_by from effective_recovery_runs order by started_at desc limit 10"
  )).rows;
  const latestRealRestore=await recoveryObjective(db,true);
  const manualRegistrationsCount=recoveryRuns.filter(r=>r.reconciliation?.evidence_mode==="manual_registration_unverified").length;
  const storageRuntime = await getStorageRuntimeSettings(db);
  const storageStats = await one<{
    active_external: number;
    ready_objects: number;
    ready_bytes: number;
  }>(
    db,
    `select
       (select count(*)::int from storage_instances where visibility_scope='private_evidence' and lifecycle_state='active' and allow_new_writes=true and health_status='verified') active_external,
       (select count(*)::int from storage_objects where status='ready') ready_objects,
       (select coalesce(sum(size_bytes),0)::bigint from storage_objects where status='ready')::double precision ready_bytes`,
  );
  const localRoot = resolveValidatedLocalStorageRoot(undefined, { allowTempRootForTest: true });
  const localDisk = localRoot
    ? inspectLocalStorageDisk(localRoot, {
        warningFreePct: storageRuntime.local_warning_free_pct,
        criticalFreePct: storageRuntime.local_critical_free_pct,
        warningFreeMb: storageRuntime.local_warning_free_mb,
        criticalFreeMb: storageRuntime.local_critical_free_mb,
      })
    : null;
  const mediaStorageSummary =
    storageStats.active_external > 0
      ? {
          status: "operational" as const,
          backend: "external_object_storage" as const,
          object_count: storageStats.ready_objects,
          total_bytes: storageStats.ready_bytes,
          legacy_bytea_count: counts.private_files_count,
          note: "Verified active external object storage (R2/S3) enabled.",
        }
      : storageRuntime.external_storage_enabled
        ? {
            status: "unavailable" as const,
            backend: "external_object_storage" as const,
            object_count: storageStats.ready_objects,
            total_bytes: storageStats.ready_bytes,
            legacy_bytea_count: counts.private_files_count,
            note: "External object storage is enabled without a verified active primary instance; silent local fallback is disabled.",
          }
        : localDisk && localDisk.configured
          ? {
              status: (!localDisk.writable || localDisk.watermark_status === "critical")
                ? ("unavailable" as const)
                : localDisk.watermark_status === "warning"
                  ? ("degraded" as const)
                  : ("operational" as const),
              backend: "local_filesystem_private" as const,
              object_count: storageStats.ready_objects,
              total_bytes: storageStats.ready_bytes,
              legacy_bytea_count: counts.private_files_count,
              disk: localDisk,
              note: "Controlled single-instance private local persistence directory active (external R2/S3 optional).",
            }
          : {
              status: "degraded" as const,
              backend: "postgres_private_files_legacy" as const,
              object_count: counts.private_files_count,
              total_bytes: counts.private_files_bytes,
              note: "Transitional PostgreSQL BYTEA storage; configure QCW_LOCAL_STORAGE_DIR or external R2/S3 on /admin/integrations/storage.",
            };
  const checks={
    database:{
      status:"operational" as const,
      latency_ms:dbLatencyMs,
      database_name:dbMeta.database_name,
    },
    migrations:{
      status:schema.migrations_match?"operational" as const:"unavailable" as const,
      applied_count:schema.applied,
      expected_count:schema.expected,
      latest_migration:schema.latest,
    },
    immutable_triggers:{
      status:triggers.length===schema.required_triggers?"operational" as const:"unavailable" as const,
      count:triggers.length,
      expected:schema.required_triggers,
      triggers,
    },
    outbox_queue:{
      status:counts.exhausted_jobs_count===0?"operational" as const:"degraded" as const,
      pending_count:counts.pending_jobs_count,
      retrying_count:counts.failed_jobs_count,
      exhausted_count:counts.exhausted_jobs_count,
    },
    media_storage: mediaStorageSummary,
    backup_restore:{
      status:!latestRealRestore?"unknown" as const:latestRealRestore.meets_target?"operational" as const:"degraded" as const,
      last_verified_at:latestRealRestore?.finished_at??null,
      last_backup_reference:latestRealRestore?.run_code??null,
      manifest_sha256:latestRealRestore?.manifest_sha256??null,
      recovery_objective:latestRealRestore,
      manual_registrations_count:manualRegistrationsCount,
    },
  };
  const overallStatus=
    checks.immutable_triggers.status==="unavailable"||checks.migrations.status==="unavailable"
      ?"unavailable" as const
      :checks.outbox_queue.status==="degraded"||checks.backup_restore.status==="degraded"
        ?"degraded" as const
        :"operational" as const;
  const healthy=
    checks.database.status==="operational" &&
    checks.migrations.status==="operational" &&
    checks.immutable_triggers.status==="operational" &&
    checks.outbox_queue.status==="operational" && checks.backup_restore.status!=="degraded";
  return {
    checked_at:new Date().toISOString(),
    healthy,
    liveness:"operational" as const,
    readiness:overallStatus==="unavailable"?"unavailable" as const:"operational" as const,
    overall_status:overallStatus,
    counts:{
      ...counts,
      applied_migrations_count:schema.applied,
    },
    checks,
    immutable_triggers:triggers,
    recovery_runs:recoveryRuns,
  };
}

export async function setDisposalExecutionSwitch(
  db:DB,
  actor:Actor,
  input:{enabled:boolean;legal_policy_ref?:string},
  sessionHash?:string,
) {
  role(actor,"super_admin");
  if(sessionHash!==undefined) await requireStaffMfa(db,actor,sessionHash);
  const prevRow=(await db.query<{value:unknown}>("select value from app_config where key='disposal.production_execution_enabled'")).rows[0];
  await db.query(
    `insert into app_config(key,value,updated_by,updated_at)
     values('disposal.production_execution_enabled',$1::jsonb,$2,now())
     on conflict(key) do update set value=excluded.value,updated_by=excluded.updated_by,updated_at=now()`,
    [JSON.stringify(Boolean(input.enabled)),actor.id]
  );
  await recordDirectConfigPublishVersion(db,actor,{
    key:"disposal.production_execution_enabled",
    domain_id:"devices_ops",
    value:Boolean(input.enabled),
    previous_value:prevRow?prevRow.value:false,
    reason:input.legal_policy_ref?.trim()||"Updated production disposal switch",
  });
  await audit(db,actor,"set_disposal_execution_switch","app_config",null,{
    active:Boolean(input.enabled),
    reason:input.legal_policy_ref?.trim()??null,
  });
  return {production_execution_enabled:Boolean(input.enabled)};
}

export async function recordRecoveryDrill(
  db:DB,
  actor:Actor,
  input:{
    environment?:string;
    backup_reference?:string;
    restored_to?:string;
    note?:string;
    notes?:string;
    rpo_seconds?:number;
    rto_seconds?:number;
    revoked_session_ids?:string[];
    closed_user_ids?:string[];
    revoked_identity_ids?:string[];
    suppressed_emails?:string[];
    manifest_sha256?:string;
    dump_sha256?:string;
    environment_fingerprint?:string;
    restore_command_ref?:string;
  }
) {
  role(actor,"super_admin");
  const startedAt=new Date();
  const restoredTo=input.restored_to?new Date(input.restored_to):new Date();
  const activeDb=(await one<{name:string}>(db,"select current_database() name")).name;
  const hex64=/^[a-f0-9]{64}$/i;
  const hasManifestProof=Boolean(
    input.manifest_sha256 && hex64.test(input.manifest_sha256) &&
    input.dump_sha256 && hex64.test(input.dump_sha256) &&
    input.environment_fingerprint?.trim()
  );
  if(hasManifestProof) {
    guard(
      input.environment_fingerprint!.trim()!==activeDb,
      "RECOVERY_NOT_ISOLATED",
      "Recovery verification must target an isolated environment distinct from the active database.",
      409
    );
  }
  const isTestOrDemo=process.env.NODE_ENV==="test" || isDemo();
  const evidenceMode=isTestOrDemo ? "isolated_test_drill" as const : "manual_registration_unverified" as const;

  // T105: Replay post-restore revocation / deletion / suppression only inside isolated test/demo environments; never mutate live production state from drill registration (§68.1).
  let replayedSessions=0;
  let replayedUsers=0;
  let replayedIdentities=0;
  let replayedSuppressedEmails=0;

  if(isTestOrDemo) {
    if(input.revoked_session_ids?.length) {
      const r=await db.query(
        "update sessions set revoked_at=coalesce(revoked_at,now()) where id=any($1::uuid[])",
        [input.revoked_session_ids]
      );
      replayedSessions=r.rowCount??0;
    }
    if(input.closed_user_ids?.length) {
      const r=await db.query(
        "update users set status='closed',auth_version=auth_version+1,updated_at=now() where id=any($1::uuid[])",
        [input.closed_user_ids]
      );
      await db.query("update sessions set revoked_at=coalesce(revoked_at,now()) where user_id=any($1::uuid[])",[input.closed_user_ids]);
      await db.query("update auth_identities set status='revoked' where user_id=any($1::uuid[])",[input.closed_user_ids]);
      await db.query("update user_emails set is_primary=false,login_enabled=false where user_id=any($1::uuid[])",[input.closed_user_ids]);
      replayedUsers=r.rowCount??0;
    }
    if(input.revoked_identity_ids?.length) {
      const r=await db.query(
        "update auth_identities set status='revoked' where id=any($1::uuid[])",
        [input.revoked_identity_ids]
      );
      replayedIdentities=r.rowCount??0;
    }
    if(input.suppressed_emails?.length) {
      const norms=input.suppressed_emails.map(e=>e.trim().toLowerCase()).filter(Boolean);
      if(norms.length) {
        await db.query(
          "update user_emails set delivery_state='bounced' where normalized_email=any($1::citext[])",
          [norms]
        );
        replayedSuppressedEmails=norms.length;
      }
    }
  }

  // T106: Reconcile external payment/refund records & physical warehouse handovers
  const finRec=await one<{
    succeeded_payments:number;
    missing_provider_ref:number;
    handed_over_shipments:number;
    shipments_missing_tracker:number;
  }>(
    db,
    `select
       (select count(*)::int from payments where state in ('succeeded','partially_refunded','refunded')) succeeded_payments,
       (select count(*)::int from payments where state in ('succeeded','partially_refunded','refunded') and (provider_ref is null or provider_ref='')) missing_provider_ref,
       (select count(*)::int from shipments where state in ('shipped','delivered','returned')) handed_over_shipments,
       (select count(*)::int from shipments s where s.state in ('shipped','delivered','returned') and not exists(select 1 from tracking_records tr where tr.shipment_id=s.id)) shipments_missing_tracker`
  );

  const health=await systemHealthAndBackupCheck(db,actor);
  const runId=uuid();
  const finishedAt=new Date();
  const rtoSeconds=input.rto_seconds ?? Math.max(1,Math.round((finishedAt.valueOf()-startedAt.valueOf())/1000));
  const rpoSeconds=input.rpo_seconds ?? Math.max(0,Math.round((startedAt.valueOf()-restoredTo.valueOf())/1000));
  const paymentHandoverReconciled=finRec.missing_provider_ref===0 && finRec.shipments_missing_tracker===0;
  const replayed={
    sessions_revoked:replayedSessions,
    closed_users:replayedUsers,
    identities_revoked:replayedIdentities,
    emails_suppressed:replayedSuppressedEmails,
  };

  const verified=evidenceMode!=="manual_registration_unverified" && health.healthy && paymentHandoverReconciled;

  const reconciliation={
    ...health.counts,
    environment:input.environment??(evidenceMode==="manual_registration_unverified"?"manual-entry":"staging-drill"),
    backup_reference:input.backup_reference??null,
    evidence_mode:evidenceMode,
    manifest_sha256:hasManifestProof?input.manifest_sha256!.toLowerCase():null,
    dump_sha256:hasManifestProof?input.dump_sha256!.toLowerCase():null,
    environment_fingerprint:hasManifestProof?input.environment_fingerprint!.trim():null,
    restore_command_ref:input.restore_command_ref?.trim()??null,
    immutable_triggers:health.immutable_triggers,
    isolated_environment:evidenceMode!=="manual_registration_unverified",
    production_side_effect_blocked:!isTestOrDemo && evidenceMode==="manual_registration_unverified",
    production_verified:false,
    rpo_seconds:rpoSeconds,
    rto_seconds:rtoSeconds,
    replayed,
    manifest_replay:{
      replayed_sessions:replayedSessions,
      replayed_closed_users:replayedUsers,
      replayed_revoked_identities:replayedIdentities,
      replayed_suppressed_emails:replayedSuppressedEmails,
    },
    payment_handover_reconciliation:{
      ...finRec,
      paid_charges_verified:finRec.succeeded_payments,
      shipments_handed_over_verified:finRec.handed_over_shipments,
      reconciled:paymentHandoverReconciled,
    },
    note:(input.note??input.notes)?.trim()??(evidenceMode==="manual_registration_unverified"
      ?"Manual recovery registration only (unverified until executed with isolated pg_restore manifest proof)."
      :"Isolated backup, suppression manifest replay, and payment/handover reconciliation check"),
    verified,
  };
  const row=await one<{
    id:string;
    restored_to:Date;
    started_at:Date;
    finished_at:Date;
    reconciliation:Record<string,unknown>;
    approved_by:string;
  }>(
    db,
    `insert into recovery_runs(id,restored_to,started_at,finished_at,reconciliation,approved_by)
     values($1,$2,$3,$4,$5,$6)
     returning id,restored_to,started_at,finished_at,reconciliation,approved_by`,
    [runId,restoredTo.toISOString(),startedAt.toISOString(),finishedAt.toISOString(),reconciliation,actor.id]
  );
  await audit(db,actor,"record_recovery_run","recovery_runs",row.id,{
    count:health.counts.orders_count,
    active:verified,
  });
  return {...row,replayed};
}

export const REHEARSAL_SCENARIOS=[
  "set_1_standard",
  "set_2_weak_network",
  "set_3_return_retain",
  "set_4_recovery_alerts",
  "three_carrier_30_items",
] as const;
export type RehearsalScenario=(typeof REHEARSAL_SCENARIOS)[number];

export interface RehearsalRunEntry {
  id:string;
  scenario:RehearsalScenario;
  environment:"staging"|"real_warehouse";
  order_ids:string[];
  package_ids:string[];
  shipment_ids:string[];
  media_count:number;
  carrier_codes:string[];
  reverified:boolean;
  passed:boolean;
  notes:string;
  recorded_by:string;
  recorded_at:string;
}

export async function recordRehearsalRun(
  db:DB,
  actor:Actor,
  input:{
    scenario:RehearsalScenario;
    environment:"staging"|"real_warehouse";
    order_ids?:string[];
    package_ids?:string[];
    shipment_ids?:string[];
    media_count?:number;
    carrier_codes?:string[];
    reverified?:boolean;
    passed:boolean;
    notes:string;
  }
) {
  role(actor,"warehouse_admin","super_admin");
  guard(!input.passed && !input.reverified, "INDEPENDENT_REHEARSAL_REQUIRED",
    "Manual entries are drafts. Independent field evidence is required for acceptance.", 409);
  await lock(db,"launch:rehearsal_runs");
  const existingRow=(await db.query<{value:unknown}>("select value from app_config where key='launch.rehearsal_runs'")).rows[0];
  const existing=Array.isArray(existingRow?.value)?(existingRow.value as RehearsalRunEntry[]):[];
  const entry:RehearsalRunEntry={
    id:uuid(),
    scenario:input.scenario,
    environment:input.environment,
    order_ids:input.order_ids??[],
    package_ids:input.package_ids??[],
    shipment_ids:input.shipment_ids??[],
    media_count:input.media_count??0,
    carrier_codes:input.carrier_codes??[],
    reverified:false,
    passed:false,
    notes:input.notes.trim(),
    recorded_by:actor.id,
    recorded_at:new Date().toISOString(),
  };
  const updated=[entry,...existing].slice(0,100);
  await db.query(
    `insert into app_config(key,value,updated_by,updated_at)
     values('launch.rehearsal_runs',$1::jsonb,$2,now())
     on conflict(key) do update set value=excluded.value,updated_by=excluded.updated_by,updated_at=now()`,
    [JSON.stringify(updated),actor.id]
  );
  await audit(db,actor,"record_rehearsal_run","app_config",entry.id,{
    code:entry.scenario,
    active:entry.passed,
    count:entry.media_count,
  });
  return { ...entry, evidence_status:"manual_registration_unverified" };
}

export async function configureLegalEntity(
  db:DB,
  actor:Actor,
  input:{
    entity_name:string;
    entity_address:string;
    br_number:string;
    support_email:string;
  }
) {
  role(actor,"super_admin");
  await lock(db,"launch:legal_entity");
  const payload={
    entity_name:input.entity_name.trim(),
    entity_address:input.entity_address.trim(),
    br_number:input.br_number.trim(),
    support_email:input.support_email.trim().toLowerCase(),
    updated_by:actor.id,
    updated_at:new Date().toISOString(),
  };
  await db.query(
    `insert into app_config(key,value,updated_by,updated_at)
     values('legal.entity',$1::jsonb,$2,now())
     on conflict(key) do update set value=excluded.value,updated_by=excluded.updated_by,updated_at=now()`,
    [JSON.stringify(payload),actor.id]
  );
  await audit(db,actor,"configure_legal_entity","app_config",null,{
    code:payload.br_number,
    active:true,
  });
  return payload;
}

export async function evaluateLaunchReadiness(db:DB,actor:Actor) {
  role(actor,"super_admin","warehouse_admin","support","finance");
  return launchReadiness(db);
}

export function effectiveLaunchMode() {
  // The legacy operations flow authorizes staging only. TASK-243 owns production authorization.
  return "staging_only" as const;
}

async function launchReadiness(db:DB) {
  const preflight=integrationPreflight(await stripeSettingsFromDb(db));
  const counts=await one<{
    default_address_count:number;
    published_terms_kinds:number;
    shipping_rates_count:number;
    unadmitted_enabled_offers:number;
    active_categories_count:number;
    recovery_drills_count:number;
    in_flight_orders:number;
    in_flight_batches:number;
    stored_items:number;
    open_disputes:number;
    exhausted_jobs:number;
  }>(
    db,
    `select
       (select count(*)::int from warehouse_addresses where active and is_default and address_zh<>$1) default_address_count,
       (select count(distinct kind)::int from terms_versions where effective_at<=now() and version<>$2) published_terms_kinds,
       (select count(*)::int from (
         select id from shipping_rate_versions where effective_at<=now() order by version desc limit 1
       ) effective_rate where exists(select 1 from audit_events a where a.entity_type='shipping_rate_versions'
         and a.entity_id=effective_rate.id and a.action='publish_shipping_rate')) shipping_rates_count,
       (select count(*)::int from service_offers o
         join offer_templates ot on ot.offer_id=o.id
         join categories c on c.id=ot.category_id
         where o.enabled and c.status<>'ACTIVE') unadmitted_enabled_offers,
       (select count(*)::int from categories where status='ACTIVE') active_categories_count,
       (select count(*)::int from trusted_reviewed_recoveries r join (${recoveryEvidenceSql}) v
           on v.id=r.restore_verification_run_id and v.meets_target) recovery_drills_count,
       (select count(*)::int from orders where state not in ('draft','closed','cancelled')) in_flight_orders,
       (select count(*)::int from dispatch_batches where state not in ('draft','closed','cancelled')) in_flight_batches,
       (select count(*)::int from warehouse_items where custody_state in ('received','stored','packed')) stored_items,
       (select count(*)::int from payment_disputes where state<>'resolved_by_staff') open_disputes,
       (select count(*)::int from outbox_events where processed_at is null and attempts>=5) exhausted_jobs`,
    [demoWarehouseAddressZh,demoTermsVersion]
  );
  const cfgRows=(await db.query<{key:string;value:unknown}>(
    "select key,value from app_config where key in ('legal.entity','launch.rehearsal_runs','launch.signoff','disposal.production_execution_enabled')"
  )).rows;
  const cfgMap=new Map(cfgRows.map(r=>[r.key,r.value]));
  const legalEntity=(cfgMap.get("legal.entity") as {
    entity_name?:string;
    entity_address?:string;
    br_number?:string;
    support_email?:string;
    updated_at?:string;
  }|undefined)??null;
  const rehearsalRuns=Array.isArray(cfgMap.get("launch.rehearsal_runs"))
    ?(cfgMap.get("launch.rehearsal_runs") as RehearsalRunEntry[])
    :[];
  const signoff=(cfgMap.get("launch.signoff") as {
    target_mode:"staging_only"|"production";
    effective_mode:"staging_only"|"production";
    rollback_contact:string;
    first_order_invite_enabled:boolean;
    live_penny_test_ref?:string|null;
    notes:string;
    signed_by:string;
    signed_at:string;
  }|undefined)??null;
  // Legacy app_config contains unauthenticated self-reports, not a source
  // of TASK-240 evidence. Preserve their historical statements as such.
  const registrations = rehearsalRuns.map(run => ({
    ...run, reported_passed:run.passed, reported_reverified:run.reverified,
    passed:false, reverified:false, evidence_status:"manual_registration_unverified",
  }));
  const gates={
    warehouse_address:counts.default_address_count===1,
    legal_terms:counts.published_terms_kinds>=4,
    shipping_rates:counts.shipping_rates_count>=1,
    catalog_purity:counts.active_categories_count>=1 && counts.unadmitted_enabled_offers===0 && (await catalog(db,false)).length>0,
    legal_entity_configured:Boolean(
      legalEntity?.entity_name &&
      legalEntity?.entity_address &&
      legalEntity?.br_number &&
      legalEntity?.support_email
    ),
    recovery_drill_verified:counts.recovery_drills_count>=1,
    rehearsal_sets_completed:false, // Only the independent TASK-240/243 path may authorize release.
    no_exhausted_jobs:counts.exhausted_jobs===0,
    oidc_configured:Boolean(preflight.google.configured && preflight.microsoft.configured),
    email_live:(await emailSettings(db)).enabled,
    stripe_live:preflight.stripe.mode==="live"&&preflight.stripe.checkoutConfigured,
    kuaidi100_live:Boolean(preflight.kuaidi100.queryConfigured && preflight.kuaidi100.httpsCallbackConfigured),
    task_243_production_approval:false,
  };
  const missingGates=Object.entries(gates)
    .filter(([,ok])=>!ok)
    .map(([name])=>name);
  const allGatesSatisfied=missingGates.length===0;
  return {
    checked_at:new Date().toISOString(),
    gates,
    missing_gates:missingGates,
    all_gates_satisfied:allGatesSatisfied,
    effective_mode:effectiveLaunchMode(),
    in_flight_summary:{
      in_flight_orders:counts.in_flight_orders,
      in_flight_batches:counts.in_flight_batches,
      stored_items:counts.stored_items,
      open_disputes:counts.open_disputes,
      exhausted_jobs:counts.exhausted_jobs,
    },
    legal_entity:legalEntity,
    rehearsal_runs:registrations,
    rehearsal_coverage:{
      required_scenarios:REHEARSAL_SCENARIOS,
      completed_scenarios:[],
      missing_scenarios:REHEARSAL_SCENARIOS,
      reverified_count:0,
      registration_count:registrations.length,
      evidence_required:"TASK-240",
    },
    signoff,
    integrations:preflight,
  };
}

export function requireStagingSignoff(actor:Actor,target:unknown,...recordedModes:unknown[]) {
  role(actor,"super_admin");
  guard(
    target==="staging_only" && recordedModes.every(mode=>mode==="staging_only"),
    "LAUNCH_GATES_INCOMPLETE",
    "Production authorization requires a valid commercial approval and TASK-243 acceptance for the frozen candidate. The legacy sign-off stays in staging_only.",
    409
  );
}

export async function recordLaunchSignoff(
  db:DB,
  actor:Actor,
  input:{
    target_mode:"staging_only"|"production";
    rollback_contact:string;
    first_order_invite_enabled?:boolean;
    live_penny_test_ref?:string;
    notes:string;
  }
) {
  requireStagingSignoff(actor,input.target_mode);
  await lock(db,"launch:signoff");
  const readiness=await evaluateLaunchReadiness(db,actor);
  const effectiveMode=readiness.effective_mode;
  const signoff={
    target_mode:input.target_mode,
    effective_mode:effectiveMode,
    rollback_contact:input.rollback_contact.trim(),
    first_order_invite_enabled:Boolean(input.first_order_invite_enabled),
    live_penny_test_ref:input.live_penny_test_ref?.trim()||null,
    notes:input.notes.trim(),
    missing_gates_at_signoff:readiness.missing_gates,
    signed_by:actor.id,
    signed_at:new Date().toISOString(),
  };
  await db.query(
    `insert into app_config(key,value,updated_by,updated_at)
     values('launch.signoff',$1::jsonb,$2,now())
     on conflict(key) do update set value=excluded.value,updated_by=excluded.updated_by,updated_at=now()`,
    [JSON.stringify(signoff),actor.id]
  );
  await audit(db,actor,"record_launch_signoff","app_config",null,{
    code:effectiveMode,
    active:false,
    count:readiness.missing_gates.length,
  });
  return {
    signoff,
    effective_mode:effectiveMode,
    missing_gates:readiness.missing_gates,
    all_gates_satisfied:readiness.all_gates_satisfied,
  };
}

export const staffSchemas={
  address:z.object({
    address_zh:z.string().min(3).max(500),
    address_en:z.string().min(3).max(500),
    contact_name:z.string().min(1).max(100),
    contact_phone:z.string().min(5).max(30),
    is_default:z.boolean().optional(),
    region_id:z.string().uuid().optional(),
    warehouse_id:z.string().uuid().optional(),
  }),
  addressUpdate:z.object({
    is_default:z.boolean().optional(),
    active:z.boolean().optional(),
  }),
  businessCalendar:z.object({
    holidays:z.array(z.string().regex(/^\d{4}-\d{2}-\d{2}$/)).max(366),
    extra_workdays:z.array(z.string().regex(/^\d{4}-\d{2}-\d{2}$/)).max(366).optional(),
  }),
  termsCreate:z.object({
    kind:z.enum(["terms","privacy","restricted_items","report_notice"]),
    version:z.string().trim().min(1).max(60),
    content_md:z.string().trim().min(10).max(100_000),
    publish_now:z.boolean().optional(),
  }),
  staffRolesUpdate:z.object({
    roles:z.array(z.enum(["receiver","inspector","reviewer","warehouse_admin","support","super_admin","template_admin","finance"])).max(8),
    reason:z.string().trim().min(3).max(500),
  }),
  privacyRequest:z.object({
    kind:z.enum(["export","deletion","access_export","rectification","erasure_closure","consent_withdrawal"]),
    note:z.string().trim().max(1000).optional(),
    target_fields:z.array(z.string().trim().min(1).max(64)).max(20).optional(),
  }),
  recoveryDrill:z.object({
    environment:z.string().trim().max(100).optional(),
    backup_reference:z.string().trim().max(200).optional(),
    restored_to:z.string().datetime().optional(),
    note:z.string().trim().max(500).optional(),
    notes:z.string().trim().max(500).optional(),
    rpo_seconds:z.number().int().min(0).max(86400).optional(),
    rto_seconds:z.number().int().min(0).max(86400).optional(),
    revoked_session_ids:z.array(z.string().uuid()).max(500).optional(),
    closed_user_ids:z.array(z.string().uuid()).max(500).optional(),
    revoked_identity_ids:z.array(z.string().uuid()).max(500).optional(),
    suppressed_emails:z.array(z.string().email()).max(500).optional(),
    manifest_sha256:z.string().regex(/^[a-f0-9]{64}$/i).optional(),
    dump_sha256:z.string().regex(/^[a-f0-9]{64}$/i).optional(),
    environment_fingerprint:z.string().trim().min(1).max(120).optional(),
    restore_command_ref:z.string().trim().max(200).optional(),
  }),
  disposalSwitch:z.object({
    enabled:z.boolean(),
    legal_policy_ref:z.string().trim().max(300).optional(),
    legal_basis_version:z.string().trim().max(300).optional(),
    reason:z.string().trim().max(500).optional(),
  }),
  template:z.object({template_key:z.string().min(2).max(100),category_id:z.string().uuid(),service_type_id:z.string().uuid(),content:templateSchema,
    capability_ids:z.array(z.string().uuid()).min(1).max(20)}),
  capability:z.object({code:z.string().regex(/^[a-z0-9][a-z0-9_-]{1,63}$/),method:z.string().trim().min(2).max(200),
    approval:z.record(z.string(),z.unknown()).optional()}),
  capabilityRevoke:z.object({reason:z.string().trim().min(2).max(300)}),
  categoryCreate:z.object({slug:z.string().regex(/^[a-z0-9][a-z0-9_-]{1,63}$/),
    labels:z.object({en:z.string().trim().min(1).max(100),"zh-CN":z.string().trim().min(1).max(100)}),
    parent_id:z.string().uuid().optional()}),
  categoryStatus:z.object({status:z.enum(["PLANNED","ACTIVE","PAUSED","RESTRICTED","RETIRED"]),
    admission_snapshot:z.record(z.string(),z.unknown()).optional()}),
  skuPrice:z.object({rules:priceSchema}),
  offer:z.object({sku_code:z.string().regex(/^[a-z0-9][a-z0-9_-]{1,80}$/),category_id:z.string().uuid(),
    service_type_id:z.string().uuid(),template_version_id:z.string().uuid(),
    title:z.object({en:z.string().trim().min(1).max(120),"zh-CN":z.string().trim().min(1).max(100)}),
    enabled:z.boolean().optional(),rules:priceSchema.optional()}).strict(),
  referenceRelease:z.object({terms_version_id:z.string().uuid(),reason:z.string().trim().max(300).optional()}),
  rehearsalRun:z.object({
    scenario:z.enum(REHEARSAL_SCENARIOS),
    environment:z.enum(["staging","real_warehouse"]),
    order_ids:z.array(z.string().uuid()).max(100).optional(),
    package_ids:z.array(z.string().uuid()).max(100).optional(),
    shipment_ids:z.array(z.string().uuid()).max(100).optional(),
    media_count:z.number().int().min(0).max(10_000).optional(),
    carrier_codes:z.array(z.string().trim().min(1).max(40)).max(20).optional(),
    reverified:z.boolean().optional(),
    passed:z.boolean(),
    notes:z.string().trim().min(4).max(2000),
  }),
  legalEntity:z.object({
    entity_name:z.string().trim().min(2).max(200),
    entity_address:z.string().trim().min(5).max(500),
    br_number:z.string().trim().min(3).max(100),
    support_email:z.string().email().max(200),
  }),
  launchSignoff:z.object({
    target_mode:z.enum(["staging_only","production"]),
    rollback_contact:z.string().trim().min(3).max(200),
    first_order_invite_enabled:z.boolean().optional(),
    live_penny_test_ref:z.string().trim().max(200).optional(),
    notes:z.string().trim().min(4).max(2000),
  }),
};
