import { customerShipmentReceiptFields, customerShipmentReceiptJoin } from "./customer-shipment-read";
import { availableChannelsSql, itemWarehouseSql, assertNewChannel } from "./dispatch-availability";
import { z } from "zod";
import { assertOrdinaryDispatch, checkLegacyExits, finishLegacyExit } from "./pre-report-exit";
import { activeDispatchBlockSql } from "./report-corrections";
import { pool, type DB } from "../db";
import { currentTerms, requireCustomerActive } from "./auth";
import { audit, code, event, guard, lock, one, organization, Problem, revision, role, unresolvedQuotePayment, uuid, type Actor } from "./common";
import { validCarrier, waybill } from "./intake";
import { assertItemNotFrozen, assertItemsOutsideQuarantine } from "./storage";
import { recordAddressUsage, resolveAddressForDispatch } from "./address-book";
import { newQuoteValidity } from "./quote-policy";
import { pickupChannels } from "./pickup-authorization";

type Destination={recipient:string;phone:string;address:string;member_code?:string;address_book_id?:string|null;address_snapshot_id?:string|null};
type InstructionInput={action:string;item_id?:string;destination?:Destination;address_book_id?:string;address_snapshot_id?:string;return_info?:Record<string,unknown>;terms_version_id:string;condition_note?:string;days?:number};
export async function instruct(db:DB,actor:Actor,itemId:string,input:InstructionInput,orderId?:string) {
  await requireCustomerActive(db,actor);
  const org=organization(actor);
  await lock(db,"org:"+org);
  const w=await one(db,"select * from warehouse_items where id=$1 and org_id=$2 for update",[itemId,org]);
  guard(["stored","received"].includes(w.custody_state) && !w.parent_item_id && w.identity_state!=="quarantined",
    "ITEM_UNAVAILABLE","This item cannot be released.");
  await assertItemsOutsideQuarantine(db,[itemId],"ITEM_UNAVAILABLE");
  await assertItemNotFrozen(db,[itemId],"ITEM_UNAVAILABLE");
  const order=(await db.query(`select o.id,o.state,l.category_id from orders o join order_lines l on l.order_id=o.id
    join order_line_item_links a on a.order_line_id=l.id where a.item_id=$1 and a.unlinked_at is null`,[itemId])).rows[0];
  guard(!orderId || order?.id===orderId,"NOT_FOUND","Item is not in this order.",404);
  guard(!order || ["report_ready","action_pending","cancelled","closed"].includes(order.state),
    "ITEM_IN_INSPECTION","Resolve the active inspection before requesting shipment.");
  if(["to_forwarder","to_domestic_address","return_to_seller"].includes(input.action)) {
    await assertOrdinaryDispatch(db,[itemId],"legacy");
    const availability=await one<{channels:string[]|null;has_warehouse:boolean}>(db,
      `SELECT ${availableChannelsSql(itemWarehouseSql("sl","p"))} AS channels,
         (sl.warehouse_id IS NOT NULL OR p.warehouse_id IS NOT NULL) has_warehouse
       FROM packages p LEFT JOIN storage_locations sl ON sl.id=$1 WHERE p.id=$2 AND p.org_id=$3`,
      [w.location_id,w.package_id,org]);
    // Historical T107 items may predate warehouse identifiers. A mismatch
    // between two known warehouses, however, must never fall back to that path.
    if(availability.has_warehouse)assertNewChannel(availability.channels,input.action);
  }
  const activeLock=(await db.query<{id:string}>(`select r.id from reference_reservations rr join reference_samples r on r.id=rr.reference_id
    where r.item_id=$1 and rr.released_at is null`,[itemId])).rows[0];
  if(activeLock) {
    await pool.query(`update reference_samples set authorization_snapshot=authorization_snapshot||jsonb_build_object('outbound_conflict_at',now(),'requested_action',$2::text) where id=$1`,[activeLock.id,input.action]);
    await audit(pool,actor,"reference_outbound_conflict","reference_samples",activeLock.id,{code:"ITEM_RESERVED",reason:"Outbound instruction requested while reference sample is in use."});
    guard(false,"ITEM_RESERVED","An inspection still needs this reference sample.");
  }
  const terms=await currentTerms(db,["terms"]);
  guard(terms[0]?.id===input.terms_version_id,"TERMS_CHANGED","Review the current terms.");
  if(input.action==="reserve_reference") {
    await db.query("update reference_samples set state='expired' where item_id=$1 and state='active' and expires_at<=now()",[itemId]);
    await db.query(`update reference_samples r set state='released',
        authorization_snapshot=r.authorization_snapshot||jsonb_build_object('released_at',now(),'release_reason','Cancelled handling instruction')
      from disposition_requests d where r.item_id=$1 and r.org_id=$2 and r.state='pending_safe_storage'
        and d.id::text=r.authorization_snapshot->>'disposition_id' and d.item_id=r.item_id and d.org_id=r.org_id
        and d.action='reserve_reference' and d.state='cancelled'`,[itemId,org]);
    guard(!(await db.query("select 1 from reference_samples where item_id=$1 and state in ('active','pending_safe_storage') and expires_at>now()",[itemId])).rowCount,
      "REFERENCE_ALREADY_ACTIVE","This item is already an active or pending reference sample.");
  }
  guard(!(await db.query("select 1 from disposition_requests where item_id=$1 and state not in ('completed','cancelled')",[itemId])).rowCount,
    "ITEM_RESERVED","Resolve the active handling instruction before submitting a new one.");
  if(input.action==="reserve_reference") {
    await db.query("update warehouse_items set custody_state='stored',revision=revision+1 where id=$1 and custody_state='received'",[itemId]);
    const sealCode=`GS-${new Date().toISOString().slice(0,10).replace(/-/g,"")}-${String(w.code).replace(/[^A-Z0-9]/gi,"").slice(-6).toUpperCase()}`;
    const out=await one(db,`insert into disposition_requests(org_id,item_id,action,destination,return_info,authorization_snapshot,state,created_by)
      values($1,$2,'reserve_reference',null,null,jsonb_build_object(
        'terms_version_id',$3::uuid,
        'authorized_at',now(),
        'pending_safe_storage',true,
        'seal_code',$5::text
      ),'requested',$4)
      returning id,item_id,state,revision`,[org,itemId,input.terms_version_id,actor.id,sealCode]);
    const nextRev=await one<{n:number}>(db,"select coalesce(max(revision),0)::int+1 n from reference_samples where item_id=$1",[itemId]);
    const ref=await one<{id:string}>(db,`insert into reference_samples(id,item_id,org_id,revision,authorization_snapshot,condition_note,expires_at,state)
      values($1,$2,$3,$4,$5,$6,now()+interval '90 days','pending_safe_storage') returning id`,[
      uuid(),itemId,org,nextRev.n,
      {
        terms_version_id:input.terms_version_id,
        authorized_by:actor.id,
        authorized_at:new Date().toISOString(),
        disposition_id:out.id,
        seal_code:sealCode,
        pending_safe_storage:true,
        ...(order?.category_id?{category_id:order.category_id}:{}),
      },
      input.condition_note??null,
    ]);
    await audit(db,actor,"authorize_disposition","disposition_requests",out.id,{action:"reserve_reference",pending_safe_storage:true,seal_code:sealCode});
    await audit(db,actor,"reserve_reference","reference_samples",ref.id,{version:nextRev.n,state:"pending_safe_storage",seal_code:sealCode});
    return out;
  }
  let resolvedBookId:string|null=null;
  let resolvedSnapshotId:string|null=null;
  let storedDestination:Record<string,unknown>|null=input.destination??null;
  if(["to_forwarder","to_domestic_address","return_to_seller"].includes(input.action)) {
    guard(!(await db.query("select 1 from reference_samples where item_id=$1 and state='active' and expires_at>now()",[itemId])).rowCount,
      "REFERENCE_RELEASE_REQUIRED","Release the active reference sample authorization before shipping this item.");
    if(input.address_book_id || input.address_snapshot_id) {
      await checkCurrentAddressSelection(db,org,input.address_book_id,input.address_snapshot_id);
      const resolved=await resolveAddressForDispatch(db,org,input.action,{
        address_book_id:input.address_book_id,
        address_snapshot_id:input.address_snapshot_id,
      });
      resolvedBookId=resolved.address_book_id;
      resolvedSnapshotId=resolved.address_snapshot_id;
      storedDestination=resolved.destination;
    } else {
      guard(
        Boolean(input.destination?.recipient?.trim() && input.destination?.phone?.trim() && input.destination?.address?.trim()),
        "DESTINATION_INCOMPLETE","Provide the recipient, phone number, and full shipping address.",422
      );
      guard(!/[*＊]{2,}/.test(input.destination?.phone??""),"MASKED_PHONE_NOT_DISPATCHABLE","Confirm the complete phone number.",422);
      if(input.action==="to_forwarder"&&input.destination?.member_code!==undefined)
        guard(input.destination.member_code.trim(),"DESTINATION_INCOMPLETE","Check the original forwarder address.",422);
    }
  }
   let storedReturnInfo:Record<string,unknown>|null=input.return_info??null;
  if(input.action==="return_to_seller") {
    const info=z.object({
      requested_from_seller:z.literal(true),
      customer_pays_shipping:z.literal(true),
      deadline:z.iso.datetime().optional(),
      seller_id:z.string().trim().min(1).max(120).optional(),
      seller_name:z.string().trim().min(1).max(120).optional(),
      seller_phone:z.string().trim().min(1).max(60).optional(),
      rma_no:z.string().trim().min(1).max(120).optional(),
    }).parse(input.return_info);
    guard(!info.deadline || new Date(info.deadline)>new Date(),"RETURN_EXPIRED","The seller's return deadline has passed.");
    storedReturnInfo=info;
  } else if(input.action==="retain") {
    const days=input.days ?? (typeof input.return_info?.days==="number"?Number(input.return_info.days):30);
    guard(Number.isInteger(days) && days>=1 && days<=365,"INVALID_STORAGE_DAYS","Choose a valid storage extension period.",422);
    storedReturnInfo={...(input.return_info??{}),days};
  }
  const out=await one(db,`insert into disposition_requests(org_id,item_id,action,destination,address_book_id,address_snapshot_id,return_info,authorization_snapshot,state,created_by)
    values($1,$2,$3,$4,$5,$6,$7,jsonb_build_object('terms_version_id',$8::uuid,'authorized_at',now()),'requested',$9)
    returning id,item_id,state,revision`,[org,itemId,input.action,storedDestination,resolvedBookId,resolvedSnapshotId,storedReturnInfo,input.terms_version_id,actor.id]);
  if(["to_forwarder","to_domestic_address","return_to_seller"].includes(input.action)){
    const reviewedCount=await checkLegacyExits(db,{dispositions:[String(out.id)]},actor);
    // Only preserve standalone fields on legacy payloads. New addresses
    // come from a confirmed snapshot or the exact independently reviewed text.
    if(input.action==="to_forwarder"&&!resolvedSnapshotId&&!input.destination?.member_code)
      guard(reviewedCount===1,"DESTINATION_INCOMPLETE","Choose a confirmed or approved forwarder address.",422);
  }
  if(resolvedSnapshotId) {
    await recordAddressUsage(db,{
      orgId:org,
      addressBookId:resolvedBookId,
      addressSnapshotId:resolvedSnapshotId,
      entityType:"disposition",
      entityId:String(out.id),
      actorId:actor.id,
      note:input.action,
    });
  }
  await audit(db,actor,"authorize_disposition","disposition_requests",out.id);
  return out;
}

export async function cancelDisposition(db:DB,actor:Actor,id:string,input:{revision?:number;reason?:string}) {
  await requireCustomerActive(db,actor);
  const org=organization(actor);
  await lock(db,"org:"+org);
  const d=await one(db,"select * from disposition_requests where id=$1 and org_id=$2 for update",[id,org]);
  if(input.revision!==undefined) revision(d.revision,input.revision);
  guard(d.state==="requested","DISPOSITION_UNAVAILABLE","Only active requested instructions can be cancelled.");
  const batchLink=(await db.query<{batch_id:string;state:string}>(
    `select b.id batch_id,b.state from dispatch_batch_items bi join dispatch_batches b on b.id=bi.batch_id
     where bi.disposition_id=$1 and bi.released_at is null for update of b`,
    [id]
  )).rows[0];
  if(batchLink) {
    guard(batchLink.state==="draft","BATCH_LOCKED","This instruction is locked in an active dispatch batch; amend the batch instead.");
    guard(!(await db.query("SELECT FROM pre_report_exit_dispatches WHERE batch_id=$1",[batchLink.batch_id])).rowCount,
      "BATCH_LOCKED","Cancel the complete reviewed return in packing.",409);
    await db.query("update dispatch_batch_items set released_at=now() where batch_id=$1 and disposition_id=$2",[batchLink.batch_id,id]);
    if(!(await db.query("select 1 from dispatch_batch_items where batch_id=$1 and released_at is null",[batchLink.batch_id])).rowCount) {
      await db.query("update dispatch_batches set state='cancelled',revision=revision+1 where id=$1",[batchLink.batch_id]);
    }
  }
  await db.query("update storage_quotes set expires_at=least(expires_at,now()) where disposition_id=$1 and accepted_at is null",[id]);
  await db.query(
    `update charge_items c set voided_at=now() from storage_quotes sq
     where c.storage_quote_id=sq.id and sq.disposition_id=$1 and c.applied_payment_id is null and c.voided_at is null`,
    [id]
  );
  await db.query("update disposition_requests set state='cancelled',revision=revision+1 where id=$1",[id]);
  await finishLegacyExit(db,actor,id,"cancelled");
  if(d.action==="reserve_reference") {
    await db.query(`update reference_samples set state='released',
      authorization_snapshot=(authorization_snapshot-'pending_safe_storage')||
        jsonb_build_object('released_at',now(),'released_by',$4::uuid,'release_reason','Cancelled handling instruction')
      where org_id=$1 and item_id=$2 and state='pending_safe_storage' and authorization_snapshot->>'disposition_id'=$3`,
      [org,d.item_id,id,actor.id]);
  }
  await audit(db,actor,"cancel_disposition","disposition_requests",id,{reason:input.reason?.trim()||null});
  return {id,state:"cancelled",revision:d.revision+1};
}
export async function releaseReferenceSample(db:DB,actor:Actor,referenceId:string,input:{terms_version_id:string;reason?:string}) {
  const org=organization(actor);
  await lock(db,"org:"+org);
  const r=await one(db,"select * from reference_samples where id=$1 and org_id=$2",[referenceId,org]);
  guard(r.state==="active","REFERENCE_UNAVAILABLE","This reference sample is already released or retired.");
  const activeLock=(await db.query("select 1 from reference_reservations where reference_id=$1 and released_at is null",[referenceId])).rowCount;
  if(activeLock) {
    await pool.query(`update reference_samples set authorization_snapshot=authorization_snapshot||jsonb_build_object('outbound_conflict_at',now(),'requested_action','release') where id=$1`,[referenceId]);
    await audit(pool,actor,"reference_outbound_conflict","reference_samples",referenceId,{code:"ITEM_RESERVED",reason:"Release requested while reference sample is in use."});
    guard(false,"ITEM_RESERVED","An inspection still needs this reference sample.");
  }
  await one(db,"select id from reference_samples where id=$1 and org_id=$2 for update",[referenceId,org]);
  const terms=await currentTerms(db,["terms"]);
  guard(terms[0]?.id===input.terms_version_id,"TERMS_CHANGED","Review the current terms.");
  const updated=await one(db,`update reference_samples set state='released',
    authorization_snapshot=(authorization_snapshot - 'outbound_conflict_at')||jsonb_build_object(
      'released_at',now(),'released_by',$2::uuid,'release_terms_version_id',$3::uuid,'release_reason',$4::text
    ) where id=$1 returning id as reference_id,item_id,state,revision,expires_at`,
    [referenceId,actor.id,input.terms_version_id,input.reason?.trim()||null]);
  await audit(db,actor,"release_reference","reference_samples",referenceId,{version:updated.revision,reason:input.reason?.trim()||"Customer release"});
  return updated;
}
export async function planBatch(db:DB,actor:Actor,ids:string[]) {
  await requireCustomerActive(db,actor);
  const org=organization(actor);
  await lock(db,"org:"+org);
  const uniqueIds=[...new Set(ids)];
  guard(uniqueIds.length===ids.length && ids.length>0 && ids.length<=100,"DISPOSITION_UNAVAILABLE","Some instructions cannot be combined.");
  const rows=(await db.query(
    `select d.*,
            w.package_id,
            w.identity_state,
            l.order_id,
            coalesce(e.declared_fields->>'supplier_alias',e.declared_fields->>'supplier',e.declared_fields->>'supplier_ref',l.attributes->>'supplier_alias',l.attributes->>'supplier_ref','') supplier_alias,
            coalesce(e.declared_fields->>'seller_id',e.declared_fields->>'supplier_id',l.attributes->>'seller_id',d.return_info->>'seller_id','') seller_id,
            coalesce(e.declared_fields->>'seller_name',d.return_info->>'seller_name','') seller_name,
            coalesce(e.declared_fields->>'seller_phone',d.return_info->>'seller_phone','') seller_phone
     from disposition_requests d
     join warehouse_items w on w.id=d.item_id and w.org_id=d.org_id
     left join order_line_item_links a on a.item_id=w.id and a.unlinked_at is null
     left join expected_items e on e.id=a.expected_item_id
     left join order_lines l on l.id=a.order_line_id
     where d.id=any($1::uuid[]) and d.org_id=$2 and d.state='requested'
       and not exists(select 1 from dispatch_batch_items bi where bi.disposition_id=d.id and bi.released_at is null)
     order by d.id for update of d,w`,
    [ids,org]
  )).rows;
  guard(rows.length===ids.length,"DISPOSITION_UNAVAILABLE","Some instructions cannot be combined or are already in an active batch.");
  await assertOrdinaryDispatch(db,rows.map(r=>r.item_id),"legacy");
  await checkLegacyExits(db,{dispositions:ids});
  const first=rows[0];
  const norm=(s:unknown)=>String(s??"").trim().replace(/\s+/g," ").toLowerCase();
  const dest=(d:Destination)=>[norm(d.recipient),norm(d.phone),norm(d.address),norm(d.member_code??"")].join("\n");
  guard(
    first.destination && rows.every(r=>r.destination && r.action===first.action && dest(r.destination)===dest(first.destination)),
    "BATCH_MISMATCH",
    "Use matching shipping instructions and identical recipient, phone, and address."
  );
  if(first.action==="return_to_seller") {
    const validReturnAuth=rows.every(r=>
      r.return_info?.requested_from_seller===true &&
      r.return_info?.customer_pays_shipping===true &&
      (!r.return_info?.deadline || new Date(r.return_info.deadline)>new Date())
    );
    guard(validReturnAuth,"BATCH_MISMATCH","All seller return items must have active seller return authorization and unexpired deadlines.");
    if(rows.length>1) {
      // Fail-closed: multi-item seller return consolidation requires verified package/order lineage and non-empty supplier identity on every item
      const allHaveVerifiedSource=rows.every(r=>
        Boolean(r.package_id) &&
        r.identity_state==="identified" &&
        Boolean(r.order_id) &&
        norm(r.supplier_alias).length>0
      );
      guard(
        allHaveVerifiedSource,
        "BATCH_MISMATCH",
        "Seller return consolidation requires verified order/package lineage and a non-empty supplier identity on every item (fail-closed when source is missing)."
      );
      const distinctSuppliers=[...new Set(rows.map(r=>norm(r.supplier_alias)))];
      guard(
        distinctSuppliers.length===1,
        "BATCH_MISMATCH",
        "Items from different declared suppliers cannot be merged into the same seller return batch."
      );
      // Guard against different sellers using the same short alias (e.g. conflicting seller_id, seller_name, or seller_phone)
      const sellerIds=rows.map(r=>norm(r.seller_id)).filter(Boolean);
      guard(
        new Set(sellerIds).size<=1 && (sellerIds.length===0 || sellerIds.length===rows.length),
        "BATCH_MISMATCH",
        "Items with conflicting or partially missing seller IDs cannot be merged into the same seller return batch."
      );
      const sellerNames=rows.map(r=>norm(r.seller_name)).filter(Boolean);
      guard(
        new Set(sellerNames).size<=1 && (sellerNames.length===0 || sellerNames.length===rows.length),
        "BATCH_MISMATCH",
        "Items with conflicting seller names cannot be merged into the same seller return batch."
      );
      const sellerPhones=rows.map(r=>norm(r.seller_phone)).filter(Boolean);
      guard(
        new Set(sellerPhones).size<=1 && (sellerPhones.length===0 || sellerPhones.length===rows.length),
        "BATCH_MISMATCH",
        "Items with conflicting seller phone numbers cannot be merged into the same seller return batch."
      );
      // Multi-parcel same-seller check: if items come from different inbound parcels, they must either belong to the same order with matching supplier identity or carry explicit matching seller_id/seller_name
      const distinctPackages=new Set(rows.map(r=>r.package_id));
      if(distinctPackages.size>1) {
        const distinctOrders=new Set(rows.map(r=>r.order_id));
        const hasExplicitSellerProof=sellerIds.length===rows.length || sellerNames.length===rows.length;
        guard(
          distinctOrders.size===1 || hasExplicitSellerProof,
          "BATCH_MISMATCH",
          "Consolidating seller returns across different inbound parcels and different orders requires explicit matching seller_id or seller_name verification."
        );
      }
    }
  }
  const batchAddressSnapshotId=first.address_snapshot_id && rows.every(r=>r.address_snapshot_id===first.address_snapshot_id)
    ? String(first.address_snapshot_id)
    : null;
  const b=await one<{id:string;revision:number}>(db,`insert into dispatch_batches(org_id,destination_snapshot,address_snapshot_id,action,revision,state) values($1,$2,$3,$4,1,'draft') returning id,revision`,[org,first.destination,batchAddressSnapshotId,first.action]);
  for(const r of rows) await db.query("insert into dispatch_batch_items(batch_id,item_id,disposition_id,org_id) values($1,$2,$3,$4)",[b.id,r.item_id,r.id,org]);
  await checkLegacyExits(db,{batch:b.id});
  if(batchAddressSnapshotId) {
    await recordAddressUsage(db,{
      orgId:org,
      addressBookId:first.address_book_id?String(first.address_book_id):null,
      addressSnapshotId:batchAddressSnapshotId,
      entityType:"dispatch_batch",
      entityId:b.id,
      actorId:actor.id,
      note:"plan_dispatch",
    });
  }
  await audit(db,actor,"plan_dispatch","dispatch_batches",b.id,{action:first.action,item_count:rows.length});
  return {batch_id:b.id,revision:b.revision};
}
// An explicit book+snapshot pair is a new selection, not a request to
// silently prefer the snapshot or to rewrite an already locked destination.
export async function checkCurrentAddressSelection(db:DB,org:string,bookId?:string,snapshotId?:string) {
  if (!bookId || !snapshotId) return;
  const entry=await db.query(`SELECT id FROM customer_address_book WHERE id=$1 AND org_id=$2
    AND status='active' AND latest_snapshot_id=$3 FOR SHARE`,[bookId,org,snapshotId]);
  guard(entry.rowCount,"ADDRESS_SNAPSHOT_MISMATCH","Select the latest snapshot of the current address.",409);
}
async function lockBatch(db:DB,id:string) {
  const first=await one(db,"select org_id from dispatch_batches where id=$1",[id]);
  await lock(db,"org:"+first.org_id);
  return one(db,"select * from dispatch_batches where id=$1 for update",[id]);
}
export async function confirmBatch(db:DB,actor:Actor,id:string,rev:number) {
  await requireCustomerActive(db,actor);
  const org=organization(actor);
  await lock(db,"org:"+org);
  const b=await one(db,"select * from dispatch_batches where id=$1 and org_id=$2 for update",[id,org]);
  revision(b.revision,rev);guard(b.state==="draft","BATCH_UNAVAILABLE","The batch was already confirmed.");
  await checkLegacyExits(db,{batch:id});
  await db.query("update dispatch_batches set state='confirmed',revision=revision+1 where id=$1",[id]);
  await audit(db,actor,"confirm_dispatch","dispatch_batches",id);
  await continueLegacyStorage(db,id,"packing",actor.id);
  return {batch_id:id,revision:rev+1};
}
const rateSchema=z.object({
  first_weight_g:z.number().int().positive(),
  first_cents:z.number().int().positive(),
  extra_step_g:z.number().int().positive(),
  extra_cents:z.number().int().nonnegative(),
  handling_cents:z.number().int().nonnegative(),
  zones:z.record(z.string(),z.object({
    first_weight_g:z.number().int().positive(),
    first_cents:z.number().int().positive(),
    extra_step_g:z.number().int().positive(),
    extra_cents:z.number().int().nonnegative(),
  })).optional(),
});
export type ParcelPlan={item_ids:string[];weight_g:number;manual_amount_cents?:number;manual_reason?:string};
export function sameItems(a:string[],b:string[]) {
  return a.length===b.length && new Set(a).size===a.length && a.every(x=>b.includes(x));
}
export async function publishShippingRate(
  db:DB,
  actor:Actor,
  input:z.infer<typeof rateSchema>
) {
  role(actor,"super_admin");
  const rules=rateSchema.parse(input);
  await lock(db,"shipping_rates");
  const nextVer=await one<{n:number}>(db,"select coalesce(max(version),0)::int+1 n from shipping_rate_versions");
  const row=await one(db,
    `insert into shipping_rate_versions(id,version,rules,effective_at,published_by)
     values($1,$2,$3,now(),$4)
     returning id,version,rules,effective_at`,
    [uuid(),nextVer.n,rules,actor.id]
  );
  await audit(db,actor,"publish_shipping_rate","shipping_rate_versions",row.id,{version:row.version});
  return row;
}
export async function calculateShippingPreview(
  db:DB,
  actor:Actor,
  input:{rate_version_id?:string;zone?:string;parcels:{weight_g:number}[]}
) {
  role(actor,"warehouse_admin","super_admin","finance");
  const rate=input.rate_version_id
    ?await one(db,"select * from shipping_rate_versions where id=$1 and effective_at<=now()",[input.rate_version_id])
    :await one(db,"select * from shipping_rate_versions where effective_at<=now() order by version desc limit 1");
  const r=rateSchema.parse(rate.rules);
  const zoneRule=(input.zone && r.zones?.[input.zone])?r.zones[input.zone]:r;
  const parcels=input.parcels.map((p,idx)=>({
    index:idx+1,
    weight_g:p.weight_g,
    amount_cents:zoneRule.first_cents+Math.ceil(Math.max(0,p.weight_g-zoneRule.first_weight_g)/zoneRule.extra_step_g)*zoneRule.extra_cents,
  }));
  const handling_cents=r.handling_cents;
  const total_cents=handling_cents+parcels.reduce((n,p)=>n+p.amount_cents,0);
  return {rate_version_id:rate.id,rate_version:rate.version,version:rate.version,zone:input.zone??"default",handling_cents,parcels,total_cents};
}
export const renewableFulfillmentQuote=`coalesce(q.expires_at<=now() and (q.accepted_at is null or (
  c.id is not null and c.applied_payment_id is null and c.free_authorization is null and not (${unresolvedQuotePayment})
)),false)`;
export const latestDispatchQuote=`not exists(select 1 from dispatch_quote_versions newer where newer.batch_id=q.batch_id and newer.revision>q.revision)`;
export const latestStorageQuote=`not exists(select 1 from storage_quotes newer where newer.disposition_id=q.disposition_id and newer.revision>q.revision)`;
// Keep the internal verification record frozen in the quote, not in the customer projection.
export const customerDispatchQuoteSnapshot=`q.snapshot-'prepaid_label_info'`;
export const pendingDispatchQuote=`b.state='quoted' and q.accepted_at is null and q.expires_at>now() and ${latestDispatchQuote}
  and not exists(select 1 from outbound_pick_pack_jobs j where j.dispatch_batch_id=b.id)`;
export const pendingStorageQuote=`d.state='requested' and q.accepted_at is null and q.expires_at>now() and ${latestStorageQuote}`;
// Called under the batch's organization lock. A reserved pickup must use
// its audited packing quote, not a stand-alone carrier freight quote.
export async function assertCarrierQuoteBatch(db:DB,batchId:string,orgId:string) {
  const pickup=await db.query(`SELECT 1 FROM outbound_pick_pack_jobs
    WHERE dispatch_batch_id=$1 AND org_id=$2 AND exit_channel=ANY($3::text[])
      AND status NOT IN ('cancelled','superseded') LIMIT 1`,[batchId,orgId,pickupChannels]);
  guard(!pickup.rowCount,"PICKUP_AUTHORIZATION_REQUIRED","Use the packing quote for this customer-arranged pickup.",409);
}
export async function quoteBatch(
  db:DB,
  actor:Actor,
  id:string,
  rev:number,
  rateId:string,
  parcels:ParcelPlan[],
  manualReason?:string
) {
  role(actor,"warehouse_admin","super_admin");
  const owner=await one<{org_id:string}>(db,"select org_id from dispatch_batches where id=$1",[id]);
  await lock(db,"org:"+owner.org_id);
  const b=await lockBatch(db,id);
  revision(b.revision,rev);
  await assertCarrierQuoteBatch(db,id,b.org_id);
  const previous=b.state==="quoted"?await one<{renewable:boolean;charge_id:string|null}>(db,`select ${renewableFulfillmentQuote} renewable,c.id charge_id
    from dispatch_quote_versions q left join charge_items c on c.dispatch_quote_id=q.id
    where q.batch_id=$1 order by q.revision desc limit 1`,[id]):null;
  guard(b.state==="confirmed"||previous?.renewable,"BATCH_UNAVAILABLE","Quote a confirmed batch or replace an expired quote with no unresolved payment.");
  const items=(await db.query("select item_id from dispatch_batch_items where batch_id=$1 and released_at is null",[id])).rows.map(r=>r.item_id);
  guard(parcels.length<=50 && sameItems(parcels.flatMap(p=>p.item_ids),items),"PACK_MISMATCH","The quote must cover the exact authorized items.");
  const rate=await one(db,"select * from shipping_rate_versions where id=$1 and effective_at<=now()",[rateId]);
  const r=rateSchema.parse(rate.rules);
  const planned=parcels.map(p=>{
    if(p.manual_amount_cents!==undefined) {
      const reason=(p.manual_reason ?? manualReason ?? "").trim();
      guard(reason.length>=4,"MANUAL_REASON_REQUIRED","Provide a reason for out-of-rule manual parcel pricing.",422);
      guard(Number.isInteger(p.manual_amount_cents) && p.manual_amount_cents>=0,"INVALID_AMOUNT","Manual parcel amount must be non-negative.",422);
      return {
        item_ids:p.item_ids,
        weight_g:p.weight_g,
        amount_cents:p.manual_amount_cents,
        manual_override:true,
        manual_reason:reason,
      };
    }
    return {
      item_ids:p.item_ids,
      weight_g:p.weight_g,
      amount_cents:r.first_cents+Math.ceil(Math.max(0,p.weight_g-r.first_weight_g)/r.extra_step_g)*r.extra_cents,
    };
  });
  await checkLegacyExits(db,{batch:id});
  const total=r.handling_cents+planned.reduce((n,p)=>n+p.amount_cents,0);
  const nextQuoteRev=(await one<{n:number}>(db,"select coalesce(max(revision),0)::int+1 n from dispatch_quote_versions where batch_id=$1",[id])).n;
  const nextBatchRev=Math.max(rev+1,nextQuoteRev);
  if(previous?.charge_id) await voidExpiredFulfillmentCharge(db,actor,previous.charge_id);
  const validity=await newQuoteValidity(db,"dispatch");
  const q=await one(db,`insert into dispatch_quote_versions(batch_id,revision,rate_version_id,snapshot,amount_cents,expires_at)
    values($1,$2,$3,$4,$5,$6) returning id as quote_id,revision,amount_cents`,
    [id,nextBatchRev,rateId,{parcels:planned,handling_cents:r.handling_cents,destination:b.destination_snapshot,quote_validity:validity.snapshot,...(manualReason?{manual_reason:manualReason.trim()}:{})},total,validity.expires_at]);
  await db.query("update dispatch_batches set state='quoted',revision=$2 where id=$1",[id,nextBatchRev]);
  await audit(db,actor,"quote_batch","dispatch_batches",id,{quote_id:q.quote_id,revision:q.revision});
  await continueLegacyStorage(db,id,"customer",actor.id);
  await event(db,"dispatch.quoted",{batch_id:id,quote_id:q.quote_id});
  return q;
}
async function voidExpiredFulfillmentCharge(db:DB,actor:Actor,id:string) {
  const {rowCount}=await db.query("update charge_items set voided_at=now() where id=$1 and voided_at is null",[id]);
  if(rowCount) await audit(db,actor,"void_expired_fulfillment_charge","charge_items",id);
}
export async function acceptQuote(db:DB,actor:Actor,id:string,rev:number) {
  const org=organization(actor);await lock(db,"org:"+org);
  const q=(await db.query(`select q.*,q.expires_at>now() valid,b.state batch_state
    from dispatch_quote_versions q join dispatch_batches b on b.id=q.batch_id where q.id=$1 and b.org_id=$2 for update of q,b`,[id,org])).rows[0];
  if(!q) {
    const storage=await one(db,`select q.*,q.expires_at>now() valid,d.state,d.org_id from storage_quotes q join disposition_requests d
      on d.id=q.disposition_id where q.id=$1 and d.org_id=$2 for update of q,d`,[id,org]);
    revision(storage.revision,rev);
    const latest=(await one<{id:string}>(db,"select id from storage_quotes where disposition_id=$1 order by revision desc limit 1",[storage.disposition_id])).id;
    guard(storage.valid && !storage.accepted_at && storage.state==="requested" && id===latest,"QUOTE_EXPIRED","Review the current quote.");
    await db.query("update storage_quotes set accepted_at=now() where id=$1",[id]);
    return one(db,`insert into charge_items(org_id,purpose,storage_quote_id,amount_cents,currency,snapshot) values($1,'storage',$2,$3,'USD',$4)
      returning id as charge_item_id,amount_cents,currency`,[org,id,storage.amount_cents,storage.snapshot]);
  }
  revision(q.revision,rev);
  guard(!await hasPackingJob(db,q.batch_id),"DISPATCH_UNIFIED_BILLING_REQUIRED",
    "Use the shipment's billing statement instead of accepting a separate freight charge.",409);
  const latestQuote=(await one<{id:string}>(db,"select id from dispatch_quote_versions where batch_id=$1 order by revision desc limit 1",[q.batch_id])).id;
  guard(q.valid && !q.accepted_at && q.batch_state==="quoted" && q.id===latestQuote,"QUOTE_EXPIRED","Review the current quote.");
  await checkLegacyExits(db,{batch:q.batch_id});
  await db.query("update dispatch_quote_versions set accepted_at=now() where id=$1",[id]);
  const charge=await one(db,`insert into charge_items(org_id,purpose,dispatch_quote_id,amount_cents,currency,snapshot) values($1,'dispatch',$2,$3,'USD',$4)
    returning id as charge_item_id,amount_cents,currency`,[org,id,q.amount_cents,q.snapshot]);
  const allocations=(await db.query(`select l.order_id,count(*)::int n from dispatch_batch_items bi
    left join order_line_item_links a on a.item_id=bi.item_id and a.unlinked_at is null left join order_lines l on l.id=a.order_line_id
    where bi.batch_id=$1 and bi.released_at is null group by l.order_id`,[q.batch_id])).rows as {order_id:string|null;n:number}[];
  const size=allocations.reduce((n,a)=>n+a.n,0);
  const parts=allocations.map(a=>({...a,cents:Math.floor(q.amount_cents*a.n/size),remainder:q.amount_cents*a.n%size}))
    .sort((a,b)=>b.remainder-a.remainder || (a.order_id??"").localeCompare(b.order_id??""));
  const remain=q.amount_cents-parts.reduce((n,a)=>n+a.cents,0);
  for(const [i,a] of parts.entries()) if(a.order_id) await db.query("insert into charge_allocations values($1,$2,$3)",[charge.charge_item_id,a.order_id,a.cents+Number(i<remain)]);
  await audit(db,actor,"accept_dispatch_quote","dispatch_quote_versions",id);
  return charge;
}
export async function storageQuote(db:DB,actor:Actor,id:string,input?:{days?:number}) {
  role(actor,"warehouse_admin","super_admin");
  const owner=await one<{org_id:string}>(db,"select org_id from disposition_requests where id=$1",[id]);
  await lock(db,"org:"+owner.org_id);
  const d=await one(db,"select * from disposition_requests where id=$1 and action='retain' and state='requested' for update",[id]);
  const existing=(await db.query<{revision:number;renewable:boolean;charge_id:string|null}>(
    `select q.revision,${renewableFulfillmentQuote} renewable,c.id charge_id from storage_quotes q
     left join charge_items c on c.storage_quote_id=q.id where q.disposition_id=$1 order by q.revision desc limit 1`,
    [id]
  )).rows[0];
  guard(!existing || existing.renewable,"QUOTE_ACTIVE","This request already has a valid quote or an unresolved payment.");
  const days=input?.days ?? (typeof d.return_info?.days==="number"?Number(d.return_info.days):30);
  guard(Number.isInteger(days) && days>=1 && days<=365,"INVALID_STORAGE_DAYS","Choose a valid storage extension period.",422);
  const price=await one<{value:unknown}>(db,"select value from app_config where key='storage.daily_cents'");
  const amount=z.number().int().positive().parse(price.value)*days;
  const nextRev=(existing?.revision??0)+1;
  if(existing?.charge_id) await voidExpiredFulfillmentCharge(db,actor,existing.charge_id);
  const validity=await newQuoteValidity(db,"storage");
  const q=await one(db,`insert into storage_quotes(disposition_id,revision,snapshot,amount_cents,expires_at)
    values($1,$2,$3,$4,$5) returning id as quote_id,revision,amount_cents`,[id,nextRev,{days,quote_validity:validity.snapshot},amount,validity.expires_at]);
  await audit(db,actor,"quote_storage","disposition_requests",id,{revision:nextRev,days});
  await event(db,"storage.quoted",{org_id:d.org_id,item_id:d.item_id,quote_id:q.quote_id});
  return q;
}

export async function readDispatchBatch(db:DB,actor:Actor,id:string) {
  const org=organization(actor);
  const batch=await one(db,`select b.id,b.action,b.state,b.revision,b.destination_snapshot,b.address_snapshot_id,
      (select case when j.exit_channel=any($3::text[]) then j.exit_channel end from outbound_pick_pack_jobs j
       where j.org_id=b.org_id and j.dispatch_batch_id=b.id
       order by (j.status in ('cancelled','superseded')), j.created_at desc,j.id desc limit 1) pickup_channel
      from dispatch_batches b where b.id=$1 and b.org_id=$2`,[id,org,pickupChannels]);
  const items=(await db.query(
    `select bi.item_id,bi.disposition_id,bi.released_at,w.code,w.custody_state,o.id order_id,o.public_no order_no,
            exists(select 1 from shipment_items si join shipments s on s.id=si.shipment_id where si.batch_id=bi.batch_id and si.item_id=bi.item_id and s.shipped_at is not null) shipped
     from dispatch_batch_items bi join warehouse_items w on w.id=bi.item_id and w.org_id=bi.org_id
     left join order_line_item_links a on a.item_id=w.id and a.unlinked_at is null
     left join order_lines l on l.id=a.order_line_id left join orders o on o.id=l.order_id
     where bi.batch_id=$1 and bi.org_id=$2 order by w.code`,
    [id,org]
  )).rows;
  const quotes=(await db.query(
    `select q.id,q.revision,q.amount_cents,q.expires_at,q.accepted_at,${customerDispatchQuoteSnapshot} snapshot,
       c.id charge_item_id,c.applied_payment_id,c.voided_at
     from dispatch_quote_versions q left join charge_items c on c.dispatch_quote_id=q.id and c.org_id=$2
     where q.batch_id=$1 order by q.revision desc`,
    [id,org]
  )).rows;
  const shipments=(await db.query(
    `select s.id,s.revision,s.state,s.weight_g,s.carrier_code,s.tracking_norm,s.shipped_at,s.returned_at,
       ${customerShipmentReceiptFields}
     from shipments s join dispatch_batches b on b.id=s.batch_id and b.org_id=$2 ${customerShipmentReceiptJoin}
     where s.batch_id=$1 order by s.shipped_at nulls first,s.id`,
    [id,org]
  )).rows;
  return {...batch,batch,items,quotes,shipments};
}

export async function amendDispatchBatch(
  db:DB,
  actor:Actor,
  id:string,
  input:{revision:number;destination?:Destination;address_book_id?:string;address_snapshot_id?:string;remove_item_ids?:string[];reason:string}
) {
  await requireCustomerActive(db,actor);
  const org=organization(actor);
  await lock(db,"org:"+org);
  const job=(await db.query<{id:string; org_id:string; dispatch_batch_id:string; active_receivable_ids:string[];exit_channel:string}>(
    `SELECT id,org_id,dispatch_batch_id,active_receivable_ids,exit_channel FROM outbound_pick_pack_jobs
       WHERE dispatch_batch_id=$1 AND org_id=$2 AND status NOT IN ('cancelled','superseded') FOR UPDATE`,
    [id,org])).rows[0];
  const b=await one(db,"select * from dispatch_batches where id=$1 and org_id=$2 for update",[id,org]);
  revision(b.revision,input.revision);
  guard(["draft","confirmed","quoted","paid"].includes(b.state),"BATCH_UNAVAILABLE","This dispatch batch can no longer be amended.");

  const members=(await db.query<{item_id:string;disposition_id:string;released_at:Date|null;shipped:boolean;packed_shipment_id:string|null}>(
    `select bi.item_id,bi.disposition_id,bi.released_at,
            exists(select 1 from shipment_items si join shipments s on s.id=si.shipment_id where si.batch_id=bi.batch_id and si.item_id=bi.item_id and s.shipped_at is not null) shipped,
            (select s.id from shipment_items si join shipments s on s.id=si.shipment_id where si.batch_id=bi.batch_id and si.item_id=bi.item_id and s.shipped_at is null limit 1) packed_shipment_id
     from dispatch_batch_items bi
     where bi.batch_id=$1
       and (bi.released_at is null or exists(select 1 from shipment_items si join shipments s on s.id=si.shipment_id where si.batch_id=bi.batch_id and si.item_id=bi.item_id and s.shipped_at is not null))
     for update of bi`,
    [id]
  )).rows;

  const removeSet=new Set(input.remove_item_ids??[]);
  const hasAddressUpdate=Boolean(input.destination||input.address_book_id||input.address_snapshot_id);
  guard(removeSet.size>0||hasAddressUpdate,"AMENDMENT_UNCHANGED","Select items to remove or provide a new destination.",422);
  for(const remId of removeSet) {
    const m=members.find(x=>x.item_id===remId);
    guard(m,"PACK_MISMATCH","Select items that are currently active in this batch.");
    guard(!m.shipped,"SHIPMENT_ALREADY_HANDED_OVER","Items already handed over to a carrier cannot be removed or modified.");
  }
  let nextDestination:Record<string,unknown>|null=input.destination??null;
  let nextBookId:string|null=null;
  let nextSnapshotId:string|null=null;
  if(hasAddressUpdate) {
    guard(!members.some(m=>m.shipped),"SHIPMENT_ALREADY_HANDED_OVER","Cannot change the batch destination after a parcel has been handed over; remove or re-batch unshipped items instead.");
    if(input.address_book_id || input.address_snapshot_id) {
      await checkCurrentAddressSelection(db,org,input.address_book_id,input.address_snapshot_id);
      const resolved=await resolveAddressForDispatch(db,org,b.action,{
        address_book_id:input.address_book_id,
        address_snapshot_id:input.address_snapshot_id,
      });
      nextDestination=resolved.destination;
      nextBookId=resolved.address_book_id;
      nextSnapshotId=resolved.address_snapshot_id;
    } else if(input.destination) {
      guard(
        Boolean(input.destination.recipient?.trim() && input.destination.phone?.trim() && input.destination.address?.trim()),
        "DESTINATION_INCOMPLETE","Provide the recipient, phone number, and full shipping address.",422
      );
      guard(!/[*＊]{2,}/.test(input.destination.phone),"MASKED_PHONE_NOT_DISPATCHABLE","Confirm the complete phone number.",422);
      if(b.action==="to_forwarder"&&input.destination.member_code!==undefined)
        guard(input.destination.member_code.trim(),"DESTINATION_INCOMPLETE","Check the original forwarder address.",422);
    }
  }

  if(job) {
    const {isPickup}=await import("./pickup-authorization");
    if(isPickup(job.exit_channel)) {
      guard(!hasAddressUpdate && members.filter(m=>!m.shipped).every(m=>removeSet.has(m.item_id)),
        "PICKUP_APPOINTMENT_INVALID","Cancel only the entire uncollected remainder.",409);
      const unconfirmed=await db.query(`SELECT FROM receivable_obligations o
        JOIN billing_statement_items line ON line.obligation_id=o.id
        JOIN billing_payment_intents pi ON pi.statement_id=line.statement_id
        WHERE o.dispatch_batch_id=$1 AND pi.state IN ('requires_payment','processing') LIMIT 1`,[id]);
      guard(!unconfirmed.rowCount,"DISPATCH_PAYMENT_IN_PROGRESS_OR_PAID","Resolve the current pickup checkout first.",409);
      if(b.state==="paid" || members.some(m=>m.shipped) ||
        (await db.query("SELECT FROM receivable_obligations WHERE dispatch_batch_id=$1 AND paid_cents>0 LIMIT 1",[id])).rowCount){
        const {cancelSettledPickup}=await import("./pickup-cancellation");
        return cancelSettledPickup(db,actor,job,[...removeSet],input.reason);
      }
    }
    guard(!members.some(m=>m.shipped),"SHIPMENT_ALREADY_HANDED_OVER","Cannot change a partly shipped packing job.",409);
    guard(b.state!=="paid","DISPATCH_PAYMENT_IN_PROGRESS_OR_PAID","Resolve the settled dispatch before changing this request.",409);
    const {amendCustomerPacking}=await import("./outbound-packing");
    await amendCustomerPacking(db,actor,job,{
      remove:[...removeSet],destination:nextDestination,snapshotId:nextSnapshotId,reason:input.reason,
      cancelled:members.every(m=>removeSet.has(m.item_id)),
    });
  } else if (b.state!=="draft") {
    // Restore a proven pre-upgrade paid hold before returning responsibility
    // to the customer. Never price the intervening warehouse wait as unpaid.
    if (b.state==="paid") await continueLegacyStorage(db,id,"handover",actor.id);
    await continueLegacyStorage(db,id,"customer",actor.id);
  }

  // Unpack any unshipped packed shipments if items or destination change
  const unshippedShipments=[...new Set(members.filter(m=>!m.shipped && m.packed_shipment_id).map(m=>m.packed_shipment_id!))];
  let unpackedEvidence:{id:string;shipment_id:string}[]=[];
  if(unshippedShipments.length>0) {
    unpackedEvidence=(await db.query<{id:string;shipment_id:string}>(
      "select id,shipment_id from media_assets where shipment_id=any($1::uuid[]) for update",[unshippedShipments]
    )).rows;
    await db.query("update media_assets set shipment_id=null where id=any($1::uuid[])",[unpackedEvidence.map(media=>media.id)]);
    await db.query("delete from shipment_items where shipment_id=any($1::uuid[])",[unshippedShipments]);
    await db.query("delete from shipments where id=any($1::uuid[]) and shipped_at is null",[unshippedShipments]);
  }

  for(const remId of removeSet) {
    await db.query("update dispatch_batch_items set released_at=now() where batch_id=$1 and item_id=$2 and released_at is null",[id,remId]);
  }
  if(nextDestination) {
    const activeDispIds=members.filter(m=>!removeSet.has(m.item_id)).map(m=>m.disposition_id);
    if(activeDispIds.length>0) {
      await db.query(
        `update disposition_requests
         set destination=$2,
             address_book_id=$3,
             address_snapshot_id=$4,
             revision=revision+1
         where id=any($1::uuid[])`,
        [activeDispIds,nextDestination,nextBookId,nextSnapshotId],
      );
    }
  }

  // Expire any unaccepted quotes and void any unpaid charges on this batch
  await db.query("update dispatch_quote_versions set expires_at=least(expires_at,now()) where batch_id=$1 and accepted_at is null",[id]);
  await db.query(
    `update charge_items c set voided_at=now() from dispatch_quote_versions q
     where c.dispatch_quote_id=q.id and q.batch_id=$1 and c.applied_payment_id is null and c.voided_at is null`,
    [id]
  );

  // If the batch had a paid charge, create a reconciliation/refund ticket for the unshipped change
  const paidCharge=(await db.query<{id:string;applied_payment_id:string;amount_cents:number}>(
    `select c.id,c.applied_payment_id,c.amount_cents from charge_items c join dispatch_quote_versions q on q.id=c.dispatch_quote_id
     where q.batch_id=$1 and c.applied_payment_id is not null and c.voided_at is null order by q.revision desc limit 1`,
    [id]
  )).rows[0];
  let refundTicketNo:string|null=null;
  if(paidCharge) {
    refundTicketNo=code("PAY-");
    await db.query(
      `insert into tickets(id,public_no,org_id,category,subject,details)
       values($1,$2,$3,'payment_refund',$4,$5)`,
      [
        uuid(),
        refundTicketNo,
        org,
        "Reconcile paid dispatch batch amendment",
        {
          batch_id:id,
          charge_item_id:paidCharge.id,
          payment_id:paidCharge.applied_payment_id,
          removed_item_ids:[...removeSet],
          destination_changed:Boolean(nextDestination),
          reason:input.reason.trim(),
        },
      ]
    );
  }

  const remainingUnshipped=members.filter(m=>!m.shipped && !removeSet.has(m.item_id));
  const anyShipped=members.some(m=>m.shipped);
  const nextState=remainingUnshipped.length===0?(anyShipped?"completed":"cancelled"):(b.state==="draft"?"draft":"confirmed");
  const nextRev=b.revision+1;
  await db.query(
    `update dispatch_batches
     set destination_snapshot=coalesce($2,destination_snapshot),
         address_snapshot_id=case when $2::jsonb is not null then $3 else address_snapshot_id end,
         state=$4,
         revision=$5
     where id=$1`,
    [id,nextDestination,nextSnapshotId,nextState,nextRev]
  );
  if(!job && nextDestination) {
    const reviewedCount=await checkLegacyExits(db,{batch:id},actor);
    if(b.action==="to_forwarder"&&!nextSnapshotId&&!input.destination?.member_code)
      guard(reviewedCount>0&&reviewedCount===remainingUnshipped.length,"DESTINATION_INCOMPLETE",
        "Use a confirmed forwarder address or renew the affected approvals.",422);
  }
  if(nextSnapshotId) {
    await recordAddressUsage(db,{
      orgId:org,
      addressBookId:nextBookId,
      addressSnapshotId:nextSnapshotId,
      entityType:"dispatch_batch",
      entityId:id,
      actorId:actor.id,
      note:"amend_dispatch_batch",
    });
  }
  await audit(db,actor,"amend_dispatch_batch","dispatch_batches",id,{
    removed_item_ids:[...removeSet],
    unpacked_evidence:unpackedEvidence,
    destination_changed:Boolean(nextDestination),
    address_snapshot_changed:Boolean(nextSnapshotId),
    next_state:nextState,
    refund_ticket_no:refundTicketNo,
  });
  return {batch_id:id,state:nextState,revision:nextRev,refund_ticket_no:refundTicketNo,refund_ticket_id:refundTicketNo};
}

export async function checkStorageReminders(db:DB) {
  const {rows}=await db.query<{item_id:string;code:string;org_id:string;storage_until:Date;user_id:string}>(
    `select w.id item_id,w.code,w.org_id,w.storage_until,m.user_id
     from warehouse_items w
     join memberships m on m.org_id=w.org_id
     where w.custody_state in ('received','stored')
       and w.parent_item_id is null
       and w.storage_until is not null
       and w.storage_until<=now()+interval '3 days'
       and not exists(select 1 from disposition_requests d where d.item_id=w.id and d.state='requested')`
  );
  let sent=0;
  for(const r of rows) {
    const round=r.storage_until<=new Date()?"expired":"expiring_3d";
    const periodKey=`storage:${r.item_id}:${r.storage_until.toISOString().slice(0,10)}:${round}`;
    const inserted=await db.query(
      `insert into notifications(id,user_id,template,locale,payload,dedupe_key)
       values($1,$2,'storage.reminder','en',$3,$4)
       on conflict(dedupe_key) do nothing
       returning id`,
      [uuid(),r.user_id,{item_id:r.item_id,item_code:r.code,storage_until:r.storage_until,round,period_key:periodKey},periodKey]
    );
    if(inserted.rowCount) sent++;
  }
  return {reminded:sent,sent_count:sent};
}
export const effectiveDispatchCharge=`c.voided_at is null and (c.free_authorization is not null or exists(select 1 from payments p
    where p.id=c.applied_payment_id and p.state='succeeded' and not exists(select 1 from payment_disputes d where d.payment_id=p.id and d.state<>'resolved_by_staff')
    and not exists(select 1 from refunds r where r.payment_id=p.id and r.state in ('approved','succeeded'))))
    and not exists(select 1 from charge_allocations ca join inspection_quotes iq on iq.order_id=ca.order_id
      join charge_items ic on ic.inspection_quote_id=iq.id join payments ip on ip.charge_item_id=ic.id
      join payment_disputes idisp on idisp.payment_id=ip.id where ca.charge_id=c.id and idisp.state<>'resolved_by_staff')`;
async function paidBatch(db:DB,b:{id:string}) {
  const q=(await db.query(`select q.*,c.id charge_id,
       case when p.funds_received_at is not null then greatest(q.accepted_at,p.funds_received_at)
            when pg_input_is_valid(c.free_authorization->>'authorized_at','timestamptz')
              then (c.free_authorization->>'authorized_at')::timestamptz
            when c.applied_payment_id is not null then
             (select max(at) from audit_events where entity_id=c.id and action='payment_confirmed') end settled_at
    from dispatch_quote_versions q join charge_items c on c.dispatch_quote_id=q.id
    left join payments p on p.id=c.applied_payment_id and p.charge_item_id=c.id
    where q.batch_id=$1 and q.revision=(select max(revision) from dispatch_quote_versions where batch_id=$1)
      and ${effectiveDispatchCharge}
    order by q.revision desc limit 1`,[b.id])).rows[0];
  guard(q,"SHIPMENT_BLOCKED","The dispatch payment has an active dispute or refund block.");
  return q;
}
// A legacy batch carries an accepted charge rather than a pick-pack job.
// Five-mode quoting also serves modern jobs: never apply both lifecycles.
export async function hasPackingJob(db:DB,batchId:string) {
  return Boolean((await db.query("SELECT 1 FROM outbound_pick_pack_jobs WHERE dispatch_batch_id=$1 LIMIT 1",[batchId])).rowCount);
}

export async function continueLegacyStorage(db:DB,batchId:string,phase:"packing"|"customer"|"handover",actorId:string|null) {
  const batch=await lockBatch(db,batchId);
  if(await hasPackingJob(db,batchId)) return;
  const {prepareOutboundStorage,setOutboundStoragePhase,unmarkedOutboundClocks}=await import("./ordinary-storage");
  let effectiveAt:Date|undefined;
  if(phase==="handover") {
    guard(batch.state==="paid","SHIPMENT_BLOCKED","Verify this dispatch payment before handover.");
    const q=await paidBatch(db,{id:batchId});
    effectiveAt=q.settled_at;
    guard(effectiveAt && q.accepted_at && Number.isFinite(effectiveAt.getTime()),"HANDOVER_EVIDENCE_REQUIRED",
      "Verify the accepted quote and payment or approved exemption timestamp before dispatch.",409);
    // Pre-upgrade paid batches may have no custody marker. Only replay the
    // provable initial pause on an unambiguous, single-quote history. Never
    // bill at today's date for a warehouse wait after payment.
    const older=await unmarkedOutboundClocks(db,batch.org_id,batchId);
    if(older.length) {
      const proof=await one<{confirmed:Date|null;quoted:Date|null;ambiguous:boolean}>(db,
        `SELECT max(at) FILTER (WHERE action='confirm_dispatch' AND actor_type='customer') AS confirmed,
          max(at) FILTER (WHERE action IN ('quote_batch','quote_batch_five_mode_freight') AND actor_type='staff' AND after->>'quote_id'=$2) AS quoted,
          count(*) FILTER (WHERE action='amend_dispatch_batch')>0 OR
          count(*) FILTER (WHERE action='confirm_dispatch' AND actor_type='customer')<>1 OR
          count(*) FILTER (WHERE action IN ('quote_batch','quote_batch_five_mode_freight'))<>1 AS ambiguous
         FROM audit_events WHERE entity_type='dispatch_batches' AND entity_id=$1`,[batchId,q.id]);
      guard(!proof.ambiguous && proof.confirmed && proof.quoted && proof.confirmed<=proof.quoted &&
        proof.quoted<=q.accepted_at && q.accepted_at<=effectiveAt && older.every(c=>c.free_started_at<=proof.confirmed!),
        "HANDOVER_EVIDENCE_REQUIRED","Verify the historical request, quote and paid custody intervals before release.",409);
      const ids=older.map(c=>c.id);
      await setOutboundStoragePhase(db,await prepareOutboundStorage(db,batch.org_id,batchId,ids,proof.confirmed),"packing",null);
      await setOutboundStoragePhase(db,await prepareOutboundStorage(db,batch.org_id,batchId,ids,proof.quoted),"customer",null);
    }
  }
  const boundary=await prepareOutboundStorage(db,batch.org_id,batchId,undefined,effectiveAt);
  await setOutboundStoragePhase(db,boundary,phase,actorId);
}

// The HTTP boundary may commit ONLY this pre-release refusal. Physical
// inventory, evidence, tracking, success idempotency and shipping events have
// not been touched. Every other failure still rolls back the entire request.
export class LegacyCustodyHold extends Problem {}

async function legacyReleaseObligations(db:DB,batchId:string,orgId:string,itemIds:string[]) {
  const rows=(await db.query<{id:string;settled:boolean}>(
    `SELECT o.id, (o.state='paid' AND (o.applied_payment_intent_id IS NOT NULL OR o.free_authorization IS NOT NULL)
         AND NOT EXISTS (SELECT 1 FROM billing_refund_allocations a JOIN billing_refunds r ON r.id=a.refund_id
           WHERE a.obligation_id=o.id AND r.state='approved')
         AND NOT EXISTS (SELECT 1 FROM billing_payment_allocations a JOIN billing_disputes d ON d.payment_intent_id=a.payment_intent_id
           WHERE a.obligation_id=o.id AND d.state NOT IN ('won','warning_closed','resolved_by_staff'))) AS settled
       FROM receivable_obligations o WHERE o.org_id=$1 AND (o.dispatch_batch_id=$2 OR o.warehouse_item_id=ANY($3::uuid[]))
         AND o.voided_at IS NULL AND o.state NOT IN ('cancelled','superseded')
       ORDER BY o.id FOR UPDATE`,[orgId,batchId,itemIds])).rows;
  if (!rows.every(r=>r.settled)) throw new LegacyCustodyHold("UNPAID_NEW_OBLIGATIONS_BLOCK_DISPATCH",
    "Resolve outstanding, disputed or refunded item and batch charges before handover.");
  const {openStorageLedgers}=await import("./ordinary-storage");
  const ledgers=await openStorageLedgers(db,{orgId,itemIds});
  if (ledgers.some(c=>c.review)) throw new LegacyCustodyHold("STORAGE_LEDGER_REVIEW_REQUIRED",
    "Verify the original waiting terms and storage adjustments before release.");
  if (ledgers.some(c=>c.net_cents>0)) throw new LegacyCustodyHold("OVERDUE_STORAGE_UNPAID_BLOCKS_DISPATCH",
    "Bill and settle or approve a waiver for outstanding storage entries before release.");
  return rows.map(r=>r.id);
}

async function assertItemsNotBlockedByOrderOrDispute(db:DB,itemIds:string[]) {
  await assertOrdinaryDispatch(db,itemIds,"release");
  await assertItemsOutsideQuarantine(db,itemIds,"SHIPMENT_BLOCKED");
  await assertItemNotFrozen(db,itemIds,"SHIPMENT_BLOCKED");
  const blocked=(await db.query(`select 1 from order_line_item_links a join order_lines l on l.id=a.order_line_id join orders o on o.id=l.order_id
    where a.item_id=any($1::uuid[]) and a.unlinked_at is null and (o.state='on_hold' or
    exists(select 1 from order_blocks ob where ob.order_id=o.id and ob.resolved_at is null and ${activeDispatchBlockSql("a.item_id")})
    or exists(select 1 from inspection_quotes iq join charge_items c on c.inspection_quote_id=iq.id
      join payments p on p.charge_item_id=c.id join payment_disputes d on d.payment_id=p.id
      where iq.order_id=o.id and d.state<>'resolved_by_staff'))`,[itemIds])).rowCount;
  guard(!blocked,"SHIPMENT_BLOCKED","A linked inspection or payment has an active block.");
}
async function checkLegacyWarehouseScope(db:DB,actor:Actor,batchId:string,orgId:string) {
  const {resolveScopedWarehouses}=await import("./label-templates");
  const scoped=await resolveScopedWarehouses(db,actor);
  if (scoped===null) return;
  // Storage reconciliation touches all remaining clocks, not just this box.
  const items=await db.query<{warehouse_id:string|null}>(
    `SELECT coalesce(sl.warehouse_id,p.warehouse_id) AS warehouse_id
       FROM dispatch_batch_items bi JOIN warehouse_items w ON w.id=bi.item_id AND w.org_id=bi.org_id
       LEFT JOIN storage_locations sl ON sl.id=w.location_id LEFT JOIN packages p ON p.id=w.package_id
      WHERE bi.batch_id=$1 AND bi.org_id=$2 AND bi.released_at IS NULL ORDER BY w.id FOR UPDATE OF w`,
    [batchId,orgId]);
  guard(items.rows.length && items.rows.every(r=>r.warehouse_id && scoped.includes(r.warehouse_id)),
    "WAREHOUSE_SCOPE_DENIED","Check warehouse access before handling this dispatch.",403);
}
async function shipEvidence(db:DB,actor:Actor,shipmentId:string,org:string,ids:string[]) {
  for(const id of [...new Set(ids)].sort()) {
    const m=await one(db,`select id,org_id,shipment_id from media_assets where id=$1 and uploaded_by=$2 and kind='dispatch' and status='ready' for update`,[id,actor.id]);
    guard((!m.shipment_id || m.shipment_id===shipmentId)&&(!m.org_id||m.org_id===org),"EVIDENCE_MISMATCH","Photo is attached to a different shipment.");
    await db.query("update media_assets set org_id=$2,shipment_id=$3 where id=$1",[id,org,shipmentId]);
  }
}
export async function packShipment(db:DB,actor:Actor,id:string,input:{revision:number;quote_id:string;item_ids:string[];weight_g:number;packed_media_ids:string[];operation_note?:string}) {
  role(actor,"warehouse_admin","super_admin");
  const b=await lockBatch(db,id);revision(b.revision,input.revision);
  guard(b.state==="paid","BATCH_UNAVAILABLE","Confirm payment before packing.");
  guard(!await hasPackingJob(db,id),"SHIPMENT_BLOCKED","Use the existing sealed-carton dispatch path.");
  await checkLegacyWarehouseScope(db,actor,b.id,b.org_id);
  const q=await paidBatch(db,b as {id:string});
  guard(q.id===input.quote_id && q.snapshot.parcels.some((p:ParcelPlan)=>sameItems(p.item_ids,input.item_ids) && p.weight_g===input.weight_g),
    "PACK_MISMATCH","Match the quoted parcel contents and weight.");
  await assertItemsNotBlockedByOrderOrDispute(db,input.item_ids);
  await checkLegacyExits(db,{batch:id,items:input.item_ids});
  await continueLegacyStorage(db,id,"handover",actor.id);
  const sh=await one<{id:string;revision:number}>(db,`insert into shipments(batch_id,weight_g,state,packed_media_ids) values($1,$2,'packed',$3) returning id,revision`,[id,input.weight_g,input.packed_media_ids]);
  await shipEvidence(db,actor,sh.id,b.org_id,input.packed_media_ids);
  for(const item of input.item_ids) {
    await one(db,"select id from warehouse_items where id=$1 and org_id=$2 and custody_state in ('received','stored') for update",[item,b.org_id]);
    await db.query("insert into shipment_items(shipment_id,batch_id,item_id) values($1,$2,$3)",[sh.id,id,item]);
  }
  const note=input.operation_note?.trim();
  await audit(db,actor,"pack_shipment","shipments",sh.id,note?{body:note}:undefined);
  return {shipment_id:sh.id,revision:sh.revision};
}
// TASK-170/T107: historical single-unit returns have no inspection against
// which to identify the unit. Pending alone is never an ownership proof.
async function authorizedOriginalReturn(db:DB,shipmentId:string,itemId:string,quoteId:string) {
  const proof=await db.query(
    `SELECT w.id FROM shipments s
       JOIN dispatch_batches b ON b.id=s.batch_id AND b.action='return_to_seller' AND b.state='paid'
       JOIN dispatch_quote_versions q ON q.id=$3 AND q.batch_id=b.id AND q.accepted_at IS NOT NULL
       JOIN dispatch_batch_items bi ON bi.batch_id=b.id AND bi.item_id=$2 AND bi.released_at IS NULL
       JOIN warehouse_items w ON w.id=bi.item_id AND w.org_id=b.org_id
       JOIN storage_locations loc ON loc.id=w.location_id AND loc.zone NOT IN ('quarantine','unmatched')
       JOIN packages p ON p.id=w.package_id AND p.org_id=w.org_id AND p.received_at<=w.received_at
       JOIN disposition_requests d ON d.id=bi.disposition_id AND d.org_id=w.org_id AND d.item_id=w.id
       JOIN package_advices a ON a.id=p.advice_id AND a.org_id=w.org_id AND a.user_id=d.created_by
       JOIN memberships m ON m.user_id=d.created_by AND m.org_id=w.org_id
      WHERE s.id=$1 AND s.state='packed' AND p.state IN ('checked_in','stored')
        AND w.identity_state='pending' AND w.condition_state IN ('unchecked','good')
        AND w.commission_state='uncommissioned' AND w.service_group_id IS NULL
        AND w.item_kind='physical_unit' AND w.parent_item_id IS NULL
        AND NOT EXISTS (SELECT 1 FROM order_line_item_links l WHERE l.item_id=w.id)
        AND NOT EXISTS (SELECT 1 FROM dispatch_batch_items other WHERE other.batch_id=b.id AND other.item_id<>w.id)
        AND NOT EXISTS (SELECT 1 FROM stocktake_items st WHERE st.item_id=w.id AND st.actual_location IS NULL
          AND st.state IN ('investigating','adjusted','recount_required'))
        AND d.state='requested' AND d.action=b.action AND d.destination=b.destination_snapshot
        AND q.snapshot->'destination'=d.destination
        AND d.return_info @> '{"requested_from_seller":true,"customer_pays_shipping":true}'::jsonb
        AND EXISTS (SELECT 1 FROM terms_versions t WHERE t.id::text=d.authorization_snapshot->>'terms_version_id' AND t.kind='terms')
        AND EXISTS (SELECT 1 FROM audit_events e WHERE e.entity_id=d.id AND e.action='authorize_disposition'
          AND e.actor_type='customer' AND e.actor_id=d.created_by AND e.at>=w.received_at AND e.at<=q.accepted_at)
        AND EXISTS (SELECT 1 FROM audit_events e WHERE e.entity_id=p.id AND e.action='physical_check_in'
          AND e.actor_type='staff' AND e.actor_id=p.received_by)
        AND (EXISTS (SELECT 1 FROM package_claims c WHERE c.package_id=p.id AND c.applicant_id=a.user_id
               AND c.state='approved' AND c.reviewed_by IS NOT NULL AND c.decided_at<=q.accepted_at AND cardinality(c.evidence_ids)>0)
          OR EXISTS (SELECT 1 FROM audit_events e WHERE e.entity_id=a.id AND e.action='advise_parcel'
               AND e.actor_type='customer' AND e.actor_id=a.user_id AND e.at<=p.received_at))
        AND EXISTS (SELECT 1 FROM storage_events se JOIN audit_events e ON e.actor_id=se.operator_id
          WHERE se.item_id=w.id AND se.action='intake' AND e.action='intake_items' AND e.entity_id=p.id
            AND e.actor_type='staff' AND e.after->>'intake_batch_id'=w.intake_batch_id::text)
        AND EXISTS (SELECT 1 FROM media_assets ma WHERE ma.id=ANY(s.packed_media_ids)
          AND ma.shipment_id=s.id AND ma.org_id=b.org_id AND ma.kind='dispatch' AND ma.status='ready')
      FOR SHARE OF p,loc`,[shipmentId,itemId,quoteId]);
  return Boolean(proof.rowCount);
}
export async function handover(db:DB,actor:Actor,id:string,input:{revision:number;item_ids:string[];carrier_code:string;tracking_no:string;evidence_ids:string[];handed_at:string;operation_note?:string}) {
  role(actor,"warehouse_admin","super_admin");
  const found=await one(db,"select batch_id from shipments where id=$1",[id]);
  const b=await lockBatch(db,found.batch_id);
  const sh=await one(db,"select * from shipments where id=$1 for update",[id]);
  revision(sh.revision,input.revision);
  guard(sh.state==="packed" && b.state==="paid","SHIPMENT_UNAVAILABLE","This shipment has already been handed over or is blocked.");
  guard(!await hasPackingJob(db,b.id),"SHIPMENT_BLOCKED","Use the existing sealed-carton dispatch path.");
  await checkLegacyWarehouseScope(db,actor,b.id,b.org_id);
  const q=await paidBatch(db,b as {id:string});
  const list=(await db.query(`select si.item_id,w.custody_state,w.identity_state,bi.disposition_id,d.return_info
    from shipment_items si join warehouse_items w on w.id=si.item_id and w.org_id=$2
    join dispatch_batch_items bi on bi.batch_id=si.batch_id and bi.item_id=si.item_id and bi.org_id=w.org_id and bi.released_at is null
    join disposition_requests d on d.id=bi.disposition_id and d.item_id=w.id and d.org_id=w.org_id
    where si.shipment_id=$1 and si.batch_id=$3 and d.state='requested' order by w.id for update of w,d`,[id,b.org_id,b.id])).rows;
  guard(sameItems(input.item_ids,list.map(r=>r.item_id)) && list.every(r=>["received","stored"].includes(r.custody_state) &&
    (!r.return_info?.deadline || new Date(r.return_info.deadline)>new Date())),"PACK_MISMATCH","Verify the authorized items and deadline.");
  await assertItemsNotBlockedByOrderOrDispute(db,input.item_ids);
  await checkLegacyExits(db,{batch:b.id,items:input.item_ids});
  guard(list.every(r=>r.identity_state==="identified") ||
    (b.action==="return_to_seller" && list.length===1 && list[0].identity_state==="pending" &&
     Array.isArray(q.snapshot?.parcels) && q.snapshot.parcels.length===1 &&
     q.snapshot.parcels[0]?.weight_g===sh.weight_g && Array.isArray(q.snapshot.parcels[0].item_ids) &&
     sameItems(q.snapshot.parcels[0].item_ids,input.item_ids) && await authorizedOriginalReturn(db,id,list[0].item_id,q.id)),
    "ITEM_FROZEN_OR_BLOCKED",
    "Confirm the physical item identity before handover.",409);
  const handed=new Date(input.handed_at);
  await continueLegacyStorage(db,b.id,"handover",actor.id);
  const obligationIds=await legacyReleaseObligations(db,b.id,b.org_id,input.item_ids).catch(async error=>{
    if (error instanceof LegacyCustodyHold) {
      await audit(db,actor,"handover_blocked_by_obligations","shipments",id,{batch_id:b.id,code:error.code});
    }
    throw error;
  });
  const {assertHandoverFacts,stopHandedClock}=await import("./outbound-handover");
  await assertHandoverFacts(db,{batchId:b.id,orgId:b.org_id,itemIds:input.item_ids,handed,obligationIds,
    parcel:{shipmentId:id,quoteId:q.id,paidAt:q.settled_at,acceptedAt:q.accepted_at}});
  const carrier=await validCarrier(db,input.carrier_code),tracking=waybill(input.tracking_no);
  await lock(db,"waybill:"+tracking);
  guard(!(await db.query("select 1 from tracking_records where carrier_code=$1 and tracking_norm=$2 and closed_at is null",[carrier,tracking])).rowCount,
    "TRACKING_REVIEW_REQUIRED","The tracking number is already in use.");
  await shipEvidence(db,actor,id,b.org_id,input.evidence_ids);
  await db.query("update shipments set state='shipped',shipped_at=$2,handed_by=$3,carrier_code=$4,tracking_norm=$5,revision=revision+1 where id=$1",[id,handed,actor.id,carrier,tracking]);
  for(const item of list) {
    await db.query("update warehouse_items set custody_state='outbound',location_id=null,storage_until=null,revision=revision+1 where id=$1",[item.item_id]);
    await db.query("update disposition_requests set state='completed',revision=revision+1 where id=$1",[item.disposition_id]);
    await db.query("update dispatch_batch_items set released_at=$3 where batch_id=$1 and item_id=$2",[b.id,item.item_id,handed]);
    await finishLegacyExit(db,actor,item.disposition_id,"completed");
    await stopHandedClock(db,actor,b.org_id,item.item_id,handed.toISOString(),id);
    await db.query("insert into storage_events(item_id,action,operator_id) values($1,'handover',$2)",[item.item_id,actor.id]);
  }
  if(!(await db.query("select 1 from dispatch_batch_items where batch_id=$1 and released_at is null",[b.id])).rowCount)
    await db.query("update dispatch_batches set state='completed',revision=revision+1 where id=$1",[b.id]);
  const dir=b.action==="return_to_seller"?"outbound_return":b.action==="to_forwarder"?"outbound_forward":"outbound_domestic";
  const t=await one<{id:string}>(db,`insert into tracking_records(org_id,direction,shipment_id,carrier_code,tracking_norm,generation,transport_state,sync_state,next_query_at,batch_id)
    values($1,$2,$3,$4,$5,1,'unknown','pending',now(),$6) returning id`,[b.org_id,dir,id,carrier,tracking,b.id]);
  const note=input.operation_note?.trim();
  await audit(db,actor,"handover","shipments",id,{tracking_id:t.id,...(note?{body:note}:{})});
  const {noteSecondaryRefundHandover}=await import("./unified-receivables");
  await noteSecondaryRefundHandover(db,actor,b.org_id,id);
  await event(db,"shipment.handed_over",{shipment_id:id,tracking_id:t.id});
  return {shipment_id:id,tracking_id:t.id,state:"shipped"};
}
export async function closeCompletedOrder(db:DB,actor:Actor,orderId:string,input?:{revision?:number;note?:string}) {
  const { closeOrderWithSixDimensionGate } = await import("./order-closure");
  return closeOrderWithSixDimensionGate(db, actor, orderId, input);
}
export async function receiveReturn(db:DB,actor:Actor,id:string,input:{revision:number;item_ids:string[];evidence_ids:string[];location_id:string;received_at:string}) {
  role(actor,"warehouse_admin","super_admin");
  // Keep the legacy endpoint's stricter uploader/dispatch-photo requirements.
  // No legacy request may assert a billing decision, even with extra body fields.
  for (const mediaId of new Set(input.evidence_ids)) {
    await one(db, "SELECT id FROM media_assets WHERE id=$1 AND uploaded_by=$2 AND kind='dispatch' AND status='ready'", [mediaId,actor.id]);
  }
  const { receiveRejectedShipmentReturn } = await import("./outbound-handover");
  const result = await receiveRejectedShipmentReturn(db, actor, id, {
    ...input, responsibility: "pending_review", return_reason: "Legacy physical receipt; responsibility pending review.",
  });
  const { shipment_id, revision, received_item_ids, return_status } = result;
  return { shipment_id, revision, received_item_ids, return_status };
}
