import { qaReturnHold } from "./qa-return-status";
import type { DB } from "../db";
import { activeReinspectionSql } from "./report-reinspection";
import { guard, one, type Actor } from "./common";
import { resolveScopedWarehouses } from "./label-templates";
import { receivingReviewItemIds } from "./intake";

// One authority for the queue, scanner, same-order navigation and the locked
// write path. An order-level commitment is a last resort for legacy work, not
// a way to override a dispatch, carton, batch or physical item's warehouse.
export function inspectionWarehouseJoin(task:"t"|"t2"="t") {
  return `cross join lateral (
    with direct as (
      select ${task}.warehouse_id wh
      union all select d.warehouse_id from dispatch_work_items d where d.inspection_task_id=${task}.id
      union all select b.warehouse_id from compiled_task_batches b where b.id=${task}.compiled_batch_id
      union all select coalesce(c.warehouse_id,cl.warehouse_id) from packages c
        left join storage_locations cl on cl.id=c.location_id where c.id=${task}.carton_package_id
      union all select coalesce(il.warehouse_id,p.warehouse_id,pl.warehouse_id)
        from order_line_item_links x join warehouse_items i on i.id=x.item_id
        left join storage_locations il on il.id=i.location_id
        left join packages p on p.id=i.package_id left join storage_locations pl on pl.id=p.location_id
        where x.order_line_id=${task}.order_line_id and (x.id=${task}.assignment_id or x.id in (
          select gm.assignment_id from group_members gm where gm.group_id=${task}.group_id
        ))
    ), facts as (
      select wh from direct where wh is not null
      union all select sc.warehouse_id from order_sla_commitments sc
        join order_lines ol on ol.order_id=sc.order_id and ol.id=${task}.order_line_id
        where sc.status<>'cancelled' and sc.warehouse_id is not null
          and not exists(select 1 from direct where wh is not null)
    )
    select min(wh::text)::uuid warehouse_id, count(distinct wh)>1 conflicting from facts
  ) task_scope`;
}

export function inspectionWarehouseAllowed(parameter:"$1"|"$2"|"$4") {
  return `(not task_scope.conflicting and (${parameter}::text[] is null or task_scope.warehouse_id::text=any(${parameter}::text[])))`;
}

export async function inspectionTaskWarehouse(db:DB,id:string,actor?:Actor) {
  const authorized=actor?await resolveScopedWarehouses(db,actor):null;
  const scope=await one<{warehouse_id:string|null;allowed:boolean}>(db,
    `select task_scope.warehouse_id,${inspectionWarehouseAllowed("$2")} allowed
     from inspection_tasks t ${inspectionWarehouseJoin()} where t.id=$1`,[id,authorized]);
  guard(scope.allowed,"WAREHOUSE_SCOPE_DENIED","This task is unavailable in the current warehouse scope.",403);
  return scope.warehouse_id;
}

// An explicitly unverified batch cannot borrow a sibling's order-wide date.
export function inspectionDeadlineSql(legacyFallback:string) {
  return `case when t.compiled_batch_id is not null and ctb.batch_sla_days is null
    then coalesce(t.batch_sla_due_at,ctb.batch_sla_due_at) else ${legacyFallback} end`;
}
export const queueDeadlineSql=inspectionDeadlineSql("coalesce(t.batch_sla_due_at,ctb.batch_sla_due_at,dwi.sla_due_at,o.sla_due_at)");
export const queuePrioritySql="coalesce(dwi.priority,t.priority)";
export const queueOrderSql=`${queueDeadlineSql} asc nulls last,${queuePrioritySql} asc,o.samples_ready_at asc nulls last,o.created_at asc,t.id asc`;
// Keep the order hold visible to fulfillment, reporting and finance. An
// inspection can ignore this particular hold only when it has independently
// compiled, live physical scope disjoint from the audited wrong-item case.
export const inspectionOrderBlocksSql=`select ob.reason,ob.object_key,ob.opened_at
  from order_blocks ob where ob.order_id=o.id and ob.resolved_at is null
  and (ob.reason<>'report_correction_freeze' or t.reinspection_case_id is null
    or ob.object_key is distinct from t.reinspection_case_id::text)
  and not (ob.reason='identity_mismatch' and exists (
    select 1 from identification_batches wrong
    join order_lines wrong_line on wrong_line.id=wrong.order_line_id
      and wrong_line.order_id=o.id and wrong_line.org_id=o.org_id
    join audit_events fact on fact.entity_type='packages' and fact.entity_id=wrong.package_id
      and fact.action='identify_wrong_item_exception' and fact.after->>'batch_id'=wrong.id::text
      and fact.after->>'order_id'=o.id::text and fact.after->>'order_line_id'=wrong.order_line_id::text
      and fact.after->'item_ids'=to_jsonb(wrong.item_ids)
    join receiving_exceptions re on re.id::text=fact.after->>'exception_id'
      and re.order_id=o.id and re.org_id=o.org_id and re.package_id=wrong.package_id
      and re.exception_type='wrong_item' and re.status in ('open','waiting_customer','quarantined')
      and re.service_group_id is not distinct from wrong.service_group_id
    join compiled_task_batches batch on batch.id=t.compiled_batch_id and batch.order_id=o.id
      and batch.org_id=o.org_id and batch.order_line_id=t.order_line_id
      and batch.plan_version_id=t.sampling_plan_version_id
      and batch.service_type='inspection' and batch.status in ('compiled','in_progress')
    join sampling_plan_items picked on picked.plan_version_id=batch.plan_version_id
      and picked.assignment_id=t.assignment_id and picked.order_line_id=t.order_line_id
      and picked.org_id=o.org_id and picked.selection_role in ('selected_for_inspection','replacement_in')
    join order_line_item_links a on a.id=picked.assignment_id and a.item_id=picked.warehouse_item_id
      and a.order_line_id=t.order_line_id and a.org_id=o.org_id and a.unlinked_at is null
    join warehouse_items selected on selected.id=a.item_id and selected.org_id=o.org_id
      and selected.parent_item_id is null and selected.item_kind='physical_unit'
      and selected.identity_state='identified' and selected.custody_state in ('received','stored')
      and (not selected.label_readback_required or selected.label_readback_verified_at is not null)
    where t.group_id is null and t.carton_package_id is null and t.reinspection_case_id is null
      and wrong.batch_mode='wrong_item_exception' and wrong.org_id=o.org_id and wrong.order_id=o.id
      and wrong.id=case when ob.object_key ~ '^wrong_item:[a-f0-9]{8}(-[a-f0-9]{4}){3}-[a-f0-9]{12}$'
        then substring(ob.object_key from 12)::uuid end
      and cardinality(wrong.item_ids)>0
      and batch.order_line_id<>wrong.order_line_id and selected.id<>all(wrong.item_ids)
      and (batch.service_group_id is null or wrong.service_group_id is null
        or batch.service_group_id<>wrong.service_group_id)
      and not exists (select 1 from group_members shared where shared.assignment_id=a.id)
      and not exists (select 1 from inspection_groups reference_group
        join reference_samples basis on basis.id=reference_group.reference_id
        where reference_group.order_line_id=t.order_line_id and basis.item_id=any(wrong.item_ids))
  ))`;

export const queueStateSql=`t.paused_at,coalesce(t.pause_reason,dwi.pause_reason) pause_reason,dwi.dispatch_status,
  dwi.current_assignee_id dispatch_assignee_id,ctb.batch_sla_paused_at,ctb.skill_ready,ctb.calibration_ready,
  ${queuePrioritySql} priority,${queueDeadlineSql} sla_due_at,
  coalesce(${queueDeadlineSql}<=now() and ctb.batch_sla_paused_at is null,false) sla_overdue,
  ceil(extract(epoch from (${queueDeadlineSql}-now()))/60)::int sla_remaining_minutes,
  (select jsonb_build_object('case_id',c.id,'case_code',c.case_code,'report_batch_id',br.compiled_batch_id,
      'returns',(select jsonb_agg(jsonb_build_object('key',p->>'item_key','reason',qa.reason)
                    order by qa.created_at desc,qa.id)
        from report_qa_return_items qa
        join report_fact_versions f on f.id=qa.fact_version_id and f.business_report_id=br.id
        cross join lateral jsonb_array_elements(rw.points) p
        where qa.business_report_id=br.id and qa.org_id=c.org_id and qa.status='open'
          and t.state='IN_PROGRESS' and qa.target_type<>'translation_item'
          and coalesce(qa.task_id::text,qa.before_snapshot->>'task_id')=t.id::text
          and f.facts#>>'{reinspection,case_id}'=c.id::text
          and (qa.target_ref=p->>'item_key' or qa.before_snapshot#>>'{evidence,capture_key}'=p->>'item_key'
               or qa.target_type='customer_requirement')),
      'review',(select jsonb_build_object('report_id',br.id,'fact_id',fv.id,'version',fv.fact_version)
        from report_fact_versions fv where c.status='awaiting_qa_revision' and fv.business_report_id=br.id
          and fv.status='frozen' and fv.fact_version=br.current_fact_version
          and fv.facts#>>'{reinspection,case_id}'=c.id::text
          and fv.facts#>>'{reinspection,source_release_id}'=c.affected_release_id::text
          and not exists(select 1 from report_reinspection_tasks member join inspection_tasks job on job.id=member.task_id
            where member.correction_case_id=c.id and (job.state<>'SUBMITTED'
              or not coalesce(fv.facts#>'{reinspection,tasks}' @> jsonb_build_array(
                jsonb_build_object('id',job.id,'revision',job.revision)),false)))),
      '_requesters',jsonb_build_array(c.opened_by,rw.authorized_by),'active',${activeReinspectionSql}) from report_reinspection_tasks rw
     join report_correction_cases c on c.id=rw.correction_case_id
     join report_business_reports br on br.id=c.business_report_id where rw.task_id=t.id) reinspection,
  array(select hold.reason from (${inspectionOrderBlocksSql}) hold order by hold.opened_at) order_blocks`;

// Full-quantity legacy intake can create a READY task before a plan exists.
// Distinguish this internal queue marker from an actual missing M10 scope:
// it must never block a compiled sibling or open a paid-evidence case.
export const uncompiledPaidVideo = "uncompiled_paid_video";
export function blocksPaidWork(compiled:string[]|null|undefined,gaps:string[]=[]) {
  return gaps.some(code=>code===uncompiledPaidVideo ? compiled?.length===0 :
    compiled?.includes(code) || (code==="M10" && compiled?.length===0));
}

export async function inspectionPhysicalItemScope(db:DB,taskIds:string[]) {
  if(!taskIds.length)return [];
  return (await db.query<{task_id:string;item_id:string}>(`
    select t.id task_id,physical.item_id
    from inspection_tasks t
    cross join lateral (
      select a.item_id from order_line_item_links a where t.group_id is null and a.id=t.assignment_id
      union
      select a.item_id from group_members m join order_line_item_links a on a.id=m.assignment_id where m.group_id=t.group_id
      union
      select basis.item_id from inspection_groups g join reference_samples basis on basis.id=g.reference_id
        where g.id=t.group_id
    ) physical where t.id=any($1::uuid[])`,[taskIds])).rows;
}

// The queue uses the same physical scope and receiving case lookup as the
// locked command, without exposing another case, item or customer's evidence.
export async function projectReceivingInspectionHolds(db:DB,tasks:Record<string,any>[]) {
  const active=tasks.filter(task=>task.state==="READY"||task.state==="IN_PROGRESS");
  const members=await inspectionPhysicalItemScope(db,active.map(task=>task.id));
  const heldItems=await receivingReviewItemIds(db,[...new Set(members.map(x=>x.item_id))]);
  const heldTasks=new Set(members.filter(x=>heldItems.has(x.item_id)).map(x=>x.task_id));
  for(const task of active)task.receiving_review_pending=heldTasks.has(task.id);
}

export function queueAction(task:Record<string,any>,actor:Actor,gaps:string[]=task.line_attributes?.paid_scope_blocked??[]) {
  // Queue rows use the server's line-level gaps; task detail is hydrated
  // individually. Missing evidence takes priority over compilation on both.
  const videoCompilationPending=task.compiled_modules?.length===0 && !gaps.includes("M10") &&
    (gaps.includes(uncompiledPaidVideo) || task.paid_video_compilation_pending===true);
  const paidScopeBlocked=videoCompilationPending || blocksPaidWork(task.compiled_modules,gaps);
  const assignedElsewhere=Boolean([task.assignee_id,task.dispatch_assignee_id].some(id=>id&&id!==actor.id));
  const paused=Boolean(task.paused_at||["paused","handover_pending","cancelled","completed"].includes(task.dispatch_status));
  const available=task.reinspection?Boolean(task.reinspection.active):["queued","inspecting"].includes(task.order_state)||
    Boolean(task.carton_package_id&&["awaiting_samples","samples_ready"].includes(task.order_state));
  const blocked=Boolean(paidScopeBlocked||paused||task.receiving_review_pending||task.order_blocks?.length||task.instruction_application_pending||!available);
  // Do not show the operator a claim button for their own approval/request.
  // Never return the internal identity comparison to any client.
  const requester=task.reinspection?._requesters?.includes(actor.id)===true;
  const canAct=actor.roles.includes("inspector")&&!assignedElsewhere&&!blocked&&!requester;
  return {
    ...(task.reinspection ? {reinspection:Object.fromEntries(Object.entries(task.reinspection).filter(([k])=>k!=="_requesters")),
      returned_reason:task.reinspection.returns?.[0]?.reason??null,
      independent_operator_required:requester} : {}),
    assigned_elsewhere:assignedElsewhere, blocked, paused, paid_scope_blocked:paidScopeBlocked,
    ...(videoCompilationPending ? {paid_video_compilation_pending:true} : {}),
    ...(task.pause_reason===qaReturnHold ? {qa_return_handover_required:true} : {}),
    can_claim:canAct&&task.state==="READY",
    can_resume:canAct&&task.state==="IN_PROGRESS"&&task.assignee_id===actor.id&&
      (Boolean(task.reinspection?.active)||task.order_state==="inspecting"||Boolean(task.carton_package_id)),
  };
}
