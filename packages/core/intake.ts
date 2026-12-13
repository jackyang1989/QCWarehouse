import type { DB } from "../db";
import { audit, code, event, guard, hash, isDemo, lock, one, organization, packageCode, resolveReceivingProfile, revision, role, uuid, type Actor } from "./common";
import { requireCustomerActive } from "./auth";
import { assertVideoParcelRoute } from "./commercial-video";
import { resolveScopedWarehouses } from "./label-templates";
import { matchesDeclaredVariant } from "./commerce-variants";
import { demoWarehouseAddressZh, usableWarehouseAddressSql } from "./demo-fixtures";
import { isPdfBytes, processImageBytes, validatePdfBytes } from "./media";
import { orderAcceptsSampleAssignmentSql, readyOrder, summarizeExpectedLines } from "./orders";
import { assertZonePurpose, requireSpace } from "./storage";
import { declaredItemTracking, inboundParcelOrders, inboundShortageConfirmed, orderAttributedParcelItems } from "./fulfillment-reads";
import { recordPostClosureEventInternal } from "./post-closure-events";

export function waybill(value:string) {
  const normalized=value.replace(/\s+/g,"").toUpperCase();
  guard(/^[A-Z0-9-]{5,64}$/.test(normalized),"TRACKING_INVALID","Enter the actual carrier tracking number.",422);
  return normalized;
}
export async function validCarrier(db:DB,carrier:string) {
  const normalized=carrier.trim().toLowerCase();
  await one(db,"select code from carriers where code=$1 and enabled",[normalized]);
  return normalized;
}
export async function advise(db:DB,actor:Actor,input:{tracking_no:string;address_id:string;carrier_code?:string;order_ids?:string[];late_comparison_order_id?:string}) {
  const org=organization(actor),tracking=waybill(input.tracking_no);
  await lock(db,"org:"+org);await lock(db,"waybill:"+tracking);
  const carrier=input.carrier_code ? await validCarrier(db,input.carrier_code) : null;
  const matches=await candidates(db,tracking,carrier??undefined);
  const match=matches[0];
  guard(matches.length<=1 && (!match || match.org_id===org && match.advice_id),
    "TRACKING_REVIEW_REQUIRED","This tracking number requires staff verification.");
  const prev=match?{id:match.advice_id,revision:match.advice_revision}:undefined;
  const orders=[...new Set(input.order_ids??[])];
  for(const order of orders) {
    await one(db,"select id from orders where id=$1 and org_id=$2",[order,org]);
    await assertVideoParcelRoute(db,order,org,input.address_id,prev?.id);
  }
  let lateScope:{id:string}|null=null;
  if(input.late_comparison_order_id) {
    guard(orders.length===1&&orders[0]===input.late_comparison_order_id,"LATE_SAMPLE_ORDER_REQUIRED","Select the original comparison order for the late sample.",422);
    lateScope=await one<{id:string}>(db,`select s.id from scope_revisions s join orders o on o.id=s.order_id
      where o.id=$1 and o.org_id=$2 and s.accepted_at is not null and s.proposed_snapshot->>'conversion'='three_to_two'`,[orders[0],org]);
    guard(!match?.package_id,"PARCEL_ALREADY_RECEIVED","Ask the warehouse to verify a late parcel that has already been received.",409);
  }
  let row=prev;
  if(!row) {
    const address=await one(db,`select * from warehouse_addresses where id=$1 and active and ${usableWarehouseAddressSql("$2","$3")}`,
      [input.address_id,isDemo(),demoWarehouseAddressZh]);
    row=await one(db,`insert into package_advices(user_id,org_id,address_id,address_snapshot) values($1,$2,$3,$4) returning id,revision`,[actor.id,org,address.id,address]);
    await db.query(`insert into tracking_records(org_id,direction,advice_id,carrier_code,tracking_norm,generation,transport_state,sync_state,next_query_at)
      values($1,'inbound',$2,$3,$4,1,'unknown',$5,now())`,[org,row.id,carrier,tracking,carrier?"pending":"needs_carrier"]);
    await audit(db,actor,"advise_parcel","package_advices",row.id);
  }
  for(const order of orders) await db.query("insert into advice_orders(advice_id,order_id,org_id) values($1,$2,$3) on conflict do nothing",[row.id,order,org]);
  if(lateScope&&!(await db.query(`select 1 from audit_events where entity_type='package_advices' and entity_id=$1
    and action='declare_late_comparison_parcel' and after->>'scope_revision_id'=$2`,[row.id,lateScope.id])).rowCount) {
    await audit(db,actor,"declare_late_comparison_parcel","package_advices",row.id,{scope_revision_id:lateScope.id});
  }
  return {id:row.id,revision:row.revision,state:"advised"};
}
export async function linkParcelToOrder(db:DB,actor:Actor,adviceId:string,input:{order_id:string}) {
  await requireCustomerActive(db,actor);
  const org=organization(actor);
  await lock(db,"org:"+org);
  const parcel=await one<{address_id:string}>(db,"select address_id from package_advices where id=$1 and org_id=$2",[adviceId,org]);
  const order=await one<{id:string;public_no:string;state:string}>(
    db,
    "select id,public_no,state from orders where id=$1 and org_id=$2",
    [input.order_id,org]
  );
  guard(
    ["draft","awaiting_payment","awaiting_samples","on_hold"].includes(order.state),
    "ORDER_NOT_ACCEPTING_PARCELS",
    "Parcels can only be linked to draft or awaiting orders."
  );
  await assertVideoParcelRoute(db,order.id,org,parcel.address_id,adviceId);
  await db.query(
    "insert into advice_orders(advice_id,order_id,org_id) values($1,$2,$3) on conflict do nothing",
    [adviceId,order.id,org]
  );
  await audit(db,actor,"link_parcel_order","package_advices",adviceId,{order_id:order.id,order_no:order.public_no});
  return {advice_id:adviceId,order_id:order.id,order_no:order.public_no,linked:true};
}
export async function candidates(db:DB,tracking:string,carrier?:string) {
  return (await db.query(`select t.id,t.org_id,t.advice_id,t.package_id,t.carrier_code,a.revision advice_revision,p.receiving_code
    from tracking_records t left join package_advices a on a.id=t.advice_id
    left join customer_receiving_profiles p on p.user_id=a.user_id where t.direction='inbound'
    and t.tracking_norm=$1 and t.closed_at is null and ($2::text is null or t.carrier_code is null or t.carrier_code=$2)`,[tracking,carrier??null])).rows;
}
export async function lookup(db:DB,actor:Actor,input:{tracking_no:string;carrier_code?:string}) {
  role(actor,"receiver","warehouse_admin");
  const carrier=input.carrier_code?.trim().toLowerCase()||undefined;
  const rows=await candidates(db,waybill(input.tracking_no),carrier);
  if(rows.length!==1) return {match_state:rows.length?"ambiguous":"unmatched",order_ids:[],candidate_count:rows.length};
  const t=rows[0];
  const order_ids=(await db.query("select order_id from advice_orders where advice_id=$1 order by order_id",[t.advice_id])).rows.map(x=>x.order_id);
  return {match_state:order_ids.length?"matched":t.org_id?"user_only":"unmatched",order_ids,
    ...(t.receiving_code?{receiving_code:t.receiving_code}:{}),...(t.advice_id?{advice_id:t.advice_id}:{}),...(t.package_id?{package_id:t.package_id}:{})};
}
export async function savePhoto(db:DB,actor:Actor,bytes:Buffer,kind:string) {
  const org=actor.kind==="customer"?organization(actor):null;
  if(org) guard(kind==="attachment","FORBIDDEN","Only claim documents can be uploaded.",403);
  else if(kind==="attachment") role(actor,"receiver","inspector","warehouse_admin","support","finance","super_admin");
  else if(kind==="label_photo") role(actor,"receiver","inspector","warehouse_admin","support","super_admin");
  else role(actor,"receiver","inspector","warehouse_admin","super_admin");
  guard(bytes.length>0 && bytes.length<=25_000_000,"FILE_INVALID","Upload a photo up to 25 MB.",422);
  const rawSha=hash(bytes);
  if(isPdfBytes(bytes)) {
    guard(kind==="attachment","FORBIDDEN","PDF files are only supported for attachments and purchase evidence.",422);
    validatePdfBytes(bytes);
    const id=uuid(), key="media/"+id;
    await db.query("insert into private_files(key,data,mime) values($1,$2,'application/pdf')",[key,bytes]);
    await db.query(`insert into media_assets(id,kind,object_key,thumb_key,mime,size_bytes,width,height,sha256,status,captured_at,uploaded_by,org_id)
      values($1,$2,$3,null,'application/pdf',$4,null,null,$5,'ready',null,$6,$7)`,[id,kind,key,bytes.length,rawSha,actor.id,org]);
    return {id,sha256:rawSha,processed_sha256:rawSha,mime:"application/pdf",width:null,height:null,size_bytes:bytes.length};
  }
  const {fullData,thumbData,width,height,capturedAt}=await processImageBytes(bytes);
  const id=uuid(), key="media/"+id, thumbKey="thumb/"+id;
  await db.query("insert into private_files(key,data,mime) values($1,$2,'image/jpeg'),($3,$4,'image/jpeg')",[key,fullData,thumbKey,thumbData]);
  await db.query(`insert into media_assets(id,kind,object_key,thumb_key,mime,size_bytes,width,height,sha256,status,captured_at,uploaded_by,org_id)
    values($1,$2,$3,$4,'image/jpeg',$5,$6,$7,$8,'ready',$9,$10,$11)`,[id,kind,key,thumbKey,fullData.length,width,height,hash(fullData),capturedAt,actor.id,org]);
  return {id,sha256:rawSha,processed_sha256:hash(fullData),width,height,size_bytes:fullData.length};
}
export async function attachEvidence(db:DB,actor:Actor,ids:string[],kind:string,scope:{org:string|null;package?:string;task?:string}) {
  guard(new Set(ids).size===ids.length && ids.length>0,"EVIDENCE_REQUIRED","Provide distinct supporting photos.",422);
  for(const id of [...ids].sort()) {
    const m=await one(db,"select * from media_assets where id=$1 and uploaded_by=$2 for update",[id,actor.id]);
    guard(m.status==="ready","MEDIA_NOT_READY","The referenced photo is not ready yet.",409);
    guard(m.kind===kind && (!m.org_id || m.org_id===scope.org) && (!m.package_id || m.package_id===scope.package) &&
      (!m.task_id || m.task_id===scope.task),"EVIDENCE_MISMATCH","The photo belongs to another operation.");
    await db.query("update media_assets set org_id=$2,package_id=coalesce($3,package_id),task_id=coalesce($4,task_id) where id=$1",
      [id,scope.org,scope.package??null,scope.task??null]);
  }
}
async function lateComparisonParcel(db:DB,adviceId:string,tracking:string) {
  return (await db.query<{order_id:string;org_id:string;scope_revision_id:string}>(`select ao.order_id,ao.org_id,s.id scope_revision_id
    from advice_orders ao join scope_revisions s on s.order_id=ao.order_id and s.accepted_at is not null
    join expected_items e on e.id::text=s.proposed_snapshot->>'dropped_expected_item_id' and not e.in_scope
    where ao.advice_id=$1 and s.proposed_snapshot->>'conversion'='three_to_two'
      and (${declaredItemTracking}=$2 or exists(select 1 from audit_events a where a.entity_type='package_advices'
        and a.entity_id=ao.advice_id and a.action='declare_late_comparison_parcel' and a.after->>'scope_revision_id'=s.id::text))
      and not exists(select 1 from advice_orders registered join order_lines line on line.order_id=registered.order_id
        join expected_items e on e.order_line_id=line.id and e.in_scope
        where registered.advice_id=ao.advice_id and ${declaredItemTracking}=$2)
    order by s.accepted_at desc,s.id limit 1`,[adviceId,tracking])).rows[0];
}

export async function checkIn(
  db:DB,
  actor:Actor,
  input:{
    tracking_no:string;
    carrier_code?:string;
    weight_g?:number;
    advice_id?:string;
    outer_media_ids:string[];
    outer_condition?:"intact"|"crushed"|"torn"|"wet";
    condition_note?:string;
    location_id?:string;
    warehouse_id?:string;
  }
) {
  role(actor,"receiver","warehouse_admin");
  const tracking=waybill(input.tracking_no);
  const carrier=input.carrier_code ? await validCarrier(db,input.carrier_code) : null;
  const outerCondition=input.outer_condition??"intact";
  const cleanNote=(input.condition_note??"").trim();
  if(outerCondition!=="intact") {
    guard(
      input.outer_media_ids.length>=2 || cleanNote.length>=4,
      "OUTER_CONDITION_EVIDENCE_REQUIRED",
      "Abnormal outer carton condition (crushed/torn/wet) requires at least 2 photos or a detailed condition note.",
      422
    );
  }
  const formattedConditionNote=outerCondition!=="intact" || cleanNote
    ?`[outer:${outerCondition}]${cleanNote?` ${cleanNote}`:""}`
    :null;
  const before=await candidates(db,tracking,carrier??undefined);
  if(before.length===1 && before[0].org_id) await lock(db,"org:"+before[0].org_id);
  await lock(db,"waybill:"+tracking);
  const rows=await candidates(db,tracking,carrier??undefined);
  guard(rows.length<=1,"TRACKING_REVIEW_REQUIRED","More than one parcel matches. Verify the carrier.");
  const t=rows[0];
  guard(!input.advice_id || t?.advice_id===input.advice_id,"TRACKING_REVIEW_REQUIRED","The selected advice does not match the tracking number.");
  if(t?.package_id) {
    const {id,state,revision:current,warehouse_id,location_id}=await one<IntakeParcel & {
      id:string;state:string;revision:number
    }>(db,"select id,state,revision,warehouse_id,location_id from packages where id=$1",[t.package_id]);
    await assertIntakeParcelAccess(db,actor,{warehouse_id,location_id});
    return {id,state,revision:current};
  }
  guard(t?.org_id||cleanNote.length>=4,"UNMATCHED_PARCEL_NOTE_REQUIRED",
    "Describe the unmatched parcel before placing it in the verification area (at least 4 characters).",422);
  const late=t?.org_id&&t.advice_id?await lateComparisonParcel(db,t.advice_id,tracking):null;
  const cancelledOrderOnly=t?.org_id&&t.advice_id&&!late
    ?(await db.query<{id:string;org_id:string;public_no:string}>(
      `select o.id,o.org_id,o.public_no
       from advice_orders ao join orders o on o.id=ao.order_id
       where ao.advice_id=$1
         and o.state='cancelled'
         and not exists (
           select 1 from advice_orders ao2 join orders o2 on o2.id=ao2.order_id
           where ao2.advice_id=$1 and o2.state<>'cancelled'
         )
       order by o.created_at asc limit 1`,
      [t.advice_id]
    )).rows[0]??null
    :null;
  const quarantinedArrival=Boolean(late || cancelledOrderOnly);
  const declared=!input.warehouse_id && t?.advice_id ? (await db.query<{warehouse_id:string|null}>(
    `select address_snapshot->>'warehouse_id' as warehouse_id from package_advices
     where id=$1 and org_id=$2`,[t.advice_id,t.org_id])).rows[0]?.warehouse_id : null;
  guard(!declared || /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(declared),
    "WAREHOUSE_LOCATION_REQUIRED","Verify the receiving warehouse for this parcel.",422);
  const scope=await resolveScopedWarehouses(db,actor);
  const declaredWarehouse=input.warehouse_id ?? declared ?? null;
  if(declaredWarehouse) checkIntakeScope(scope,declaredWarehouse);
  const expectedWarehouse=declaredWarehouse ??
    (!input.location_id && scope?.length===1 ? scope[0]! : null);
  guard(expectedWarehouse || input.location_id || scope===null,
    "WAREHOUSE_LOCATION_REQUIRED","Select your receiving warehouse or workstation before check-in.",422);

  let targetLocId:string|null=null;
  if(quarantinedArrival) {
    const {rows:[bin]}=await db.query<{id:string;warehouse_id:string|null}>(`
      select id,warehouse_id from storage_locations where active and zone='quarantine'
        and (id=$1::uuid or ($1 is null and warehouse_id is not distinct from $2::uuid))
      order by code,id limit 1 for share`,[input.location_id??null,expectedWarehouse]);
    guard(bin,"QUARANTINE_LOCATION_REQUIRED","Select an active quarantine bin in the receiving warehouse.",422);
    targetLocId=bin.id;
  } else if(input.location_id) {
    await assertZonePurpose(db,input.location_id,{hasOwner:Boolean(t?.org_id),quarantined:false});
    targetLocId=input.location_id;
  } else {
    const loc=(await db.query<{id:string}>(`
      select id from storage_locations where zone=$2 and active
        and ($1::uuid is null or warehouse_id=$1)
      order by code,id limit 1`,[expectedWarehouse,t?.org_id?"receiving":"unmatched"])).rows[0];
    targetLocId=loc?.id??null;
  }
  // An unknown arrival can be recorded as unmatched in the explicitly
  // authorized warehouse before a bin is assigned. Never borrow another
  // warehouse's bin or represent it as placed. Quarantines require a bin.
  guard(targetLocId || !expectedWarehouse || (!t?.org_id && !quarantinedArrival),
    "WAREHOUSE_LOCATION_REQUIRED","Verify an active intake bin in the receiving warehouse.",422);
  const resolvedWarehouseId=await lockIntakeLocations(db,scope,{
    warehouse_id:expectedWarehouse,location_id:targetLocId,
  },[]);
  let pkg: { id: string; state: string; revision: number } | undefined;
  for (let attempt = 0; attempt < 10; attempt++) {
    const inserted = await db.query<{ id: string; state: string; revision: number }>(
      `insert into packages(code,org_id,advice_id,received_by,received_at,received_quantity,weight_g,state,location_id,condition_note,warehouse_id,unpack_status,outer_condition,weight_purpose)
       values($1,$2,$3,$4,now(),0,$5,$6,$7,$8,$9,$10,$11,'logistics_receiving')
       on conflict (code) do nothing
       returning id,state,revision`,
      [
        packageCode(attempt >= 5 ? 6 : 5),
        t?.org_id??null,
        t?.advice_id??null,
        actor.id,
        input.weight_g??null,
        quarantinedArrival?"quarantined":t?.org_id?"checked_in":"unmatched",
        targetLocId,
        formattedConditionNote,
        resolvedWarehouseId,
        quarantinedArrival?"quarantined":"pending",
        outerCondition,
      ],
    );
    if (inserted.rows[0]) {
      pkg = inserted.rows[0];
      break;
    }
  }
  guard(pkg, "PACKAGE_CODE_EXHAUSTED", "Could not allocate a unique package code. Try again.", 503);
  if(targetLocId) {
    await db.query("insert into storage_events(package_id,to_location_id,action,operator_id) values($1,$2,$3,$4)",
      [pkg.id,targetLocId,quarantinedArrival?"quarantine":t?.org_id?"intake_receiving":"intake_unmatched",actor.id]);
  }
  await attachEvidence(db,actor,input.outer_media_ids,"intake_outer",{org:t?.org_id??null,package:pkg.id});
  if(t) await db.query(`update tracking_records set package_id=$2,carrier_code=coalesce(carrier_code,$3),
    sync_state=case when sync_state='needs_carrier' and $3::text is not null then 'pending' else sync_state end,
    revision=revision+1 where id=$1`,[t.id,pkg.id,carrier]);
  else await db.query(`insert into tracking_records(direction,package_id,carrier_code,tracking_norm,generation,transport_state,sync_state,next_query_at)
    values('inbound',$1,$2,$3,1,'unknown',case when $2::text is null then 'needs_carrier' else 'pending' end,now())`,[pkg.id,carrier,tracking]);
  if(!t?.org_id) {
    const unmTicketId=uuid();
    await db.query(`insert into tickets(id,public_no,org_id,category,subject,details)
      values($1,$2,null,'identity_unclear',$3,$4)`,
      [unmTicketId,code("UNM-"),"Unmatched inbound parcel: "+tracking,{tracking_no:tracking,carrier_code:carrier,package_id:pkg.id,outer_condition:outerCondition}]);
    await db.query(
      `insert into receiving_exceptions(org_id,warehouse_id,package_id,exception_type,scope_level,status,observed_summary,evidence_media_ids,ticket_id,created_by)
       values(null,$1,$2,'unmatched_parcel','parcel_level','open',$3,$4,$5,$6)`,
      [
        resolvedWarehouseId,
        pkg.id,
        cleanNote || `Unmatched inbound parcel: ${tracking}`,
        input.outer_media_ids,
        unmTicketId,
        actor.id,
      ],
    );
  }
  if(outerCondition!=="intact") {
    await db.query(
      `insert into receiving_exceptions(org_id,warehouse_id,package_id,exception_type,scope_level,status,observed_summary,evidence_media_ids,created_by)
       values($1,$2,$3,'damaged_outer','parcel_level','open',$4,$5,$6)`,
      [
        t?.org_id??null,
        resolvedWarehouseId,
        pkg.id,
        formattedConditionNote ?? `Outer carton condition: ${outerCondition}`,
        input.outer_media_ids,
        actor.id,
      ],
    );
  }
  if(late) {
    const ticketId=uuid();
    await db.query(`insert into tickets(id,public_no,org_id,order_id,category,state,subject,details)
      values($1,$2,$3,$4,'receipt_mismatch','waiting_customer','Late parcel needs verification',$5)`,
    [ticketId,code("C-"),late.org_id,late.order_id,{package_id:pkg.id,tracking_no:tracking,late_comparison_parcel:true,scope_revision_id:late.scope_revision_id}]);
    await db.query(`insert into ticket_events(id,ticket_id,actor_type,kind,body) values($1,$2,'system','message',$3)`,
      [uuid(),ticketId,`The warehouse has set aside seller parcel ${tracking} for verification. Please reply if the tracking number differs from your shipment. Your original inspection scope stays the same.`]);
    await event(db,"ticket.reply",{ticket_id:ticketId,org_id:late.org_id});
    await audit(db,actor,"late_comparison_parcel_held","packages",pkg.id,{ticket_id:ticketId,order_id:late.order_id});
  }
  if(cancelledOrderOnly) {
    const cancelLateTicketId=uuid();
    await db.query(
      `insert into tickets(id,public_no,org_id,order_id,category,state,subject,details)
       values($1,$2,$3,$4,'receipt_mismatch','waiting_customer','Late parcel arrived for cancelled order',$5)`,
      [cancelLateTicketId,code("C-"),cancelledOrderOnly.org_id,cancelledOrderOnly.id,
        {package_id:pkg.id,tracking_no:tracking,late_parcel_after_cancel:true}],
    );
    await db.query(
      `insert into receiving_exceptions(org_id,warehouse_id,package_id,order_id,exception_type,scope_level,status,observed_summary,evidence_media_ids,ticket_id,created_by)
       values($1,$2,$3,$4,'unmatched_parcel','parcel_level','quarantined',$5,$6,$7,$8)`,
      [cancelledOrderOnly.org_id,resolvedWarehouseId,pkg.id,cancelledOrderOnly.id,
        `Late parcel '${tracking}' arrived after order ${cancelledOrderOnly.public_no} was cancelled; isolated in quarantine.`,
        input.outer_media_ids,cancelLateTicketId,actor.id],
    );
    await recordPostClosureEventInternal(db,{
      orderId:cancelledOrderOnly.id,
      orgId:cancelledOrderOnly.org_id,
      eventKind:"late_parcel_after_cancel",
      affectedDimensions:["physical_custody","after_sales"],
      sourceEntityType:"package",
      sourceEntityId:pkg.id,
      reopenedScope:"custody_and_after_sales",
      summary:`Late parcel '${tracking}' arrived after order cancellation and was placed in quarantine without restarting inspection tasks.`,
      actorId:actor.id,
    });
    await audit(db,actor,"late_parcel_after_cancel_quarantined","packages",pkg.id,{
      order_id:cancelledOrderOnly.id,ticket_id:cancelLateTicketId,tracking_no:tracking,
    });
  }
  await audit(db,actor,"physical_check_in","packages",pkg.id,{outer_condition:outerCondition,condition_note:formattedConditionNote,location_id:targetLocId});
  await event(db,"package.received",{package_id:pkg.id});
  return pkg;
}

type IntakeParcel = { warehouse_id:string|null; location_id:string|null };

// The 050 migration backfilled a parcel warehouse only when the original
// bin was attributable. A new destination cannot prove an unknown source.
function checkIntakeScope(scope:string[]|null, warehouseId:string|null) {
  guard(scope===null || (warehouseId && scope.includes(warehouseId)),
    "WAREHOUSE_SCOPE_DENIED","Verify the parcel and bin in your authorized warehouse.",403);
}

// Existing route roles still apply (the read-only desk also permits support).
// Return internal scope only; never include it in customer or staff DTOs.
export async function assertIntakeParcelAccess(db:DB,actor:Actor,parcel:IntakeParcel) {
  guard(actor.kind==="staff","FORBIDDEN","This action requires staff permission.",403);
  const scope=await resolveScopedWarehouses(db,actor);
  if(parcel.warehouse_id) checkIntakeScope(scope,parcel.warehouse_id);
  const bin=parcel.location_id ? await one<{warehouse_id:string|null}>(db,
    "select warehouse_id from storage_locations where id=$1",[parcel.location_id]) : null;
  const warehouseId=parcel.warehouse_id ?? bin?.warehouse_id ?? null;
  checkIntakeScope(scope,warehouseId);
  if(bin?.warehouse_id) checkIntakeScope(scope,bin.warehouse_id);
  guard(!bin?.warehouse_id || bin.warehouse_id===warehouseId,"WAREHOUSE_LOCATION_MISMATCH",
    "The parcel and its current bin belong to different warehouses.",422);
  return {scope,warehouseId};
}

export async function lockIntakeLocations(
  db:DB, scope:string[]|null, parcel:IntakeParcel, destinations:string[],
) {
  if(parcel.warehouse_id) checkIntakeScope(scope,parcel.warehouse_id);
  // Lock the whole set in storage order before capacity checks. Do not allow
  // a route that spans two warehouses, even for an operator assigned to both.
  const ids=new Set(destinations.map(id=>id.toLowerCase()));
  if(parcel.location_id) ids.add(parcel.location_id);
  const {rows}=await db.query<{id:string;warehouse_id:string|null}>(`
    select id,warehouse_id from storage_locations where id=any($1::uuid[]) order by id for update`,[[...ids]]);
  guard(rows.length===ids.size,"NOT_FOUND","Storage location not found.",404);
  const warehouses=new Map(rows.map(row=>[row.id,row.warehouse_id]));
  const source=parcel.warehouse_id ?? (parcel.location_id && warehouses.get(parcel.location_id)) ?? null;
  checkIntakeScope(scope,source);
  for(const row of rows) if(row.warehouse_id) checkIntakeScope(scope,row.warehouse_id);
  for(const id of destinations) checkIntakeScope(scope,warehouses.get(id.toLowerCase())??null);
  const identified=new Set([source,...warehouses.values()].filter(Boolean));
  guard(identified.size<=1,"WAREHOUSE_LOCATION_MISMATCH",
    "Target storage bin does not belong to the parcel's warehouse.",422);
  return source;
}

// A late-parcel ticket by itself is not a release. Tie it to the accepted
// three-to-two change, the excluded position and this exact inbound parcel.
const lateUnpackFacts = `
  select k.id ticket_id,
    case when actual.foreign_item or actual.units<>coalesce(p.received_quantity,0) then null
         when actual.units>0 then 'in_progress' else 'pending' end as progress
  from packages p
  join advice_orders ao on ao.advice_id=p.advice_id and ao.org_id=p.org_id
  join tickets k on k.org_id=p.org_id and k.order_id=ao.order_id
    and k.category='receipt_mismatch' and k.details->>'late_comparison_parcel'='true'
    and k.details->>'package_id'=p.id::text
  join scope_revisions s on s.id::text=k.details->>'scope_revision_id' and s.order_id=k.order_id
    and s.accepted_by is not null and s.accepted_at is not null and s.proposed_snapshot->>'conversion'='three_to_two'
  join order_lines l on l.order_id=s.order_id and l.org_id=p.org_id and l.id::text=s.proposed_snapshot->>'order_line_id'
  join expected_items e on e.id::text=s.proposed_snapshot->>'dropped_expected_item_id'
    and e.order_line_id=l.id and not e.in_scope
  cross join lateral (
    select count(*) filter (where w.parent_item_id is null) units,
      bool_or(w.org_id is distinct from p.org_id) foreign_item
    from warehouse_items w where w.package_id=p.id
  ) actual
  where p.id=$1 and p.unpack_status='quarantined'
    and exists(select 1 from tracking_records tr
      where tr.package_id=p.id and tr.org_id=p.org_id and tr.advice_id=p.advice_id
        and tr.direction='inbound' and tr.tracking_norm=k.details->>'tracking_no')
    and exists(select 1 from audit_events held
      where held.action='late_comparison_parcel_held' and held.entity_type='packages' and held.entity_id=p.id
        and held.after->>'ticket_id'=k.id::text and held.after->>'order_id'=k.order_id::text)
    and not exists(select 1 from audit_events hold
      where hold.entity_type='packages' and hold.entity_id=p.id and hold.action='quarantine_package')`;

type LateUnpackFacts = {ticket_id:string;progress:"pending"|"in_progress"|null};

// Read-only compatibility for pre-fix reviews. This is neither authorization
// nor proof of completed unpacking. Commands must first scope and lock the
// parcel and only persist progress resulting from a real warehouse action.
export async function verifiedLateUnpackStatus(db:DB,packageId:string):Promise<"pending"|"in_progress"|null> {
  const {rows}=await db.query<LateUnpackFacts>(`${lateUnpackFacts}
    and p.state='checked_in' and exists(
      select 1 from audit_events v
      join storage_events se on se.package_id=p.id and se.action='late_parcel_review'
        and se.operator_id=v.actor_id and se.created_at=v.at and se.to_location_id=p.location_id
      join storage_locations src on src.id=se.from_location_id and src.zone='quarantine'
      join storage_locations dest on dest.id=se.to_location_id and dest.zone='receiving'
      where v.action='late_comparison_parcel_verified' and v.entity_type='packages'
        and v.entity_id=p.id and v.actor_type='staff' and v.after->>'ticket_id'=k.id::text
        and length(trim(v.after->>'reason'))>=4
        and case when pg_input_is_valid(k.details->>'warehouse_verified_at','timestamptz')
          then (k.details->>'warehouse_verified_at')::timestamptz=v.at else false end
        and (src.warehouse_id is null or src.warehouse_id=coalesce(p.warehouse_id,dest.warehouse_id,src.warehouse_id))
        and (dest.warehouse_id is null or dest.warehouse_id=coalesce(p.warehouse_id,src.warehouse_id,dest.warehouse_id))
    )`,[packageId]);
  return rows.length===1 ? rows[0]!.progress : null;
}

export async function reviewLateComparisonParcel(db:DB,actor:Actor,packageId:string,input:{revision:number;reason:string}) {
  role(actor,"receiver","warehouse_admin");
  const {org_id}=await one<{org_id:string|null}>(db,"select org_id from packages where id=$1",[packageId]);
  guard(org_id,"NOT_FOUND","Late parcel review not found.",404);
  await lock(db,"org:"+org_id);
  const parcel=await one<IntakeParcel & {revision:number;state:string}>(db,
    "select revision,state,warehouse_id,location_id from packages where id=$1 and org_id=$2 for update",[packageId,org_id]);
  const {scope}=await assertIntakeParcelAccess(db,actor,parcel);
  revision(parcel.revision,input.revision);
  const {rows}=await db.query<LateUnpackFacts>(`${lateUnpackFacts}
    and p.org_id=$2 and p.state='quarantined' and not (k.details ? 'warehouse_verified_at')
    for update of k`,[packageId,org_id]);
  const facts=rows[0];
  guard(rows.length===1 && facts?.progress,"PACKAGE_QUARANTINED",
    "Verify the accepted late sample and resolve any separate warehouse quarantine before release.");
  const ticket={id:facts.ticket_id};
  const receiving=await one<{id:string}>(db,`select r.id from storage_locations r
    where r.zone='receiving' and r.active and r.warehouse_id is not distinct from
      coalesce($1::uuid,(select warehouse_id from storage_locations where id=$2))
    order by r.code,r.id limit 1`,[parcel.warehouse_id,parcel.location_id]);
  const warehouseId=await lockIntakeLocations(db,scope,parcel,[receiving.id]);
  const bins=await db.query(`select 1 from storage_locations src,storage_locations dst
    where src.id=$1 and src.zone='quarantine' and dst.id=$2 and dst.active and dst.zone='receiving'
    and dst.warehouse_id is not distinct from $3::uuid`,[parcel.location_id,receiving.id,warehouseId]);
  guard(bins.rowCount,"WAREHOUSE_LOCATION_MISMATCH","Verify this warehouse's quarantine and receiving bins.",422);
  await db.query(`update packages set state='checked_in',unpack_status=$3,location_id=$2,revision=revision+1
    where id=$1`,[packageId,receiving.id,facts.progress]);
  await db.query("insert into storage_events(package_id,from_location_id,to_location_id,action,operator_id) values($1,$2,$3,'late_parcel_review',$4)",
    [packageId,parcel.location_id,receiving.id,actor.id]);
  await db.query(`update tickets set state=case when state='waiting_internal' then state else 'resolved' end,
    resolved_at=case when state='waiting_internal' then null else now() end,revision=revision+1,
    details=details||jsonb_build_object('warehouse_verified_at',now()) where id=$1`,[ticket.id]);
  await db.query(`insert into ticket_events(id,ticket_id,actor_type,kind,body) values($1,$2,'system','message',$3)`,
    [uuid(),ticket.id,"The warehouse verified the late parcel. After it is unpacked, you can review the items in Warehouse Items and request handling separately from the original inspection."]);
  await event(db,"ticket.reply",{ticket_id:ticket.id,org_id,dedupe_key:`late-parcel-verified:${ticket.id}`});
  await audit(db,actor,"late_comparison_parcel_verified","packages",packageId,{ticket_id:ticket.id,reason:input.reason});
  return {id:packageId,state:"checked_in",revision:parcel.revision+1};
}
export async function intakeItems(db:DB,actor:Actor,id:string,input:{revision:number;items:{code:string;location_id:string;component_of?:string}[]}) {
  role(actor,"receiver","warehouse_admin");
  const initial=await one(db,"select org_id from packages where id=$1",[id]);
  if(initial.org_id) await lock(db,"org:"+initial.org_id);
  const pkg=await one<IntakeParcel & {org_id:string|null;revision:number;state:string;unpack_status:string}>(db,
    "select * from packages where id=$1 for update",[id]);
  const {scope}=await assertIntakeParcelAccess(db,actor,pkg);
  revision(pkg.revision,input.revision);
  guard(pkg.state!=="quarantined" &&
    (pkg.unpack_status!=="quarantined" || await verifiedLateUnpackStatus(db,id)),
    "PACKAGE_QUARANTINED","Quarantined parcels cannot be unpacked into regular inventory.");
  guard(pkg.unpack_status!=="contents_mapped","UNPACK_ALREADY_COMPLETED",
    "This parcel has already been counted. Review the recorded contents before correcting stock.",409);
  const seenNormalized=new Set<string>();
  const counts=new Map<string,number>();
  for(const item of input.items) {
    const target=item.location_id.toLowerCase();
    counts.set(target,(counts.get(target)??0)+1);
    const trimmedCode=item.code.trim();
    const normalizedCode=trimmedCode.toUpperCase();
    const stripped=normalizedCode.replace(/-/g,"");
    guard(/^(?:(?:S|DSP)\d{5,8}|(?:S|DSP)-[A-Z0-9]{5,8})$/.test(normalizedCode),
      "SAMPLE_CODE_INVALID","Use a numeric sample code such as S39204 or a previously printed label with a hyphen.",422);
    guard(!seenNormalized.has(stripped),"SAMPLE_CODE_DUPLICATE",`Duplicate sample code ${normalizedCode} in unpack request.`,422);
    seenNormalized.add(stripped);
    item.code=normalizedCode;
  }
  for(const normalized of [...seenNormalized].sort())await lock(db,"sample-code:"+normalized);
  await lockIntakeLocations(db,scope,pkg,[...counts.keys()]);
  const existingCode=(await db.query<{code:string}>("select code from warehouse_items where replace(upper(code),'-','')=any($1::text[]) limit 1",[[...seenNormalized]])).rows[0];
  guard(!existingCode,"SAMPLE_CODE_ALREADY_EXISTS",`Sample code ${existingCode?.code} has already been issued and cannot be reused.`,409);
  for(const locId of [...counts.keys()].sort()) {
    await assertZonePurpose(db,locId,{hasOwner:Boolean(pkg.org_id),quarantined:false,allowReferenceZone:true});
    await requireSpace(db,locId,counts.get(locId)!);
  }
  const batchId=uuid();
  const ids=[];
  for(const item of input.items) {
    if(item.component_of) {
      const parent=await one<{id:string;parent_item_id:string|null}>(db,"select id,parent_item_id from warehouse_items where id=$1 and package_id=$2",[item.component_of,id]);
      guard(!parent.parent_item_id,"COMPONENT_NESTING_INVALID","Components must attach to a top-level item in the same package.",422);
    }
    const row=await one<{id:string}>(db,`insert into warehouse_items(code,org_id,package_id,parent_item_id,intake_batch_id,
      identity_state,condition_state,custody_state,location_id,received_at,item_kind,commission_state)
      values($1,$2,$3,$4,$5,'pending','unchecked','received',$6,now(),$7,$8) returning id`,
      [
        item.code,
        pkg.org_id,
        id,
        item.component_of??null,
        batchId,
        item.location_id,
        item.component_of?"set_component":"physical_unit",
        pkg.org_id?"uncommissioned":"unmatched_isolated",
      ]);
    ids.push(row.id);
    await db.query(`insert into storage_events(item_id,to_location_id,action,operator_id) values($1,$2,'intake',$3)`,[row.id,item.location_id,actor.id]);
  }
  await db.query(
    `update packages
     set revision=revision+1,
         received_quantity=received_quantity+$2,
         unpack_status=case when unpack_status in ('pending','quarantined') then 'in_progress' else unpack_status end
     where id=$1`,
    [id,input.items.filter(x=>!x.component_of).length]
  );
  await audit(db,actor,"intake_items","packages",id,{count:ids.length,intake_batch_id:batchId});
  return {item_ids:ids,revision:pkg.revision+1};
}

// Match only current receiving cases for the actual main unit or its components.
export async function receivingReviewItemIds(db:DB,mainItemIds:string[],packageId?:string):Promise<Set<string>> {
  if(!mainItemIds.length)return new Set();
  const found=await db.query<{id:string}>(`
    SELECT main.id FROM warehouse_items main
    WHERE main.id=ANY($1::uuid[]) AND ($2::uuid IS NULL OR main.package_id=$2)
      AND EXISTS (SELECT 1 FROM receiving_exceptions re
        WHERE re.package_id=main.package_id AND re.org_id IS NOT DISTINCT FROM main.org_id
          AND re.status IN ('open','waiting_customer','quarantined')
          AND (EXISTS (
            SELECT 1 FROM warehouse_items w WHERE w.package_id=re.package_id AND w.id=re.item_id
              AND (w.id=main.id OR w.parent_item_id=main.id))
            OR (re.exception_type IN ('wrong_item','overage_uncommissioned') AND EXISTS (
              SELECT 1 FROM identification_batches b
              JOIN audit_events ae ON ae.entity_type='packages' AND ae.entity_id=b.package_id
                AND ae.after->>'batch_id'=b.id::text AND ae.after->>'exception_id'=re.id::text
              WHERE b.package_id=re.package_id AND b.org_id=re.org_id AND main.id=ANY(b.item_ids)
                AND ((re.exception_type='wrong_item' AND b.batch_mode='wrong_item_exception'
                        AND ae.action='identify_wrong_item_exception')
                  OR (re.exception_type='overage_uncommissioned' AND b.batch_mode='uncommissioned_extra'
                        AND ae.action='identify_uncommissioned_extra')))))
      )
  `,[mainItemIds,packageId??null]);
  return new Set(found.rows.map(row=>row.id));
}

// Assignment and sampling writes hold the organization's receiving lock first.
export async function assertReceivingAssignmentReview(db:DB,packageId:string,mainItemIds:string[]) {
  guard(!(await receivingReviewItemIds(db,mainItemIds,packageId)).size,"RECEIVING_EXCEPTION_REVIEW_REQUIRED",
    "Resolve the affected item's receiving exception before changing its assignment.",409);
}

export async function assign(db:DB,actor:Actor,itemId:string,input:{
  revision:number;
  order_line_id:string;
  expected_item_id:string;
  evidence_ids:string[];
  force_tracking_mismatch?:boolean;
  force_size_mismatch?:boolean;
  override_reason?:string;
}) {
  role(actor,"receiver","warehouse_admin");
  const line=await one(db,"select * from order_lines where id=$1",[input.order_line_id]);
  await lock(db,"org:"+line.org_id);
  const order=await one(db,`select (${orderAcceptsSampleAssignmentSql}) accepts_assignment from orders o where id=$1 for update`,[line.order_id]);
  const item=await one(db,"select * from warehouse_items where id=$1 and org_id=$2 for update",[itemId,line.org_id]);
  revision(item.revision,input.revision);
  guard(item.identity_state!=="quarantined" && item.condition_state!=="restricted",
    "ITEM_QUARANTINED","Quarantined or restricted items cannot be assigned to an inspection order.");
  guard(order.accepts_assignment && !item.parent_item_id && ["received","stored"].includes(item.custody_state),
    "ASSIGNMENT_UNAVAILABLE","This item or order is not ready for assignment.");
  if(item.package_id) await assertReceivingAssignmentReview(db,item.package_id,[item.id]);
  const exp=await one<{id:string;declared_fields:Record<string,unknown>|null}>(
    db,
    "select id,declared_fields from expected_items where id=$1 and order_line_id=$2 and in_scope",
    [input.expected_item_id,line.id]
  );
  guard(!(await db.query("select 1 from disposition_requests where item_id=$1 and state not in ('completed','cancelled')",[itemId])).rowCount,
    "ITEM_RESERVED","Item has an active disposition.");
  const pkgTrackRow=item.package_id
    ?(await db.query<{tracking_norm:string}>("select tracking_norm from tracking_records where package_id=$1 and direction='inbound' order by generation desc limit 1",[item.package_id])).rows[0]
    :undefined;
  const actualTrack=pkgTrackRow?.tracking_norm?waybill(pkgTrackRow.tracking_norm):"";
  const df=(exp.declared_fields??{}) as Record<string,unknown>;
  guard(matchesDeclaredVariant(df,item.actual_attributes),"EXPECTED_VARIANT_MISMATCH",
    "The observed item does not match the declared variant at this position.",409);
  const rawDeclaredTrack=String(df.declared_tracking_no??df.tracking_no??df.waybill??df.source_tracking_no??"").trim();
  const declaredTrack=rawDeclaredTrack?waybill(rawDeclaredTrack):"";
  const orderAdvisedTracks=(await db.query<{tracking_norm:string}>(
    `select distinct tr.tracking_norm
     from advice_orders ao
     join tracking_records tr on tr.advice_id=ao.advice_id and tr.direction='inbound' and tr.closed_at is null
     where ao.order_id=$1`,
    [order.id]
  )).rows.map(r=>waybill(r.tracking_norm));
  const hasItemMismatch=Boolean(declaredTrack && actualTrack && declaredTrack!==actualTrack);
  const hasOrderAdviceMismatch=Boolean(!declaredTrack && actualTrack && orderAdvisedTracks.length>0 && !orderAdvisedTracks.includes(actualTrack));
  let trackingMismatchOverridden=false;
  if(hasItemMismatch || hasOrderAdviceMismatch) {
    const expectedDisplay=declaredTrack || orderAdvisedTracks.join(", ");
    const cleanReason=input.override_reason?.trim()??"";
    guard(
      input.force_tracking_mismatch===true && cleanReason.length>=4 && input.evidence_ids.length>=1,
      "TRACKING_MISMATCH_CONFIRMATION_REQUIRED",
      `Physical parcel tracking (${actualTrack}) does not match declared order/item tracking (${expectedDisplay}). Controlled override requires force_tracking_mismatch=true, override_reason (>=4 chars), and photo evidence.`,
      409
    );
    trackingMismatchOverridden=true;
  }
  await attachEvidence(db,actor,input.evidence_ids,"label_photo",{org:line.org_id,package:item.package_id});
  const result=await one<{id:string}>(db,`insert into order_line_item_links(org_id,order_line_id,expected_item_id,item_id,linked_at)
    values($1,$2,$3,$4,now()) returning id`,[line.org_id,line.id,input.expected_item_id,itemId]);
  await db.query(
    `update warehouse_items
     set identity_state='identified',
         custody_state='stored',
         commission_state='assigned_to_order',
         identified_at=now(),
         identified_by=$2,
         revision=revision+1
     where id=$1`,
    [itemId,actor.id]
  );
  await audit(db,actor,"assign_item","warehouse_items",itemId,{
    assignment_id:result.id,
    ...(trackingMismatchOverridden?{
      tracking_mismatch_override:true,
      declared_tracking_no:declaredTrack||orderAdvisedTracks.join(","),
      actual_tracking_no:actualTrack,
      override_reason:input.override_reason!.trim(),
    }:{}),
  });
  await readyOrder(db,line.order_id);
  return {assignment_id:result.id,revision:item.revision+1};
}
export async function unassignItem(db:DB,actor:Actor,itemId:string,input:{revision:number;reason:string}) {
  role(actor,"receiver","warehouse_admin");
  const initial=await one<{org_id:string|null}>(db,"select org_id from warehouse_items where id=$1",[itemId]);
  guard(initial.org_id,"ASSIGNMENT_UNAVAILABLE","This item has no verified organization.");
  await lock(db,"org:"+initial.org_id);
  const item=await one(db,"select * from warehouse_items where id=$1 and org_id=$2 for update",[itemId,initial.org_id]);
  revision(item.revision,input.revision);
  const link=await one<{id:string;order_line_id:string;expected_item_id:string}>(
    db,
    "select id,order_line_id,expected_item_id from order_line_item_links where item_id=$1 and unlinked_at is null for update",
    [itemId]
  );
  const line=await one<{order_id:string}>(db,"select order_id from order_lines where id=$1",[link.order_line_id]);
  const order=await one<{id:string;state:string}>(db,"select id,state from orders where id=$1 for update",[line.order_id]);
  guard(order.state==="awaiting_samples","UNASSIGN_UNAVAILABLE","Items can only be unlinked before the order enters the inspection queue.");
  await db.query("update order_line_item_links set unlinked_at=now(),reason=$2 where id=$1",[link.id,input.reason.trim()]);
  await db.query(
    `update warehouse_items
     set identity_state='pending',
         commission_state='uncommissioned',
         service_group_id=null,
         identified_at=null,
         identified_by=null,
         label_readback_required=false,
         label_readback_verified_at=null,
         label_readback_verified_by=null,
         label_readback_job_id=null,
         revision=revision+1
     where id=$1`,
    [itemId]
  );
  await audit(db,actor,"unassign_item","warehouse_items",itemId,{assignment_id:link.id,order_id:order.id,reason:input.reason.trim()});
  return {item_id:itemId,unlinked_assignment_id:link.id,revision:item.revision+1};
}

export async function identifyItem(
  db:DB,
  actor:Actor,
  itemId:string,
  input:{
    revision:number;
    matches_advice:boolean;
    actual_label_info?:Record<string,unknown>;
    mismatch_note?:string;
    media_ids?:string[];
    evidence_ids?:string[];
    order_line_id?:string;
    expected_item_id?:string;
  }
) {
  role(actor,"receiver","warehouse_admin");
  const initial=await one<{org_id:string|null}>(db,"select org_id from warehouse_items where id=$1",[itemId]);
  guard(initial.org_id,"ASSIGNMENT_UNAVAILABLE","Verify parcel ownership before identifying sample items.");
  await lock(db,"org:"+initial.org_id);
  const item=await one(db,"select * from warehouse_items where id=$1 and org_id=$2 for update",[itemId,initial.org_id]);
  revision(item.revision,input.revision);
  guard(item.identity_state!=="quarantined" && item.condition_state!=="restricted",
    "ITEM_QUARANTINED","Quarantined or restricted items cannot be identified for inspection.");
  guard(["received","stored"].includes(item.custody_state) && !item.parent_item_id,
    "ASSIGNMENT_UNAVAILABLE","This item is not eligible for sample identification.");
  const evidenceIds=[...new Set([...(input.media_ids??[]),...(input.evidence_ids??[])])];
  if(evidenceIds.length) {
    await attachEvidence(db,actor,evidenceIds,"label_photo",{org:initial.org_id,package:item.package_id});
  }
  let link=(await db.query<{id:string;order_line_id:string;expected_item_id:string}>(
    "select id,order_line_id,expected_item_id from order_line_item_links where item_id=$1 and unlinked_at is null for update",
    [itemId]
  )).rows[0];
  if(!link) {
    guard(input.order_line_id && input.expected_item_id,"ASSIGNMENT_REQUIRED","Assign the item to an expected order position first.",422);
    const line=await one(db,"select * from order_lines where id=$1 and org_id=$2",[input.order_line_id,initial.org_id]);
    const orderForLink=await one(db,"select * from orders where id=$1 for update",[line.order_id]);
    guard(orderForLink.paid_at && ["awaiting_samples","on_hold"].includes(orderForLink.state),
      "ASSIGNMENT_UNAVAILABLE","This order is not accepting sample assignments.");
    const expRow=await one<{id:string;declared_fields:Record<string,unknown>|null}>(
      db,
      "select id,declared_fields from expected_items where id=$1 and order_line_id=$2 and in_scope",
      [input.expected_item_id,line.id]
    );
    const pkgTrackRow=item.package_id
      ?(await db.query<{tracking_norm:string}>("select tracking_norm from tracking_records where package_id=$1 and direction='inbound' order by generation desc limit 1",[item.package_id])).rows[0]
      :undefined;
    const actualTrack=pkgTrackRow?.tracking_norm?waybill(pkgTrackRow.tracking_norm):"";
    const expDf=(expRow.declared_fields??{}) as Record<string,unknown>;
    guard(!input.matches_advice || matchesDeclaredVariant(expDf,{...item.actual_attributes,...input.actual_label_info}),
      "EXPECTED_VARIANT_MISMATCH","The observed item does not match the declared variant.",409);
    const rawDeclared=String(expDf.declared_tracking_no??expDf.tracking_no??expDf.waybill??expDf.source_tracking_no??"").trim();
    const declaredTrack=rawDeclared?waybill(rawDeclared):"";
    const orderAdvised=(await db.query<{tracking_norm:string}>(
      `select distinct tr.tracking_norm from advice_orders ao
       join tracking_records tr on tr.advice_id=ao.advice_id and tr.direction='inbound' and tr.closed_at is null
       where ao.order_id=$1`,
      [orderForLink.id]
    )).rows.map(r=>waybill(r.tracking_norm));
    guard(
      !(declaredTrack && actualTrack && declaredTrack!==actualTrack) &&
      !(!declaredTrack && actualTrack && orderAdvised.length>0 && !orderAdvised.includes(actualTrack)),
      "TRACKING_MISMATCH_CONFIRMATION_REQUIRED",
      "Use controlled item assignment with override reason and photo evidence when parcel tracking differs from declared tracking.",
      409
    );
    link=await one<{id:string;order_line_id:string;expected_item_id:string}>(
      db,
      `insert into order_line_item_links(org_id,order_line_id,expected_item_id,item_id,linked_at)
       values($1,$2,$3,$4,now()) returning id,order_line_id,expected_item_id`,
      [initial.org_id,line.id,input.expected_item_id,itemId]
    );
  }
  const line=await one<{id:string;order_id:string}>(db,"select id,order_id from order_lines where id=$1",[link.order_line_id]);
  const expected=await one<{id:string;position:number;declared_fields:Record<string,unknown>}>(
    db,
    "select id,position,declared_fields from expected_items where id=$1 for update",
    [link.expected_item_id]
  );
  guard(!input.matches_advice || matchesDeclaredVariant(expected.declared_fields,{...item.actual_attributes,...input.actual_label_info}),
    "EXPECTED_VARIANT_MISMATCH","The observed item does not match the declared variant.",409);
  const order=await one(db,"select * from orders where id=$1 for update",[line.order_id]);
  const startedTasks=await db.query(
    "select 1 from inspection_tasks it join order_lines ol on ol.id=it.order_line_id where ol.order_id=$1 and it.state in ('IN_PROGRESS','SUBMITTED','QA_APPROVED') limit 1",
    [order.id]
  );
  guard(["awaiting_samples","on_hold","samples_ready","queued"].includes(order.state) && !startedTasks.rowCount,
    "ORDER_NOT_EDITABLE","Sample identity can only be verified before inspection begins.");
  if(input.matches_advice) {
    await db.query(`UPDATE warehouse_items SET identity_state='identified',custody_state='stored',
      identified_at=CASE WHEN identity_state='identified' THEN COALESCE(identified_at,statement_timestamp())
        ELSE statement_timestamp() END,
      identified_by=CASE WHEN identity_state='identified' AND identified_at IS NOT NULL THEN identified_by ELSE $2 END,
      label_readback_verified_at=CASE WHEN identity_state<>'identified' AND label_readback_required THEN NULL ELSE label_readback_verified_at END,
      label_readback_verified_by=CASE WHEN identity_state<>'identified' AND label_readback_required THEN NULL ELSE label_readback_verified_by END,
      label_readback_job_id=CASE WHEN identity_state<>'identified' AND label_readback_required THEN NULL ELSE label_readback_job_id END,
      revision=revision+1 WHERE id=$1`, [itemId,actor.id]);
    if(input.actual_label_info && Object.keys(input.actual_label_info).length) {
      await db.query(
        "update expected_items set declared_fields=declared_fields||jsonb_build_object('verified_label_info',$2::jsonb) where id=$1",
        [expected.id,JSON.stringify(input.actual_label_info)]
      );
    }
    await db.query(
      "update order_blocks set resolved_at=now() where order_id=$1 and reason='identity_mismatch' and object_key=$2 and resolved_at is null",
      [order.id,expected.id]
    );
    await db.query(
      `update tickets set state='resolved',resolved_at=now(),next_action_at=null,revision=revision+1
       where order_id=$1 and category='receipt_mismatch' and details->>'expected_item_id'=$2 and state in ('open','waiting_customer','waiting_internal')`,
      [order.id,expected.id]
    );
    const remainingBlocks=(await db.query("select 1 from order_blocks where order_id=$1 and resolved_at is null",[order.id])).rowCount;
    if(order.state==="on_hold" && !remainingBlocks) {
      const fromState=(order.held_from_state as string|null)??"awaiting_samples";
      await db.query(
        `update orders set state=$2,
           sla_due_at=case when sla_due_at is not null and held_at is not null then sla_due_at+greatest(now()-held_at,interval '0 seconds') else sla_due_at end,
           held_at=null,held_from_state=null,hold_reason=null,revision=revision+1
         where id=$1`,
        [order.id,fromState]
      );
    }
    await audit(db,actor,"identify_item","warehouse_items",itemId,{matches_advice:true,expected_item_id:expected.id});
    await readyOrder(db,order.id);
    const refreshed=await one<{state:string}>(db,"select state from orders where id=$1",[order.id]);
    return {item_id:itemId,identity_state:"identified",order_id:order.id,order_state:refreshed.state,revision:item.revision+1};
  }
  const mismatchNote=(input.mismatch_note??"").trim();
  guard(mismatchNote.length>=2,"VALIDATION_FAILED","Describe the label or sample discrepancy so the customer can respond.",422);
  // The employee observed the physical item. A subsequent customer decision
  // can accept the discrepancy, but it is not a warehouse identification.
  await db.query(`UPDATE warehouse_items SET identity_state='mismatch',custody_state='stored',
    identified_at=statement_timestamp(),identified_by=$2,
    label_readback_verified_at=CASE WHEN label_readback_required THEN NULL ELSE label_readback_verified_at END,
    label_readback_verified_by=CASE WHEN label_readback_required THEN NULL ELSE label_readback_verified_by END,
    label_readback_job_id=CASE WHEN label_readback_required THEN NULL ELSE label_readback_job_id END,
    revision=revision+1 WHERE id=$1`, [itemId,actor.id]);
  await db.query(
    "update expected_items set declared_fields=declared_fields||jsonb_build_object('actual_label_info',$2::jsonb,'mismatch_note',$3::text) where id=$1",
    [expected.id,JSON.stringify(input.actual_label_info??{}),mismatchNote]
  );
  await db.query(
    `insert into order_blocks(id,order_id,reason,object_key,opened_at)
     values($1,$2,'identity_mismatch',$3,now())
     on conflict(order_id,reason,object_key) where resolved_at is null do nothing`,
    [uuid(),order.id,expected.id]
  );
  if(order.state!=="on_hold") {
    await db.query(
      "update orders set state='on_hold',held_at=now(),held_from_state=state,hold_reason=$2,revision=revision+1 where id=$1",
      [order.id,mismatchNote]
    );
  } else {
    await db.query("update orders set hold_reason=$2,revision=revision+1 where id=$1",[order.id,mismatchNote]);
  }
  const ticketId=uuid();
  const ticket=await one<{id:string;public_no:string}>(
    db,
    `insert into tickets(id,public_no,org_id,order_id,category,state,subject,details,next_action_at)
     values($1,$2,$3,$4,'receipt_mismatch','waiting_customer',$5,$6,now()+interval '48 hours')
     returning id,public_no`,
    [
      ticketId,
      code("MIS-"),
      initial.org_id,
      order.id,
      `Sample label or attribute mismatch on ${item.code}`,
      {
        item_id:itemId,
        item_code:item.code,
        expected_item_id:expected.id,
        expected_position:expected.position,
        order_line_id:line.id,
        declared_fields:expected.declared_fields,
        actual_label_info:input.actual_label_info??{},
        mismatch_note:mismatchNote,
        evidence_ids:evidenceIds,
      },
    ]
  );
  await db.query(
    `insert into ticket_events(id,ticket_id,actor_type,actor_id,kind,body,media_ids)
     values($1,$2,'staff',$3,'message',$4,$5)`,
    [uuid(),ticket.id,actor.id,mismatchNote,evidenceIds.length?evidenceIds:null]
  );
  await audit(db,actor,"identify_item_mismatch","warehouse_items",itemId,{
    expected_item_id:expected.id,
    order_id:order.id,
    ticket_id:ticket.id,
    mismatch_note:mismatchNote,
  });
  await event(db,"order.identity_mismatch",{
    order_id:order.id,
    item_id:itemId,
    expected_item_id:expected.id,
    ticket_id:ticket.id,
  });
  return {
    item_id:itemId,
    identity_state:"mismatch",
    order_id:order.id,
    order_state:"on_hold",
    ticket_id:ticket.id,
    ticket_no:ticket.public_no,
    revision:item.revision+1,
  };
}

async function resolveQuarantineLocation(db:DB,requestedId?:string) {
  if(requestedId) {
    const loc=await one<{id:string;zone:string;active:boolean}>(db,"select id,zone,active from storage_locations where id=$1",[requestedId]);
    guard(loc.active,"LOCATION_INACTIVE","This storage location is disabled.");
    guard(loc.zone==="quarantine","QUARANTINE_LOCATION_REQUIRED","Select a storage location in the quarantine zone.",422);
    return loc.id;
  }
  const existing=(await db.query<{id:string}>("select id from storage_locations where zone='quarantine' and active order by code limit 1")).rows[0];
  if(existing) return existing.id;
  const created=await one<{id:string}>(
    db,
    `insert into storage_locations(id,code,zone,active,capacity,notes)
     values($1,'Q-QUAR-01','quarantine',true,200,'Default quarantine zone')
     on conflict(code) do update set active=true returning id`,
    [uuid()]
  );
  return created.id;
}

export async function quarantinePackage(
  db:DB,
  actor:Actor,
  packageId:string,
  input:{revision:number;reason:string;location_id?:string;evidence_ids?:string[]}
) {
  role(actor,"receiver","warehouse_admin");
  const initial=await one<{org_id:string|null}>(db,"select org_id from packages where id=$1",[packageId]);
  if(initial.org_id) await lock(db,"org:"+initial.org_id);
  const pkg=await one(db,"select * from packages where id=$1 for update",[packageId]);
  revision(pkg.revision,input.revision);
  const locId=await resolveQuarantineLocation(db,input.location_id);
  if(input.evidence_ids?.length) {
    for(const eid of input.evidence_ids) {
      const m=await one(db,"select * from media_assets where id=$1 for update",[eid]);
      guard(m.status==="ready","MEDIA_NOT_READY","The referenced photo is not ready yet.",409);
      await db.query("update media_assets set org_id=coalesce(org_id,$2),package_id=coalesce(package_id,$3) where id=$1",[eid,pkg.org_id,packageId]);
    }
  }
  await db.query(
    "update packages set state='quarantined',unpack_status='quarantined',condition_note=$2,location_id=$3,revision=revision+1 where id=$1",
    [packageId,input.reason.trim(),locId]
  );
  await db.query(
    "insert into storage_events(package_id,from_location_id,to_location_id,action,operator_id) values($1,$2,$3,'quarantine',$4)",
    [packageId,pkg.location_id??null,locId,actor.id]
  );
  const {rows:pkgItems}=await db.query<{id:string;location_id:string|null}>(
    "select id,location_id from warehouse_items where package_id=$1 and custody_state in ('received','stored') for update",
    [packageId]
  );
  for(const it of pkgItems) {
    await db.query(
      "update warehouse_items set identity_state='quarantined',condition_state='restricted',location_id=$2,revision=revision+1 where id=$1",
      [it.id,locId]
    );
    await db.query(
      "insert into storage_events(item_id,from_location_id,to_location_id,action,operator_id) values($1,$2,$3,'quarantine',$4)",
      [it.id,it.location_id,locId,actor.id]
    );
  }
  const ticketId=uuid();
  await db.query(
    `insert into tickets(id,public_no,org_id,category,subject,details)
     values($1,$2,$3,'receipt_mismatch',$4,$5)`,
    [ticketId,code("QUAR-"),pkg.org_id,"Restricted or non-conforming parcel quarantined: "+pkg.code,{package_id:packageId,reason:input.reason.trim(),location_id:locId}]
  );
  await audit(db,actor,"quarantine_package","packages",packageId,{reason:input.reason.trim(),location_id:locId,ticket_id:ticketId});
  return {id:packageId,state:"quarantined",location_id:locId,revision:pkg.revision+1,ticket_id:ticketId};
}

export async function quarantineItem(
  db:DB,
  actor:Actor,
  itemId:string,
  input:{revision:number;reason:string;location_id?:string}
) {
  role(actor,"receiver","warehouse_admin");
  const initial=await one<{org_id:string|null}>(db,"select org_id from warehouse_items where id=$1",[itemId]);
  if(initial.org_id) await lock(db,"org:"+initial.org_id);
  const item=await one(db,"select * from warehouse_items where id=$1 for update",[itemId]);
  revision(item.revision,input.revision);
  guard(["received","stored"].includes(item.custody_state),"ITEM_UNAVAILABLE","This item is not in warehouse custody.");
  const locId=await resolveQuarantineLocation(db,input.location_id);
  await requireSpace(db,locId,1);
  await db.query(
    "update warehouse_items set identity_state='quarantined',condition_state='restricted',location_id=$2,revision=revision+1 where id=$1",
    [itemId,locId]
  );
  await db.query(
    "insert into storage_events(item_id,from_location_id,to_location_id,action,operator_id) values($1,$2,$3,'quarantine',$4)",
    [itemId,item.location_id,locId,actor.id]
  );
  await audit(db,actor,"quarantine_item","warehouse_items",itemId,{reason:input.reason.trim(),location_id:locId});
  return {id:itemId,identity_state:"quarantined",condition_state:"restricted",location_id:locId,revision:item.revision+1};
}

export async function bindUnmatchedPackageOwner(
  db:DB,
  actor:Actor,
  packageId:string,
  input:{revision:number;receiving_code:string;evidence_ids:string[];reason:string}
) {
  role(actor,"receiver","warehouse_admin","support","super_admin");
  const profile=await resolveReceivingProfile(db,input.receiving_code);
  await lock(db,"org:"+profile.org_id);
  const pkg=await one(db,"select * from packages where id=$1 for update",[packageId]);
  revision(pkg.revision,input.revision);
  guard(!pkg.org_id && pkg.state==="unmatched","CLAIM_NOT_AVAILABLE","This parcel already has an assigned owner or is not unmatched.");
  await attachEvidence(db,actor,input.evidence_ids,"label_photo",{org:profile.org_id,package:packageId});
  const address=await one(db,`select * from warehouse_addresses where active and is_default and ${usableWarehouseAddressSql("$1","$2")}`,
    [isDemo(),demoWarehouseAddressZh]);
  const advice=await one<{id:string}>(
    db,
    "insert into package_advices(user_id,org_id,address_id,address_snapshot) values($1,$2,$3,$4) returning id",
    [profile.user_id,profile.org_id,address.id,address]
  );
  await db.query("update packages set org_id=$2,advice_id=$3,state='checked_in',revision=revision+1 where id=$1",[packageId,profile.org_id,advice.id]);
  await db.query(
    `update warehouse_items
     set org_id=$2,
         commission_state=case when commission_state='unmatched_isolated' then 'uncommissioned' else commission_state end,
         revision=revision+1
     where package_id=$1 and org_id is null`,
    [packageId,profile.org_id]
  );
  await db.query("update media_assets set org_id=$2 where package_id=$1 and org_id is null",[packageId,profile.org_id]);
  await db.query(
    `update receiving_exceptions
     set org_id=$2,
         status='resolved',
         resolved_by=$3,
         resolved_at=now(),
         resolution_note=$4,
         updated_at=now()
     where package_id=$1 and exception_type='unmatched_parcel' and status in ('open','waiting_customer')`,
    [packageId,profile.org_id,actor.id,input.reason.trim()]
  );
  await db.query(
    `update tracking_records set org_id=$2,advice_id=$3,revision=revision+1
     where package_id=$1 and direction='inbound' and closed_at is null`,
    [packageId,profile.org_id,advice.id]
  );
  await db.query(
    `insert into package_claims(id,package_id,applicant_id,evidence_ids,state,reviewed_by,decided_at)
     values($1,$2,$3,$4,'approved',$5,now())`,
    [uuid(),packageId,profile.user_id,input.evidence_ids,actor.id]
  );
  await db.query(
    `update tickets set state='resolved',resolved_at=now(),details=details||$2::jsonb
     where category='identity_unclear' and details->>'package_id'=$1 and state in ('open','waiting_internal')`,
    [packageId,{decision:"approve",reviewed_by:actor.id,reason:input.reason.trim()}]
  );
  const {rows:matchingClaims}=await db.query<{id:string}>(`select k.id from tickets k
    join tracking_records t on t.package_id=$1 and t.org_id=k.org_id and t.direction='inbound' and t.closed_at is null
    where k.org_id=$2 and k.category='identity_unclear' and k.details ? 'proof_id' and ${pendingIntakeClaimSql}
    and k.details->>'tracking_no'=t.tracking_norm and k.details->>'carrier_code'=t.carrier_code
    order by k.id for update of k`,[packageId,profile.org_id]);
  for(const claim of matchingClaims) await finishIntakeClaim(db,actor,claim.id,profile.org_id,"approve",input.reason.trim(),packageId);
  await audit(db,actor,"bind_unmatched_package","packages",packageId,{org_id:profile.org_id,receiving_code:profile.receiving_code,reason:input.reason.trim()});
  await event(db,"package.received",{package_id:packageId});
  return {id:packageId,org_id:profile.org_id,receiving_code:profile.receiving_code,state:"checked_in",revision:pkg.revision+1};
}

export const pendingIntakeClaimSql=`k.state in ('open','waiting_internal','waiting_customer') and k.details->>'decision' is null`;
export const approvedIntakeAdviceSql=`(select p.advice_id from package_claims c
  join packages p on p.id=c.package_id and p.org_id=k.org_id
  join package_advices a on a.id=p.advice_id and a.org_id=p.org_id
  where k.details->>'decision'='approve' and c.state='approved'
    and (p.id::text=k.details->>'verified_package_id' or
      c.applicant_id::text=k.details->>'applicant_id' and c.evidence_ids @> array[(k.details->>'proof_id')::uuid])
  order by c.decided_at desc,c.id limit 1)`;

export async function customerIntakeClaims(db:DB,actor:Actor,page:number) {
  const size=20;
  const {rows}=await db.query(`select k.id,k.public_no,k.state,k.details->>'decision' decision,
      k.details->>'tracking_no' tracking_no,k.details->>'carrier_code' carrier_code,
      ${approvedIntakeAdviceSql} advice_id
    from tickets k where k.org_id=$1 and k.category='identity_unclear' and k.details ? 'proof_id'
    order by k.created_at desc,k.id desc limit $2 offset $3`,[organization(actor),size+1,(page-1)*size]);
  return {rows:rows.slice(0,size),page,has_more:rows.length>size};
}

export async function requestIntakeClaim(db:DB,actor:Actor,input:{tracking_no:string;carrier_code:string;advice_id?:string},bytes:Buffer) {
  const org=organization(actor),tracking=waybill(input.tracking_no);
  await lock(db,"org:"+org);
  const carrierCode=await validCarrier(db,input.carrier_code);
  if(input.advice_id) await one(db,`select a.id from package_advices a join tracking_records t on t.advice_id=a.id
    where a.id=$1 and a.org_id=$2 and t.closed_at is null and t.tracking_norm=$3 and coalesce(t.carrier_code,$4)=$4`,
    [input.advice_id,org,tracking,carrierCode]);
  const current=(await db.query(`select id,public_no,state from tickets k where org_id=$1 and category='identity_unclear'
    and details ? 'proof_id' and details->>'tracking_no'=$2 and details->>'carrier_code'=$3 and ${pendingIntakeClaimSql}
    order by created_at desc,id desc limit 1`,
    [org,tracking,carrierCode])).rows[0];
  if(current) return current;
  const proof=await savePhoto(db,actor,bytes,"attachment");
  const id=uuid();
  const ticket=await one(db,`insert into tickets(id,public_no,org_id,category,subject,details)
    values($1,$2,$3,'identity_unclear','Inbound parcel ownership review',$4) returning id,public_no,state`,
    [id,code("CLAIM-"),org,{tracking_no:tracking,carrier_code:carrierCode,applicant_id:actor.id,proof_id:proof.id,advice_id:input.advice_id}]);
  await audit(db,actor,"request_intake_claim","tickets",id);
  return ticket;
}

export async function decideIntakeClaim(db:DB,actor:Actor,id:string,decision:"approve"|"reject",reason:string) {
  role(actor,"support","super_admin");
  const initial=await one(db,"select org_id from tickets where id=$1 and category='identity_unclear' and details ? 'proof_id'",[id]);
  await lock(db,"org:"+initial.org_id);
  const ticket=await one(db,`select k.*,(${pendingIntakeClaimSql}) can_decide from tickets k where id=$1 for update`,[id]);
  guard(ticket.can_decide,"CLAIM_DECIDED","This claim has already been decided.");
  const details=ticket.details;
  let verifiedPackageId:string|undefined;
  if(decision==="approve") {
    await lock(db,"waybill:"+details.tracking_no);
    const matches=await candidates(db,details.tracking_no,details.carrier_code);
    const match=matches[0];
    guard(matches.length===1 && match.package_id && !match.org_id && !match.advice_id,
      "CLAIM_NOT_AVAILABLE","Confirm there is a single unassigned physical parcel before approving.");
    const pkg=await one(db,"select org_id,state from packages where id=$1 for update",[match.package_id]);
    guard(!pkg.org_id && pkg.state==="unmatched","CLAIM_NOT_AVAILABLE","This parcel is no longer unassigned.");
    const address=await one(db,`select * from warehouse_addresses where active and is_default and ${usableWarehouseAddressSql("$1","$2")}`,
      [isDemo(),demoWarehouseAddressZh]);
    const advice=await one(db,`insert into package_advices(user_id,org_id,address_id,address_snapshot)
      values($1,$2,$3,$4) returning id`,[details.applicant_id,ticket.org_id,address.id,address]);
    await db.query("update packages set org_id=$2,advice_id=$3,state='checked_in',revision=revision+1 where id=$1",
      [match.package_id,ticket.org_id,advice.id]);
    await db.query(
      `update warehouse_items
       set org_id=$2,
           commission_state=case when commission_state='unmatched_isolated' then 'uncommissioned' else commission_state end,
           revision=revision+1
       where package_id=$1 and org_id is null`,
      [match.package_id,ticket.org_id]
    );
    await db.query("update media_assets set org_id=$2 where package_id=$1 and org_id is null",[match.package_id,ticket.org_id]);
    await db.query(
      `update receiving_exceptions
       set org_id=$2,
           status='resolved',
           resolved_by=$3,
           resolved_at=now(),
           resolution_note=$4,
           updated_at=now()
       where package_id=$1 and exception_type='unmatched_parcel' and status in ('open','waiting_customer')`,
      [match.package_id,ticket.org_id,actor.id,reason]
    );
    await db.query(`update tracking_records set org_id=$2,advice_id=$3,carrier_code=coalesce(carrier_code,$4),
      sync_state=case when sync_state='needs_carrier' then 'pending' else sync_state end,
      next_query_at=coalesce(next_query_at,now()),revision=revision+1 where id=$1`,
      [match.id,ticket.org_id,advice.id,details.carrier_code]);
    await db.query(`insert into package_claims(id,package_id,applicant_id,evidence_ids,state,reviewed_by,decided_at)
      values($1,$2,$3,$4,'approved',$5,now())`,[uuid(),match.package_id,details.applicant_id,[details.proof_id],actor.id]);
    await db.query(
      `update tickets set state='resolved',resolved_at=now(),next_action_at=null,revision=revision+1,details=details||$2::jsonb
       where category='identity_unclear' and org_id is null and details->>'package_id'=$1 and state='open'`,
      [match.package_id,{decision:"approve",reviewed_by:actor.id,claim_ticket_id:id}]
    );
    await event(db,"package.received",{package_id:match.package_id});
    verifiedPackageId=match.package_id;
  }
  await finishIntakeClaim(db,actor,id,ticket.org_id,decision,reason,verifiedPackageId);
  return {public_no:ticket.public_no,state:"resolved",decision};
}

async function finishIntakeClaim(db:DB,actor:Actor,id:string,org:string,decision:"approve"|"reject",reason:string,verifiedPackageId?:string) {
  await db.query("update tickets set state='resolved',resolved_at=now(),next_action_at=null,revision=revision+1,details=details||$2::jsonb where id=$1",
    [id,{decision,reviewed_by:actor.id,verified_package_id:verifiedPackageId}]);
  await db.query(`insert into ticket_events(id,ticket_id,actor_type,actor_id,kind,body)
    values($1,$2,'staff',$3,'internal_note',$4),($5,$2,'staff',$3,'message',$6)`,[uuid(),id,actor.id,reason,uuid(),
    decision==="approve"?"We verified ownership. You can now open the parcel from this case.":
      "We could not verify ownership from the available evidence. If your seller can provide more information, submit a new request with the updated evidence."]);
  await event(db,"ticket.reply",{ticket_id:id,org_id:org,dedupe_key:"intake-claim.decision:"+id});
  await audit(db,actor,"decide_intake_claim","tickets",id,{decision});
}

export async function getIntakeContext(
  db:DB,
  actor:Actor,
  query:{tracking_no?:string;package_id?:string}
) {
  role(actor,"receiver","warehouse_admin","support","super_admin");
  let orgId:string|null=null;
  let adviceId:string|null=null;
  let packageId:string|null=query.package_id??null;
  let trackingNorm:string|null=query.tracking_no?waybill(query.tracking_no):null;
  let receivingCode:string|null=null;

  if(packageId) {
    const pkg=await one<{id:string;org_id:string|null;advice_id:string|null;tracking_norm:string|null;receiving_code:string|null}>(
      db,
      `select p.id,p.org_id,p.advice_id,
              (select t.tracking_norm from tracking_records t where t.package_id=p.id and t.direction='inbound' and t.closed_at is null limit 1) tracking_norm,
              (select crp.receiving_code from customer_receiving_profiles crp where crp.org_id=p.org_id limit 1) receiving_code
       from packages p where p.id=$1`,
      [packageId]
    );
    orgId=pkg.org_id;
    adviceId=pkg.advice_id;
    trackingNorm=trackingNorm??pkg.tracking_norm;
    receivingCode=pkg.receiving_code;
  } else if(trackingNorm) {
    const matches=await candidates(db,trackingNorm);
    if(matches.length===1) {
      orgId=matches[0].org_id??null;
      adviceId=matches[0].advice_id??null;
      packageId=matches[0].package_id??null;
      receivingCode=matches[0].receiving_code??null;
    }
  }

  const packageSummary=packageId
    ?(await db.query(
        `select p.id,p.code,p.state,p.revision,p.received_quantity,p.weight_g,p.condition_note,p.received_at,sl.code location_code,sl.zone location_zone,
                array(select m.id from media_assets m where m.package_id=p.id and m.kind='intake_outer' and m.status='ready' order by m.captured_at) outer_media_ids
         from packages p left join storage_locations sl on sl.id=p.location_id
         where p.id=$1`,
        [packageId]
      )).rows[0]??null
    :null;

  if(!orgId) {
    return {
      tracking_no:trackingNorm,
      package_id:packageId,
      advice_id:adviceId,
      receiving_code:receivingCode,
      ownership_verified:false,
      package_summary:packageSummary,
      orders:[],
    };
  }

  const orderIds=adviceId
    ?(await db.query<{order_id:string}>("select order_id from advice_orders where advice_id=$1 order by order_id",[adviceId])).rows.map(r=>r.order_id)
    :[];
  const candidateOrders=(await db.query<{id:string;public_no:string;state:string;revision:number}>(
    `select id,public_no,state,revision from orders
     where org_id=$1 and (id=any($2::uuid[]) or state in ('awaiting_samples','on_hold','queued','inspecting'))
     order by case when id=any($2::uuid[]) then 0 else 1 end, created_at desc limit 20`,
    [orgId,orderIds]
  )).rows;

  const orders=[];
  for(const ord of candidateOrders) {
    const advisedParcels=(await db.query<{
      advice_id:string;
      tracking_norm:string|null;
      carrier_code:string|null;
      transport_state:string|null;
      package_id:string|null;
      package_code:string|null;
      package_state:string|null;
      received_quantity:number;
      condition_note:string|null;
    }>(
      `select ao.advice_id,t.tracking_norm,t.carrier_code,t.transport_state,
              p.id package_id,p.code package_code,p.state package_state,
              coalesce(p.received_quantity,0)::int received_quantity,p.condition_note
       from advice_orders ao
       left join tracking_records t on t.advice_id=ao.advice_id and t.direction='inbound' and t.closed_at is null
       left join packages p on p.advice_id=ao.advice_id
       where ao.order_id=$1
       order by t.tracking_norm nulls last`,
      [ord.id]
    )).rows;

    const declaredItems=(await db.query<{
      expected_item_id:string;
      order_line_id:string;
      position:number;
      declared_fields:Record<string,unknown>;
      line_options:Record<string,unknown>;
      line_attributes:Record<string,unknown>;
      service_code:string;
      offer_title:Record<string,string>;
      linked_item_id:string|null;
      linked_item_code:string|null;
      identity_state:string|null;
      package_code:string|null;
      source_tracking_no:string|null;
    }>(
      `select e.id expected_item_id,e.order_line_id,e.position,e.declared_fields,
              l.options line_options,l.attributes line_attributes,
              st.code service_code,so.title offer_title,
              w.id linked_item_id,w.code linked_item_code,w.identity_state,
              p.code package_code,
              (select tr.tracking_norm from tracking_records tr where tr.package_id=p.id and tr.direction='inbound' and tr.closed_at is null limit 1) source_tracking_no
       from order_lines l
       join expected_items e on e.order_line_id=l.id and e.in_scope
       join service_offers so on so.id=l.offer_id
       join service_types st on st.id=so.service_type_id
       left join order_line_item_links a on a.expected_item_id=e.id and a.unlinked_at is null
       left join warehouse_items w on w.id=a.item_id
       left join packages p on p.id=w.package_id
       where l.order_id=$1
       order by l.id,e.position`,
      [ord.id]
    )).rows.map(row=>{
      const df=row.declared_fields??{};
      const attr=row.line_attributes??{};
      return {
        expected_item_id:row.expected_item_id,
        order_line_id:row.order_line_id,
        position:row.position,
        service_code:row.service_code,
        offer_title:row.offer_title,
        sample_code:String(df.sample_code??df.sku??df.style_code??attr.sample_code??`POS-${row.position}`),
        style_code:String(df.style_code??df.sample_code??df.sku??""),
        color:String(df.color??df.color_declared??df.colour??attr.color??attr.color_declared??""),
        size:String(df.size_label??df.size??attr.size??""),
        supplier_alias:String(df.supplier_alias??df.supplier??df.seller_name??attr.supplier_alias??""),
        declared_tracking_no:String(df.declared_tracking_no??df.tracking_no??df.waybill??df.source_tracking_no??(advisedParcels.map(p=>p.tracking_norm).filter(Boolean).join(", ")||"")),
        garment_type:String(df.garment_type??attr.garment_type??""),
        declared_fields:df,
        linked_item_id:row.linked_item_id,
        linked_item_code:row.linked_item_code,
        identity_state:row.identity_state,
        package_code:row.package_code,
        source_tracking_no:row.source_tracking_no,
      };
    });

    const orderLines=(await db.query<{id:string;quantity:number;attributes:Record<string,unknown>;draft_items:unknown[]}>(
      "select id,quantity,attributes,draft_items from order_lines where order_id=$1 order by id",
      [ord.id]
    )).rows;
    const parcelStatsRows=(await db.query<{
      id:string;tracking_norm:string;carrier_code:string|null;package_code:string|null;
      warehouse_state:string|null;outer_condition:string|null;received_quantity:number|null;
      logged_item_count:number|null;identified_item_count:number|null;damaged_item_count:number|null;
      shared_parcel:boolean;shortage_confirmed:boolean;
    }>(
      `select ao.advice_id id,coalesce(t.tracking_norm,'') tracking_norm,t.carrier_code,
              p.code package_code,p.state warehouse_state,
              substring(p.condition_note from '^\\[outer:(intact|crushed|torn|wet)\\]') outer_condition,
              p.received_quantity,
              attributed.logged logged_item_count,attributed.identified identified_item_count,attributed.damaged damaged_item_count,
              ${inboundParcelOrders}>1 shared_parcel,
              ${inboundShortageConfirmed} shortage_confirmed
       from advice_orders ao
       left join tracking_records t on t.advice_id=ao.advice_id and t.direction='inbound' and t.closed_at is null
       left join packages p on p.id=t.package_id and p.org_id=ao.org_id
       ${orderAttributedParcelItems}
       where ao.order_id=$1`,
      [ord.id]
    )).rows;
    const expectedLinesSummary=summarizeExpectedLines(
      orderLines,
      declaredItems.map(d=>({
        id:d.expected_item_id,
        expected_item_id:d.expected_item_id,
        order_line_id:d.order_line_id,
        position:d.position,
        declared_fields:d.declared_fields,
        linked_item_id:d.linked_item_id,
        identity_state:d.identity_state,
      })),
      parcelStatsRows
    );

    const totalDeclaredQty=declaredItems.length;
    const cumulativeReceivedQty=parcelStatsRows.reduce((sum,p)=>sum+Number(p.logged_item_count??0),0);
    const cumulativeLinkedQty=declaredItems.filter(d=>Boolean(d.linked_item_id)).length;
    const inTransitParcelsCount=advisedParcels.filter(p=>!p.package_id).length;

    orders.push({
      id:ord.id,
      order_id:ord.id,
      public_no:ord.public_no,
      state:ord.state,
      revision:ord.revision,
      is_directly_advised:orderIds.includes(ord.id),
      total_declared_qty:totalDeclaredQty,
      cumulative_received_qty:cumulativeReceivedQty,
      cumulative_linked_qty:cumulativeLinkedQty,
      remaining_unlinked_qty:Math.max(0,totalDeclaredQty-cumulativeLinkedQty),
      in_transit_parcels_count:inTransitParcelsCount,
      advised_parcels:advisedParcels,
      expected_lines_summary:expectedLinesSummary,
      declared_items:declaredItems.map(d=>({
        ...d,
        order_id:ord.id,
        order_public_no:ord.public_no,
        public_no:ord.public_no,
        bound_item_code:d.linked_item_code,
      })),
    });
  }

  const relevantOrders=orders.filter(o=>o.is_directly_advised);
  const aggOrders=relevantOrders.length>0?relevantOrders:orders;
  const totalDeclaredQty=aggOrders.reduce((s,o)=>s+Number(o.total_declared_qty||0),0);
  const cumulativeReceivedQty=aggOrders.reduce((s,o)=>s+Number(o.cumulative_received_qty||0),0);
  const remainingUnreceivedQty=Math.max(0,totalDeclaredQty-cumulativeReceivedQty);
  const remainingUnlinkedQty=aggOrders.reduce((s,o)=>s+Number(o.remaining_unlinked_qty||0),0);
  const inTransitAdvicesCount=aggOrders.reduce((s,o)=>s+Number(o.in_transit_parcels_count||0),0);
  const flatDeclaredItems=aggOrders.flatMap(o=>o.declared_items);

  return {
    tracking_no:trackingNorm,
    package_id:packageId,
    advice_id:adviceId,
    receiving_code:receivingCode,
    ownership_verified:true,
    package_summary:packageSummary,
    total_declared_qty:totalDeclaredQty,
    cumulative_received_qty:cumulativeReceivedQty,
    remaining_unreceived_qty:remainingUnreceivedQty,
    remaining_unlinked_qty:remainingUnlinkedQty,
    in_transit_advices_count:inTransitAdvicesCount,
    declared_items:flatDeclaredItems,
    orders,
  };
}

export async function reportPackageQuantityDiscrepancy(
  db:DB,
  actor:Actor,
  packageId:string,
  input:{
    revision:number;
    order_id?:string;
    discrepancy_type:"shortage"|"overage"|"wrong_item"|"partial_shipment_in_transit";
    expected_qty:number;
    actual_qty:number;
    note:string;
    evidence_ids?:string[];
  }
) {
  role(actor,"receiver","warehouse_admin");
  const cleanNote=input.note.trim();
  guard(cleanNote.length>=4,"VALIDATION_FAILED","Provide a clear description of the quantity discrepancy or partial arrival.",422);
  const initial=await one<{org_id:string|null}>(db,"select org_id from packages where id=$1",[packageId]);
  if(initial.org_id) await lock(db,"org:"+initial.org_id);
  const pkg=await one(db,"select * from packages where id=$1 for update",[packageId]);
  revision(pkg.revision,input.revision);
  if(input.evidence_ids?.length) {
    await attachEvidence(db,actor,input.evidence_ids,"intake_outer",{org:pkg.org_id??null,package:packageId});
  }
  const tag=`[discrepancy:${input.discrepancy_type} expected=${input.expected_qty} actual=${input.actual_qty}] ${cleanNote}`;
  const nextNote=pkg.condition_note?`${pkg.condition_note} | ${tag}`:tag;
  await db.query("update packages set condition_note=$2,revision=revision+1 where id=$1",[packageId,nextNote]);

  let resolvedOrderId=input.order_id;
  if(!resolvedOrderId && pkg.advice_id) {
    resolvedOrderId=(await db.query<{order_id:string}>("select order_id from advice_orders where advice_id=$1 order by order_id limit 1",[pkg.advice_id])).rows[0]?.order_id;
  }
  if(!resolvedOrderId && pkg.org_id) {
    resolvedOrderId=(await db.query<{order_id:string}>(
      `select l.order_id from warehouse_items w
       join order_line_item_links a on a.item_id=w.id and a.unlinked_at is null
       join order_lines l on l.id=a.order_line_id
       where w.package_id=$1 limit 1`,
      [packageId]
    )).rows[0]?.order_id;
  }

  if(input.discrepancy_type==="partial_shipment_in_transit") {
    await audit(db,actor,"record_partial_shipment","packages",packageId,{
      order_id:resolvedOrderId??null,
      expected_qty:input.expected_qty,
      actual_qty:input.actual_qty,
      note:cleanNote,
    });
    return {
      package_id:packageId,
      revision:pkg.revision+1,
      discrepancy_type:input.discrepancy_type,
      order_held:false,
      ticket_id:null,
      ticket_no:null,
    };
  }

  let orderHeld=false;
  if(resolvedOrderId && pkg.org_id) {
    const order=await one(db,"select * from orders where id=$1 and org_id=$2 for update",[resolvedOrderId,pkg.org_id]);
    await db.query(
      `insert into order_blocks(id,order_id,reason,object_key,opened_at)
       values($1,$2,'quantity_discrepancy',$3,now())
       on conflict(order_id,reason,object_key) where resolved_at is null do nothing`,
      [uuid(),order.id,packageId]
    );
    if(["awaiting_samples","queued"].includes(order.state)) {
      await db.query(
        "update orders set state='on_hold',held_at=now(),held_from_state=state,hold_reason=$2,revision=revision+1 where id=$1",
        [order.id,cleanNote]
      );
      orderHeld=true;
    }
  }

  const ticketId=uuid(),publicNo=code("QTY-");
  await db.query(
    `insert into tickets(id,public_no,org_id,order_id,category,state,subject,details,next_action_at)
     values($1,$2,$3,$4,'receipt_mismatch','waiting_customer',$5,$6,now()+interval '48 hours')`,
    [
      ticketId,
      publicNo,
      pkg.org_id??null,
      resolvedOrderId??null,
      `Parcel ${pkg.code} quantity discrepancy (${input.discrepancy_type}: expected ${input.expected_qty}, received ${input.actual_qty})`,
      {
        package_id:packageId,
        package_code:pkg.code,
        order_id:resolvedOrderId??null,
        discrepancy_type:input.discrepancy_type,
        expected_qty:input.expected_qty,
        actual_qty:input.actual_qty,
        note:cleanNote,
        evidence_ids:input.evidence_ids??[],
      },
    ]
  );
  await db.query(
    `insert into ticket_events(id,ticket_id,actor_type,actor_id,kind,body,media_ids)
     values($1,$2,'staff',$3,'message',$4,$5)`,
    [uuid(),ticketId,actor.id,cleanNote,input.evidence_ids?.length?input.evidence_ids:null]
  );
  await audit(db,actor,"report_quantity_discrepancy","packages",packageId,{
    ticket_id:ticketId,
    ticket_no:publicNo,
    discrepancy_type:input.discrepancy_type,
    expected_qty:input.expected_qty,
    actual_qty:input.actual_qty,
    order_held:orderHeld,
  });
  return {
    package_id:packageId,
    revision:pkg.revision+1,
    discrepancy_type:input.discrepancy_type,
    order_held:orderHeld,
    ticket_id:ticketId,
    ticket_no:publicNo,
  };
}
export async function attachPackageOpenPhotos(
  db:DB,
  actor:Actor,
  packageId:string,
  input:{revision:number;open_media_ids:string[]}
) {
  role(actor,"receiver","warehouse_admin");
  const initial=await one<{org_id:string|null}>(db,"select org_id from packages where id=$1",[packageId]);
  if(initial.org_id) await lock(db,"org:"+initial.org_id);
  const pkg=await one<{id:string;org_id:string|null;state:string;revision:number}>(db,"select * from packages where id=$1 for update",[packageId]);
  revision(pkg.revision,input.revision);
  guard(pkg.state!=="quarantined","PACKAGE_QUARANTINED","Quarantined parcels cannot be unpacked or have open-box photos attached.");
  await attachEvidence(db,actor,input.open_media_ids,"intake_open",{org:pkg.org_id??null,package:pkg.id});
  await db.query("update packages set revision=revision+1 where id=$1",[pkg.id]);
  await audit(db,actor,"attach_open_photos","packages",pkg.id,{count:input.open_media_ids.length});
  return {package_id:pkg.id,revision:pkg.revision+1,count:input.open_media_ids.length};
}
