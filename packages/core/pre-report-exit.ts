import { availableChannelsSql, assertNewChannel } from "./dispatch-availability";
import type { DB } from "../db";
import { audit, guard, lock, one, organization, role, type Actor } from "./common";
import { assertWarehouseAccess, resolveScopedWarehouses } from "./label-templates";
import { requireCustomerActive } from "./auth";
import { z } from "zod";
import { requireLiveStaffSession } from "./staff-session-read";
import { requireStaffPermission } from "./rbac-admin";

// A seller deadline is a scheduling fact, not independent permission to ship.
// Keep the customer reason separate from the warehouse operation it authorizes.
const dispatchReasons: Record<string,string> = {
  wrong_item: "wrong_item_received", cancelled_before_inspection: "cancelled_before_inspection",
  uncommissioned_extra: "uncommissioned_item", cannot_inspect: "uninspectable_item",
  scope_change_declined: "scope_change_declined",
};

type Unit = {
  enabled_dispatch_channels:string[]|null;
  item_id:string; code:string; package_id:string; package_code:string; warehouse_id:string;
  advice_id:string|null; assignment_id:string|null; service_group_id:string|null;
  order_line_id:string|null; declared_deadline:string|null; reason_keys:string[];
  decline_id:string|null; incident_id:string|null; condition_state:string;
  identification_batch_id:string|null; exception_id:string|null;
};
type Exit = {
  id:string; org_id:string; order_id:string; warehouse_id:string|null; item_ids:string[]|null;
  reason:string; exit_action:string; status:string; created_by:string;
  reviewed_by:string|null; withdrawn:boolean; used:boolean; deadline_valid:boolean;
  unit_evidence:ReturnType<typeof evidence>[]|null; destination_snapshot:Record<string,unknown>|null;
};
function evidence(u:Unit, reason:string) {
  return { item_id:u.item_id, code:u.code, package_code:u.package_code, package_id:u.package_id, assignment_id:u.assignment_id,
    order_line_id:u.order_line_id, service_group_id:u.service_group_id,
    identification_batch_id:u.identification_batch_id, exception_id:u.exception_id,
    decline_id:reason==="scope_change_declined"?u.decline_id:null,
    incident_id:reason==="cannot_inspect"?u.incident_id:null };
}

// Used with the current physical unit, its parcel and storage location (w, p, sl).
// Only the current batch can establish the separate exit-order link; never
// turn an unassigned exception into an inspection assignment.
export const auditedReceiptOrderSql=`      SELECT re.id AS exception_id,b.service_group_id,b.order_line_id,b.order_id
      FROM identification_batches b
      JOIN receiving_exceptions re ON re.org_id=b.org_id AND re.package_id=b.package_id AND re.order_id=b.order_id
        AND re.service_group_id IS NOT DISTINCT FROM b.service_group_id
        AND (re.item_id=w.id OR (re.item_id IS NULL AND cardinality(b.item_ids)>1))
      JOIN tickets k ON k.id=re.ticket_id AND k.category='receipt_mismatch' AND k.org_id=b.org_id AND k.order_id=b.order_id
        AND k.details->>'package_id'=b.package_id::text AND k.details->>'identification_batch_id'=b.id::text
        AND k.details->'item_ids'=to_jsonb(b.item_ids)
      JOIN audit_events a ON a.entity_type='packages' AND a.entity_id=b.package_id AND a.actor_type='staff'
        AND a.actor_id=b.operator_id AND re.created_by=b.operator_id AND a.after->>'order_id'=b.order_id::text
        AND (a.after->>'service_group_id') IS NOT DISTINCT FROM b.service_group_id::text
        AND (a.after->>'order_line_id') IS NOT DISTINCT FROM b.order_line_id::text
        AND a.after->>'batch_id'=b.id::text AND a.after->>'exception_id'=re.id::text
        AND a.after->>'ticket_id'=k.id::text AND a.after->'item_ids'=to_jsonb(b.item_ids)
      WHERE b.id=w.identification_batch_id AND b.org_id=w.org_id AND b.package_id=w.package_id AND b.order_id IS NOT NULL
        AND p.id=b.package_id AND p.org_id=b.org_id AND (sl.warehouse_id IS NULL OR p.warehouse_id IS NULL OR sl.warehouse_id=p.warehouse_id)
        AND w.id=ANY(b.item_ids) AND re.warehouse_id=COALESCE(sl.warehouse_id,p.warehouse_id)
        AND ((b.batch_mode='wrong_item_exception' AND re.exception_type='wrong_item' AND a.action='identify_wrong_item_exception'
              AND w.commission_state='wrong_item_hold')
          OR (b.batch_mode='uncommissioned_extra' AND re.exception_type='overage_uncommissioned'
              AND a.action='identify_uncommissioned_extra' AND w.commission_state='extra_overage'))
      LIMIT 1`;

// Both the candidate list and all subsequent decisions use this one relation.
// A different item on the order, an unaccepted proposal, and a parcel shared
// by several orders cannot supply evidence for this unit.
export async function earlyExitUnits(db:DB,orgId:string,orderId:string,itemIds?:string[]) {
  return (await db.query<Unit>(`
    SELECT w.id item_id,w.code,p.id package_id,p.code package_code,p.advice_id,
      ${availableChannelsSql("COALESCE(sl.warehouse_id,p.warehouse_id)")} AS enabled_dispatch_channels,
      COALESCE(sl.warehouse_id,p.warehouse_id) warehouse_id,COALESCE(w.service_group_id,proof.service_group_id) service_group_id,
      l.id assignment_id,COALESCE(l.order_line_id,proof.order_line_id) order_line_id,w.condition_state,
      w.identification_batch_id,proof.exception_id,
      (SELECT min(pb.declared_return_deadline_at) FROM parcel_group_bindings pb
        WHERE pb.order_id=o.id AND pb.org_id=o.org_id AND pb.advice_id=p.advice_id
          AND (
            -- An audited exception can carry the exact group without an
            -- inspection assignment. A missing group is not a wildcard.
            (pb.service_group_id IS NOT NULL AND pb.service_group_id=COALESCE(w.service_group_id,proof.service_group_id,
              -- Older intake paths can bind the correct order line without a
              -- warehouse group. Only its original, converted group can prove it.
              (SELECT g.id FROM commerce_service_groups g
                WHERE g.id=pb.service_group_id AND g.org_id=o.org_id AND g.converted_order_id=o.id
                  AND ol.order_id=o.id AND ol.options->>'service_group_id'=g.id::text)
            ))
            OR (pb.service_group_id IS NULL AND
                (pb.order_line_id IS NULL OR pb.order_line_id=COALESCE(l.order_line_id,proof.order_line_id)))
          )) declared_deadline,
      declined.id decline_id,incident.id incident_id,
      array_remove(ARRAY[
        CASE WHEN w.commission_state='wrong_item_hold' OR w.identity_state='mismatch' THEN 'wrong_item' END,
        CASE WHEN w.commission_state IN ('extra_overage','uncommissioned') AND l.id IS NULL THEN 'uncommissioned_extra' END,
        -- A cancellation can turn an in-progress or submitted task into VOID.
        -- Keep historical assignments and comparison membership for this unit;
        -- a sibling's start on the same line is not a start for this unit.
        CASE WHEN o.state='cancelled' AND l.id IS NOT NULL AND NOT EXISTS (
          SELECT FROM order_line_item_links h
          JOIN order_lines line ON line.id=h.order_line_id AND line.order_id=o.id
          JOIN inspection_tasks t ON t.order_line_id=line.id AND (t.assignment_id=h.id
            OR EXISTS (SELECT FROM group_members m WHERE m.group_id=t.group_id AND m.assignment_id=h.id))
          WHERE h.org_id=o.org_id AND h.item_id=w.id AND (
            t.state IN ('IN_PROGRESS','SUBMITTED','QA_APPROVED')
            OR EXISTS (SELECT FROM audit_events a WHERE a.entity_type='inspection_tasks' AND a.entity_id=t.id
              AND a.action IN ('start_task','record_results','record_task_shot','record_commercial_photo','submit_task'))
            OR EXISTS (SELECT FROM inspection_results r WHERE r.task_id=t.id)
            OR EXISTS (SELECT FROM labor_time_events e WHERE e.inspection_task_id=t.id AND e.order_id=o.id
              AND e.source_kind='auto_hook' AND e.activity_code='visual_inspect')
          )
        ) THEN 'cancelled_before_inspection' END,
        CASE WHEN w.condition_state IN ('damaged','unusable') OR incident.id IS NOT NULL THEN 'cannot_inspect' END,
        CASE WHEN declined.id IS NOT NULL THEN 'scope_change_declined' END
      ]::text[],NULL) reason_keys
    FROM orders o JOIN warehouse_items w ON w.org_id=o.org_id
    JOIN packages p ON p.id=w.package_id AND p.org_id=w.org_id
    LEFT JOIN storage_locations sl ON sl.id=w.location_id
    LEFT JOIN order_line_item_links l ON l.item_id=w.id AND l.org_id=o.org_id AND l.unlinked_at IS NULL
    LEFT JOIN order_lines ol ON ol.id=l.order_line_id AND ol.org_id=o.org_id
    LEFT JOIN LATERAL (
      ${auditedReceiptOrderSql}
    ) proof ON proof.order_id=o.id
    LEFT JOIN LATERAL (
      SELECT i.id FROM order_inspection_instructions i WHERE i.org_id=o.org_id AND i.order_id=o.id
        AND i.declined_at IS NOT NULL AND i.status='rejected'
        AND i.decline_exit_action IN ('request_return_exit','cancel_affected_scope')
        AND (i.target_scope_type='order' OR i.expected_item_id=l.expected_item_id
          OR (i.target_scope_type='order_line' AND i.order_line_id=l.order_line_id)
          OR (i.target_scope_type='service_group' AND i.service_group_id=w.service_group_id))
      ORDER BY i.declined_at DESC,i.id LIMIT 1
    ) declined ON true
    LEFT JOIN LATERAL (
      SELECT e.id FROM inspection_task_exceptions e JOIN inspection_tasks t ON t.id=e.task_id
        WHERE e.org_id=o.org_id AND e.order_id=o.id AND t.assignment_id=l.id
        AND e.status IN ('open','escalated') AND e.exception_type IN ('uninspectable','sample_damage_discovered','destructive_test_blocked')
        ORDER BY e.reported_at DESC,e.id LIMIT 1
    ) incident ON true
    WHERE o.id=$1 AND o.org_id=$2 AND o.paid_at IS NOT NULL AND o.state NOT IN ('draft','awaiting_payment')
      AND ($3::uuid[] IS NULL OR w.id=ANY($3::uuid[]))
      AND w.parent_item_id IS NULL AND w.item_kind='physical_unit' AND w.custody_state IN ('received','stored')
      AND w.identity_state<>'quarantined' AND p.state<>'quarantined' AND p.unpack_status<>'quarantined'
      AND COALESCE(sl.warehouse_id,p.warehouse_id) IS NOT NULL
      AND (sl.warehouse_id IS NULL OR p.warehouse_id IS NULL OR sl.warehouse_id=p.warehouse_id)
      AND (ol.order_id=o.id OR (l.id IS NULL AND proof.exception_id IS NOT NULL))
      AND NOT EXISTS (SELECT FROM reports r WHERE r.order_id=o.id AND r.published_version IS NOT NULL)
      AND NOT EXISTS (SELECT FROM report_publish_releases r WHERE r.order_id=o.id AND r.org_id=o.org_id
        AND (cardinality(r.free_storage_item_ids)=0 OR w.id=ANY(r.free_storage_item_ids)))
    ORDER BY w.id`,[orderId,orgId,itemIds??null])).rows;
}

export async function exitFees(db:DB,orgId:string,orderId:string,itemIds:string[]) {
  return (await db.query(`SELECT obligation_no,purpose,state,currency,amount_cents,paid_cents,waived_cents,refunded_cents,
    warehouse_item_id FROM receivable_obligations WHERE org_id=$1 AND voided_at IS NULL
    AND ((order_id=$2 AND warehouse_item_id IS NULL) OR warehouse_item_id=ANY($3::uuid[]))
    ORDER BY created_at,id`,[orgId,orderId,itemIds])).rows;
}

function invalid(ok:unknown):asserts ok {
  guard(ok,"PRE_REPORT_EXIT_INVALID","Check the original scope, warehouse review and return destination before dispatch.",409);
}

export async function recordExitScope(db:DB,request:{id:string;org_id:string;order_id:string;reason:string;exit_action:string;
  package_id?:string|null;advice_id?:string|null;service_group_ids:string[]},ids:string[],deadline?:string) {
  const units=await earlyExitUnits(db,request.org_id,request.order_id,ids);
  invalid(units.length===ids.length && new Set(ids).size===ids.length && units.length>0);
  invalid(units.every(u=>u.warehouse_id===units[0].warehouse_id &&
    (!request.package_id || request.package_id===u.package_id) && (!request.advice_id||request.advice_id===u.advice_id) &&
    (!request.service_group_ids.length || (u.service_group_id&&request.service_group_ids.includes(u.service_group_id))) &&
    u.reason_keys.includes(request.reason)));
  if(request.exit_action!=="hold_uncommissioned")assertNewChannel(units[0].enabled_dispatch_channels,request.exit_action);
  const previous=await db.query(`SELECT 1 FROM pre_report_exit_scopes s JOIN pre_report_exit_requests r ON r.id=s.request_id
    WHERE s.org_id=$1 AND s.item_ids && $2::uuid[] AND r.status IN ('pending_warehouse_review','approved_for_exit')
      AND NOT EXISTS (SELECT FROM pre_report_exit_dispatches d WHERE d.request_id=r.id)
      AND NOT EXISTS (SELECT FROM pre_report_exit_legacy_dispositions d WHERE d.request_id=r.id)
      AND NOT EXISTS (SELECT FROM pre_report_exit_withdrawals x WHERE x.request_id=r.id) LIMIT 1`,[request.org_id,ids]);
  invalid(!previous.rowCount);
  const dates=units.flatMap(u=>u.declared_deadline?[new Date(u.declared_deadline).getTime()]:[]);
  const cutoff=deadline??(dates.length?new Date(Math.min(...dates)).toISOString():null);
  await db.query(`INSERT INTO pre_report_exit_scopes
     (request_id,org_id,warehouse_id,item_ids,unit_evidence,fee_obligations,return_deadline_at)
     VALUES ($1,$2,$3,$4,$5,$6,$7)`,[request.id,request.org_id,units[0].warehouse_id,units.map(u=>u.item_id),
    JSON.stringify(units.map(u=>evidence(u,request.reason))),JSON.stringify(await exitFees(db,request.org_id,request.order_id,ids)),cutoff]);
}

async function readExit(db:DB,id:string,orgId:string) {
  return one<Exit>(db,`SELECT r.*,s.warehouse_id,s.item_ids,s.unit_evidence,
    (s.return_deadline_at IS NULL OR s.return_deadline_at>clock_timestamp()) deadline_valid,
    EXISTS(SELECT FROM pre_report_exit_withdrawals x WHERE x.request_id=r.id) withdrawn,
    (EXISTS(SELECT FROM pre_report_exit_dispatches d WHERE d.request_id=r.id)
       OR EXISTS(SELECT FROM pre_report_exit_legacy_dispositions d WHERE d.request_id=r.id)) used
    FROM pre_report_exit_requests r LEFT JOIN pre_report_exit_scopes s ON s.request_id=r.id
    WHERE r.id=$1 AND r.org_id=$2`,[id,orgId]);
}

async function stillEligible(db:DB,row:Exit,ids:string[]) {
  if(!ids.length || !row.warehouse_id || !row.unit_evidence || row.withdrawn ||
      (row.exit_action==="return_to_seller"&&!row.deadline_valid))return false;
  const units=await earlyExitUnits(db,row.org_id,row.order_id,ids);
  return units.length===ids.length && units.every(u=>{
    const frozen=row.unit_evidence?.find(e=>e.item_id===u.item_id);
    return frozen && u.warehouse_id===row.warehouse_id && u.reason_keys.includes(row.reason) &&
      Object.entries(evidence(u,row.reason)).every(([k,v])=>frozen[k as keyof typeof frozen]===v);
  });
}

// Exceptional receipt units may have no assignment at all. Both old
// disposition URLs and packing must keep the same narrow early-exit gate.
// A genuine, separately proven original return does not have these markers.
export async function assertOrdinaryDispatch(db:DB,ids:string[],phase:"request"|"legacy"|"release"="request") {
  const blocked=await db.query(`SELECT FROM warehouse_items w
    LEFT JOIN order_line_item_links l ON l.item_id=w.id AND l.unlinked_at IS NULL
    LEFT JOIN order_lines ol ON ol.id=l.order_line_id LEFT JOIN orders o ON o.id=ol.order_id
    WHERE w.id=ANY($1::uuid[]) AND (
      w.commission_state IN ('wrong_item_hold','extra_overage') OR
      EXISTS(SELECT FROM identification_batches ib WHERE ib.id=w.identification_batch_id
        AND ib.batch_mode IN ('wrong_item_exception','uncommissioned_extra') AND w.id=ANY(ib.item_ids))
      OR ($2 AND o.paid_at IS NOT NULL AND o.state='cancelled' AND
        NOT EXISTS(SELECT FROM reports WHERE order_id=o.id AND published_version IS NOT NULL)
        AND NOT EXISTS(SELECT FROM report_publish_releases r WHERE r.order_id=o.id
          AND (cardinality(r.free_storage_item_ids)=0 OR w.id=ANY(r.free_storage_item_ids))
          AND NOT EXISTS(SELECT FROM report_release_status_overrides ov WHERE ov.release_id=r.id AND ov.status='revoked')))
    ) LIMIT 1`,[ids,phase==="request"]);
  if(phase==="release")guard(!blocked.rowCount,"ITEM_FROZEN_OR_BLOCKED","Review this item before physical handover.",409);
  invalid(!blocked.rowCount);
}

// Unlike ordinary packing, a confirmed mismatch or overage may deliberately
// have no line assignment. Its reviewed order still protects the goods.
async function exitOrderClear(db:DB,row:Exit) {
  const holds=await db.query(`SELECT FROM orders o WHERE o.id=$1 AND o.org_id=$2 AND (
    o.state='on_hold' OR EXISTS (SELECT FROM order_blocks ob WHERE ob.order_id=o.id AND ob.resolved_at IS NULL
      AND (ob.reason<>'identity_mismatch' OR ob.object_key NOT LIKE 'wrong_item:%' OR EXISTS(
        SELECT FROM identification_batches ib WHERE ib.order_id=o.id AND ob.object_key='wrong_item:'||ib.id::text
        AND ib.item_ids && $3::uuid[])))
    OR EXISTS(SELECT FROM inspection_quotes iq JOIN charge_items c ON c.inspection_quote_id=iq.id
      JOIN payments p ON p.charge_item_id=c.id JOIN payment_disputes d ON d.payment_id=p.id
      WHERE iq.order_id=o.id AND d.state<>'resolved_by_staff')
    OR EXISTS(SELECT FROM receivable_obligations ro WHERE ro.order_id=o.id AND (ro.state='disputed' OR EXISTS(
      SELECT FROM billing_disputes d JOIN billing_statement_items bi ON bi.statement_id=d.statement_id
      WHERE bi.obligation_id=ro.id AND d.resolved_by IS NULL)))
    )`,[row.order_id,row.org_id,row.item_ids]);
  return !holds.rowCount;
}

// The caller holds the actor/path/idempotency key lock. Wait for the
// organization and target before checking the original, live staff session.
// An old success receipt never substitutes for current warehouse access.
export async function currentExitOperator(db:DB,actor:Actor,sessionHash:string,id:string,
    operation:"review"|"pack"|"repack",requestedOrg?:string) {
  guard(actor.kind==="staff","FORBIDDEN","Staff access required.",403);
  if(operation==="review")role(actor,"warehouse_admin","super_admin");
  else await requireStaffPermission(db,actor,"logistics.pick_pack");
  const {org_id}=await one<{org_id:string}>(db,operation==="repack"
    ?"SELECT org_id FROM outbound_pick_pack_jobs WHERE id=$1"
    :"SELECT org_id FROM pre_report_exit_requests WHERE id=$1",[id]);
  guard(operation!=="pack"||requestedOrg===org_id,"NOT_FOUND","Exit request not found.",404);
  await lock(db,"org:"+org_id);
  const target=await one<{warehouse_id:string|null}>(db,operation==="repack"
    ?"SELECT warehouse_id FROM outbound_pick_pack_jobs WHERE id=$1 AND org_id=$2 FOR UPDATE"
    :`SELECT s.warehouse_id FROM pre_report_exit_requests r LEFT JOIN pre_report_exit_scopes s
        ON s.request_id=r.id AND s.org_id=r.org_id WHERE r.id=$1 AND r.org_id=$2 FOR UPDATE OF r`,[id,org_id]);
  const current=await requireLiveStaffSession(db,actor.id,sessionHash);
  if(operation==="review")role(current,"warehouse_admin","super_admin");
  else await requireStaffPermission(db,current,"logistics.pick_pack");
  if(target.warehouse_id)await assertWarehouseAccess(db,current,target.warehouse_id);
  else guard(operation==="review"&&await resolveScopedWarehouses(db,current)===null,
    "WAREHOUSE_SCOPE_DENIED","Confirm the receiving warehouse first.",403);
  return current;
}

export async function authorizeExitReview(db:DB,actor:Actor,id:string) {
  role(actor,"warehouse_admin","super_admin");
  const {org_id}=await one<{org_id:string}>(db,"SELECT org_id FROM pre_report_exit_requests WHERE id=$1",[id]);
  await lock(db,"org:"+org_id);
  const row=await readExit(db,id,org_id);
  if(row.warehouse_id)await assertWarehouseAccess(db,actor,row.warehouse_id);
  else guard(await resolveScopedWarehouses(db,actor)===null,"WAREHOUSE_SCOPE_DENIED","Confirm the receiving warehouse first.",403);
  return row;
}

export async function validateExitApproval(db:DB,actor:Actor,row:Exit) {
  invalid(row.created_by!==actor.id && !row.withdrawn && !row.used);
  if(row.exit_action==="hold_uncommissioned")return;
  invalid(row.item_ids && await stillEligible(db,row,row.item_ids));
}

export async function listExitReviews(db:DB,actor:Actor) {
  role(actor,"warehouse_admin","super_admin");
  const scope=await resolveScopedWarehouses(db,actor);
  const {rows}=await db.query(`SELECT r.id,r.order_id,o.public_no,r.reason,r.exit_action,r.customer_note,r.created_at,r.seller_identity,
      s.warehouse_id,s.unit_evidence,s.fee_obligations,s.return_deadline_at
    FROM pre_report_exit_requests r JOIN orders o ON o.id=r.order_id AND o.org_id=r.org_id
    LEFT JOIN pre_report_exit_scopes s ON s.request_id=r.id
    WHERE r.status='pending_warehouse_review' AND ($1::text[] IS NULL OR s.warehouse_id::text=ANY($1::text[]))
      AND NOT EXISTS(SELECT FROM pre_report_exit_withdrawals x WHERE x.request_id=r.id)
    ORDER BY r.created_at,r.id`,[scope]);
  return {items:rows};
}

export async function retireExitTicket(db:DB,actor:Actor,id:string,orgId:string,
    outcome:"cancelled"|"superseded"|"withdrawn"|"completed") {
  const message={
    cancelled:"The packing request was cancelled. No handover was recorded.",
    superseded:"A new reviewed request now covers the packing instructions.",
    withdrawn:"The customer withdrew the exit request before packing.",
    completed:"The warehouse handed over every item in this request.",
  }[outcome];
  await db.query(`WITH done AS (
    UPDATE tickets k SET state='resolved',resolved_at=now(),next_action_at=NULL,revision=k.revision+1
    FROM pre_report_exit_requests r WHERE r.id=$1 AND r.org_id=$2 AND k.id=r.ticket_id
      AND k.org_id=r.org_id AND k.state NOT IN ('closed','resolved') RETURNING k.id
    ) INSERT INTO ticket_events (id,ticket_id,actor_type,actor_id,kind,body)
      SELECT gen_random_uuid(),id,$3,$4,'state_change',$5 FROM done`,[id,orgId,actor.kind,actor.id,message]);
  if(outcome==="cancelled"||outcome==="superseded")await audit(db,actor,"retire_pre_report_exit","pre_report_exit_requests",id,{outcome});
}

export const withdrawExitSchema=z.object({reason:z.string().trim().min(2).max(500)}).strict();
export async function withdrawExitRequest(db:DB,actor:Actor,id:string,input:z.infer<typeof withdrawExitSchema>) {
  await requireCustomerActive(db,actor);
  const orgId=organization(actor);
  await lock(db,"org:"+orgId);
  const row=await readExit(db,id,orgId);
  invalid(row.created_by===actor.id && !row.used && !row.withdrawn && ["pending_warehouse_review","approved_for_exit"].includes(row.status));
  await db.query("INSERT INTO pre_report_exit_withdrawals (request_id,withdrawn_by,reason) VALUES ($1,$2,$3)",[id,actor.id,input.reason]);
  await retireExitTicket(db,actor,id,orgId,"withdrawn");
  await audit(db,actor,"withdraw_pre_report_exit","pre_report_exit_requests",id,{reason:input.reason});
  return {id,status:"withdrawn"};
}

type Plan = {
  orgId:string; warehouseId:string; itemIds:string[]; reason:string;
  channel:string; destination:Record<string,unknown>; batchId:string;
};

function matchesOperation(row:Exit,reason:string,channel:string) {
  return (dispatchReasons[row.reason]===reason ||
    (row.reason==="uncommissioned_extra"&&reason==="over_received_surplus")) &&
    ((row.exit_action==="return_to_seller"&&channel==="return_to_seller") ||
     (row.exit_action==="to_forwarder"&&channel==="to_forwarder") ||
     (row.exit_action==="forward_domestic"&&channel==="to_domestic_address"));
}

// Invoked under the same organization lock as packing, after the final
// destination has been resolved. The dispatch and its binding commit together.
export async function bindExitToBatch(db:DB,actor:Actor,id:string|undefined,plan:Plan) {
  invalid(id);
  const row=await readExit(db,id,plan.orgId);
  invalid(row.status==="approved_for_exit" && row.reviewed_by && !row.used && row.warehouse_id===plan.warehouseId &&
    matchesOperation(row,plan.reason,plan.channel) && row.item_ids?.length===plan.itemIds.length &&
    plan.itemIds.every(item=>row.item_ids!.includes(item)));
  const prior=await db.query(`SELECT d.revision,d.request_id,r.order_id FROM pre_report_exit_dispatches d
    JOIN pre_report_exit_requests r ON r.id=d.request_id WHERE d.batch_id=$1 ORDER BY d.revision DESC LIMIT 1`,[plan.batchId]);
  invalid(!prior.rowCount || prior.rows[0].order_id===row.order_id);
  invalid((await db.query(`SELECT FROM pre_report_exit_requests WHERE id=$1 AND destination_snapshot=$2::jsonb`,
    [id,JSON.stringify(plan.destination)])).rowCount);
  invalid(await stillEligible(db,row,plan.itemIds));
  const current=await one<{channels:string[]|null}>(db,`SELECT ${availableChannelsSql("$1::uuid")} channels`,[plan.warehouseId]);
  assertNewChannel(current.channels,plan.channel);
  guard(await exitOrderClear(db,row),"ITEM_FROZEN_OR_BLOCKED","Resolve the order or payment hold first.",409);
  await db.query(`INSERT INTO pre_report_exit_dispatches(request_id,org_id,batch_id,revision,authorized_by)
    VALUES ($1,$2,$3,$4,$5)`,[id,plan.orgId,plan.batchId,Number(prior.rows[0]?.revision??0)+1,row.created_by]);
  if(prior.rows[0])await retireExitTicket(db,actor,prior.rows[0].request_id,plan.orgId,"superseded");
  await db.query(`UPDATE tickets SET state='waiting_internal',revision=revision+1
    WHERE id=(SELECT ticket_id FROM pre_report_exit_requests WHERE id=$1) AND org_id=$2 AND state='waiting_customer'`,[id,plan.orgId]);
  await audit(db,actor,"bind_pre_report_exit","pre_report_exit_requests",id,
    {batch_id:plan.batchId,customer_id:row.created_by,reviewer_id:row.reviewed_by,item_ids:row.item_ids});
}

// Recheck only outstanding physical units. An earlier carton that genuinely
// left custody is not a missing unit and cannot be released a second time.
export async function validBoundExit(db:DB,jobId:string,remainingIds:string[]) {
  const {rows:[binding]}=await db.query<{id:string;org_id:string;reason:string;channel:string}>(`
    SELECT r.id,r.org_id,j.pre_report_exit_reason AS reason,j.exit_channel AS channel
    FROM outbound_pick_pack_jobs j JOIN dispatch_batches b ON b.id=j.dispatch_batch_id AND b.org_id=j.org_id
    JOIN LATERAL (SELECT * FROM pre_report_exit_dispatches x WHERE x.batch_id=b.id ORDER BY x.revision DESC LIMIT 1) d ON true
    JOIN pre_report_exit_requests r ON r.id=d.request_id AND r.org_id=j.org_id AND r.created_by=d.authorized_by
    JOIN pre_report_exit_scopes s ON s.request_id=r.id AND s.warehouse_id=j.warehouse_id
    WHERE j.id=$1 AND r.status='approved_for_exit' AND r.reviewed_by IS NOT NULL
      AND r.destination_snapshot=b.destination_snapshot AND r.destination_snapshot=j.destination_snapshot
      AND j.exit_channel=b.action
      AND s.item_ids=ARRAY(SELECT i.item_id FROM dispatch_batch_items i WHERE i.batch_id=b.id ORDER BY i.item_id)
      AND NOT EXISTS (SELECT FROM dispatch_batch_items i JOIN disposition_requests dr ON dr.id=i.disposition_id
        WHERE i.batch_id=b.id AND (dr.state='cancelled' OR
          (i.released_at IS NOT NULL AND (dr.state<>'completed' OR NOT EXISTS(
            SELECT FROM shipment_items si WHERE si.batch_id=b.id AND si.item_id=i.item_id)))))
    `,[jobId]);
  if(!binding)return false;
  const row=await readExit(db,binding.id,binding.org_id);
  return matchesOperation(row,binding.reason,binding.channel) && await stillEligible(db,row,remainingIds) && await exitOrderClear(db,row);
}

export async function completeBoundExit(db:DB,actor:Actor,batchId:string) {
  const {rows:[row]}=await db.query<{id:string;org_id:string}>(`
    UPDATE pre_report_exit_requests r SET status='completed',updated_at=now()
    WHERE id=(SELECT request_id FROM pre_report_exit_dispatches WHERE batch_id=$1 ORDER BY revision DESC LIMIT 1)
      AND r.status='approved_for_exit' RETURNING r.id,r.org_id`,[batchId]);
  invalid(row);
  await retireExitTicket(db,actor,row.id,row.org_id,"completed");
  await audit(db,actor,"complete_pre_report_exit","pre_report_exit_requests",row.id,{dispatch_batch_id:batchId});
}

// The legacy API takes one customer instruction per unit. Never infer a
// multi-order authorization from a single order or from another carton.
// Run inside the existing org transaction. A provisional instruction write
// must roll back unless we bind an exact, unconsumed, single-unit approval.
export async function checkLegacyExits(db:DB,target:{dispositions:string[]}|{batch:string;items?:string[]},
    bind?:Actor) {
  const {rows}=await db.query<{
    disposition_id:string; item_id:string; org_id:string; order_id:string|null;
    prior_id:string|null; request_id:string|null; revision:number; identity_state:string;
    action:string; customer_id:string; same_destination:boolean; batch_matches:boolean;
  }>(`SELECT d.id disposition_id,d.item_id,d.org_id,d.created_by customer_id,d.action,w.identity_state,
       o.id order_id,prior.request_id prior_id,COALESCE(prior.revision,0) revision,r.id request_id,
       (r.destination_snapshot=d.destination) same_destination,
       ($2::uuid IS NULL OR (b.destination_snapshot=d.destination AND b.action=d.action)) batch_matches
    FROM disposition_requests d JOIN warehouse_items w ON w.id=d.item_id AND w.org_id=d.org_id
    LEFT JOIN order_line_item_links l ON l.item_id=w.id AND l.unlinked_at IS NULL
    LEFT JOIN order_lines ol ON ol.id=l.order_line_id LEFT JOIN orders o ON o.id=ol.order_id AND o.org_id=d.org_id
    LEFT JOIN dispatch_batch_items bi ON bi.batch_id=$2 AND bi.disposition_id=d.id AND bi.released_at IS NULL
    LEFT JOIN dispatch_batches b ON b.id=bi.batch_id AND b.org_id=d.org_id
    LEFT JOIN LATERAL (SELECT request_id,revision FROM pre_report_exit_legacy_dispositions
      WHERE disposition_id=d.id ORDER BY revision DESC LIMIT 1) prior ON true
    LEFT JOIN LATERAL (
      SELECT x.id,x.destination_snapshot FROM pre_report_exit_requests x
      JOIN pre_report_exit_scopes s ON s.request_id=x.id AND s.item_ids=ARRAY[d.item_id]
      WHERE x.org_id=d.org_id AND x.order_id=o.id AND x.created_by=d.created_by AND x.status='approved_for_exit'
        AND x.reason='cancelled_before_inspection' AND x.reviewed_by IS NOT NULL AND x.destination_snapshot=d.destination
        AND x.seller_identity=jsonb_strip_nulls(jsonb_build_object('seller_id',d.return_info->>'seller_id',
          'seller_name',d.return_info->>'seller_name','seller_phone',d.return_info->>'seller_phone'))
        AND d.action=CASE WHEN x.exit_action='forward_domestic' THEN 'to_domestic_address' ELSE x.exit_action END
        AND NOT EXISTS (SELECT FROM pre_report_exit_withdrawals v WHERE v.request_id=x.id)
        AND (x.id=prior.request_id OR ($4 AND NOT EXISTS (SELECT FROM pre_report_exit_dispatches j WHERE j.request_id=x.id)
           AND NOT EXISTS (SELECT FROM pre_report_exit_legacy_dispositions v WHERE v.request_id=x.id)))
      ORDER BY (x.id=prior.request_id) DESC,x.created_at,x.id LIMIT 1
    ) r ON true
    WHERE (($1::uuid[] IS NOT NULL AND d.id=ANY($1)) OR ($2 IS NOT NULL AND b.id=$2
      AND ($3::uuid[] IS NULL OR d.item_id=ANY($3))))
      AND d.state='requested' AND (prior.request_id IS NOT NULL OR (o.paid_at IS NOT NULL AND o.state='cancelled'
        AND NOT EXISTS (SELECT FROM reports WHERE order_id=o.id AND published_version IS NOT NULL)
        AND NOT EXISTS (SELECT FROM report_publish_releases pub WHERE pub.order_id=o.id
          AND (cardinality(pub.free_storage_item_ids)=0 OR w.id=ANY(pub.free_storage_item_ids))
          AND NOT EXISTS (SELECT FROM report_release_status_overrides ov WHERE ov.release_id=pub.id AND ov.status='revoked'))))
    ORDER BY d.id`,["dispositions" in target?target.dispositions:null,"batch" in target?target.batch:null,
      "items" in target?target.items:null,Boolean(bind)]);
  for(const d of rows){
    invalid(d.request_id && d.order_id && d.identity_state==="identified" && d.same_destination && d.batch_matches);
    const review=await readExit(db,d.request_id,d.org_id);
    invalid(review.order_id===d.order_id && await stillEligible(db,review,[d.item_id]));
    guard(await exitOrderClear(db,review),"ITEM_FROZEN_OR_BLOCKED","Resolve the order or payment hold first.",409);
    if(d.prior_id===d.request_id)continue;
    invalid(bind && d.customer_id===bind.id && !review.used);
    const current=await one<{channels:string[]|null}>(db,`SELECT ${availableChannelsSql("$1::uuid")} channels`,[review.warehouse_id]);
    assertNewChannel(current.channels,d.action);
    await db.query(`INSERT INTO pre_report_exit_legacy_dispositions (request_id,org_id,item_id,disposition_id,revision)
      VALUES ($1,$2,$3,$4,$5)`,[d.request_id,d.org_id,d.item_id,d.disposition_id,d.revision+1]);
    if(d.prior_id)await retireExitTicket(db,bind,d.prior_id,d.org_id,"superseded");
    await db.query(`UPDATE tickets SET state='waiting_internal',revision=revision+1
      WHERE id=(SELECT ticket_id FROM pre_report_exit_requests WHERE id=$1) AND org_id=$2 AND state='waiting_customer'`,
      [d.request_id,d.org_id]);
    await audit(db,bind,"bind_pre_report_exit","pre_report_exit_requests",d.request_id,
      {disposition_id:d.disposition_id,item_id:d.item_id,reviewer_id:review.reviewed_by});
  }
  return rows.length;
}

export async function finishLegacyExit(db:DB,actor:Actor,dispositionId:string,outcome:"completed"|"cancelled") {
  const {rows:[row]}=await db.query<{request_id:string;org_id:string}>(`SELECT request_id,org_id
    FROM pre_report_exit_legacy_dispositions WHERE disposition_id=$1 ORDER BY revision DESC LIMIT 1`,[dispositionId]);
  if(!row)return;
  if(outcome==="completed"){
    const done=await db.query(`UPDATE pre_report_exit_requests SET status='completed',updated_at=now()
      WHERE id=$1 AND status='approved_for_exit'`,[row.request_id]);
    invalid(done.rowCount===1);
    await audit(db,actor,"complete_pre_report_exit","pre_report_exit_requests",row.request_id,{disposition_id:dispositionId});
  }
  await retireExitTicket(db,actor,row.request_id,row.org_id,outcome);
}
