import type { DB } from "../db";
import { audit, guard, one, type Actor } from "./common";
import { emitCommunicationEvent, type CommunicationRecipientTarget } from "./communications";
import { assertWarehouseAccess, resolveScopedWarehouses } from "./label-templates";
import { computeEffectiveStaffPermissions, requireStaffPermission } from "./rbac-admin";
import { convertMeasurementUnit } from "./measurement-units";
import { reportMediaSource } from "./report-evidence";
import { refreshGroupMeasurements } from "./report-reinspection-groups";
import { assertOriginalPaidScopeValid } from "./paid-scope-recovery";

type CaseRef = {
  id:string; order_id:string; org_id:string; affected_fact_version_id:string;
  affected_release_id:string; business_report_id:string; opened_by:string;
};

type Point = {
  id:string; item_key:string; method:string; unit:string; typed_value:number;
  task_id:string; source_task_id?:string; component:string; point_label_en?:string; point_label_zh?:string;
};

function verified(condition:unknown): asserts condition {
  guard(condition,"INVALID_CORRECTION_TARGET",
    "Check the original published measurements, item custody, independent approval and rework authorization.",409);
}

// An accepted ticket or a paid generic invoice is not an execution entitlement.
// Extra paid work remains in the approved scope-change / paid compiler pipeline.
const freeRework = `c.responsibility='platform_error' and exists (
  select 1 from receivable_obligations ro where ro.id=c.rework_obligation_id
    and ro.order_id=c.order_id and ro.org_id=c.org_id and ro.state='paid'
    and ro.purpose='customer_reinspection' and ro.amount_cents=0 and ro.rework_zero_fee
    and ro.source_ref_type='report_correction' and ro.source_ref_id=c.id::text
    and ro.free_authorization->>'kind'='platform_rework_zero_fee')`;

export const activeReinspectionSql = `exists (select 1 from report_reinspection_tasks rt
  join report_correction_cases c on c.id=rt.correction_case_id
  join report_business_reports br on br.id=c.business_report_id and br.order_id=c.order_id and br.org_id=c.org_id
  join order_line_item_links a on a.id=rt.source_assignment_id and a.item_id=rt.warehouse_item_id
    and a.org_id=c.org_id and a.order_line_id=br.order_line_id and a.unlinked_at is null
  join warehouse_items w on w.id=rt.warehouse_item_id and w.org_id=c.org_id
  left join storage_locations sl on sl.id=w.location_id
  left join packages pkg on pkg.id=w.package_id and pkg.org_id=c.org_id
  where rt.task_id=t.id and t.reinspection_case_id=c.id and t.order_line_id=br.order_line_id and t.assignment_id=a.id
    and exists(select 1 from orders actual where actual.id=c.order_id and actual.org_id=c.org_id
      and actual.state in ('queued','inspecting','qa_review','report_ready','action_pending'))
    and coalesce(sl.warehouse_id,pkg.warehouse_id)=t.warehouse_id
    and w.id=any(c.frozen_item_ids) and w.custody_state in ('stored','received')
    and c.status in ('reinspection_in_progress','awaiting_qa_revision')
    and ${freeRework}
    and exists (select 1 from report_reinspection_sources(c.id,w.id) source
      where source.root_id=rt.source_task_id and source.assignment_id=rt.source_assignment_id
        and source.warehouse_id=t.warehouse_id and source.points=rt.points)
    and exists(select 1 from order_blocks ob where ob.order_id=c.order_id and ob.reason='report_correction_freeze'
      and ob.object_key=c.id::text and ob.resolved_at is null)
    and not exists(select 1 from order_blocks ob where ob.order_id=c.order_id and ob.resolved_at is null
      and (ob.reason<>'report_correction_freeze' or ob.object_key is distinct from c.id::text))
    and not exists(select 1 from report_publish_releases r join report_fact_versions f on f.id=r.fact_version_id
      join report_fact_versions src on src.id=c.affected_fact_version_id
      where r.business_report_id=c.business_report_id and r.release_kind='amendment' and f.fact_version>src.fact_version)
)`;

// "measurement" and "main" are legacy input keys, not sample labels.
// A physical UUID is a separate identity claim and must match the same unit.
export const unverifiedReinspectionItem="Item identity not verified";
export function reinspectionComponent(id:string,itemId:string,itemCode:string|null) {
  const placeholder=id==="measurement" || id==="main";
  if(!placeholder && !/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(id)) return id;
  return {id,code:(placeholder || id===itemId) && itemCode?.trim() ? itemCode : unverifiedReinspectionItem};
}

// Never pass the customer's prose, staff investigation or ticket attachments to
// a warehouse operator. The original point readings and instructions are enough.
export async function hydrateReinspection(db:DB,t:Record<string,any>,actor?:Actor) {
  const info=(await db.query<{points:Point[];case_code:string;active:boolean;authorized_by:string;item_id:string;item_code:string|null}>(
    `select rt.points,c.case_code,rt.authorized_by,${activeReinspectionSql} active,w.id item_id,
      case when t.reinspection_case_id=c.id and a.id=t.assignment_id and a.item_id=w.id and a.org_id=c.org_id
        and w.org_id=c.org_id and a.order_line_id=t.order_line_id and src.order_line_id=t.order_line_id
        and src.warehouse_id=t.warehouse_id and src.reinspection_case_id is null
        and exists(select 1 from report_business_reports b where b.id=c.business_report_id
          and b.org_id=c.org_id and b.order_id=c.order_id and b.order_line_id=t.order_line_id)
        and (src.assignment_id=a.id or exists(select 1 from group_members g
          where g.group_id=src.group_id and g.order_line_id=t.order_line_id and g.assignment_id=a.id)) then w.code end item_code
      from report_reinspection_tasks rt
      join report_correction_cases c on c.id=rt.correction_case_id
      join inspection_tasks t on t.id=rt.task_id
      join inspection_tasks src on src.id=rt.source_task_id
      join warehouse_items w on w.id=rt.warehouse_item_id
      join order_line_item_links a on a.id=rt.source_assignment_id
      where rt.task_id=$1 ${actor?"for share of c,w,a":""}`,[t.id])).rows[0];
  if(!info) return;
  if(actor) {
    verified(info.active);
    await requireReinspectionOperator(db,t.id,actor.id);
  }
  const confirmedCode="item_code" in t && (t.item_id!==info.item_id || t.item_code!==info.item_code)
    ? null : info.item_code;
  if("item_code" in t) t.item_code=confirmedCode;
  const checks=info.points.map(p=>{
    const original=t.content.checks.find((x:{key:string})=>x.key===p.item_key);
    const name=p.item_key.replace(/_/g," ");
    // Use this exact published source and its versioned template, never a
    // later catalog revision. Only these known legacy points have fixed labels.
    const legacyZh=p.item_key==="chest_width"?"胸宽":p.item_key==="sleeve_width"?"袖宽":
      p.item_key==="body_length"?"衣长":undefined;
    return {key:p.item_key, component:p.component, label:p.point_label_en?.trim() || original?.label?.trim() || name,
      zh:p.point_label_zh?.trim() || original?.zh?.trim() || legacyZh || name, method:p.method, unit:p.unit,
      type:"number", kind:"measurement", required:true, evidence:true,
      precision:original?.precision, retry_threshold:original?.retry_threshold};
  });
  // Keep the source component as the immutable result key. Resolve its
  // operator-facing identity before either completeness or task detail uses it.
  const components=[...new Set(info.points.map(p=>p.component))].map(id=>
    reinspectionComponent(id,info.item_id,confirmedCode));
  t.content={...t.content,checks,shots:[],order_shots:[],components};
  t.reinspection={...t.reinspection,case_code:info.case_code,active:info.active,
    points:info.points.map(p=>({key:p.item_key,value:p.typed_value,unit:p.unit}))};
}

async function notifyInspectors(db:DB,actor:Actor,taskId:string,warehouse:string,openerId:string) {
  const candidates=(await db.query<{id:string;roles:string[]}>(
    `select u.id,array_agg(sr.role) roles from users u join staff_roles sr on sr.user_id=u.id
      left join staff_profiles sp on sp.user_id=u.id where u.status='active' and sr.role='inspector'
      and (sp.user_id is null or (sp.employment_status='active' and sp.account_security_status='active'))
      group by u.id`)).rows;
  const recipients:CommunicationRecipientTarget[]=[];
  for(const candidate of candidates) {
    const staff:Actor={...candidate,kind:"staff",org:null};
    const scope=await resolveScopedWarehouses(db,staff);
    if(actor.id===staff.id || openerId===staff.id || (scope && !scope.includes(warehouse))) continue;
    const effective=await computeEffectiveStaffPermissions(db,staff);
    if(!effective.permissions.includes("qc.submit")) continue;
    recipients.push({userId:staff.id,kind:"staff",associatedTodoKind:"inspection",associatedTodoId:taskId});
  }
  if(recipients.length) await emitCommunicationEvent(db,{
    sourceKind:"manual_targeted",eventType:"task.reinspection_ready",templateCode:"task.reinspection_ready",
    entityType:"inspection_task",entityId:taskId,channels:["in_app"],recipients,createdBy:actor.id,
    dedupeKey:"task.reinspection_ready:"+taskId,metadata:{task_id:taskId},
  });
  return recipients.length;
}

export async function authorizeReinspection(db:DB,actor:Actor,correction:CaseRef,itemIds:string[]) {
  await requireStaffPermission(db,actor,"qc.qa_approve");
  await requireSeparatePeople(db,actor,[correction.opened_by]);
  // Serialize competing approvals on this report, not on the whole order.
  await db.query("select id from report_business_reports where id=$1 for update",[correction.business_report_id]);
  const old=await db.query("select task_id from report_reinspection_tasks where correction_case_id=$1",[correction.id]);
  if(old.rowCount) return;
  verified(!(await db.query(`select 1 from report_reinspection_tasks rt join report_correction_cases other
    on other.id=rt.correction_case_id where other.business_report_id=$1
    and other.status in ('reinspection_in_progress','awaiting_qa_revision')`,[correction.business_report_id])).rowCount);
  const rows=(await db.query<{
    task_id:string;item_id:string;warehouse_id:string;assignment_id:string;points:Point[];due_at:string|null;
    order_line_id:string;modules:string[];
  }>(`select t.id task_id,w.id item_id,t.warehouse_id,t.order_line_id,a.id assignment_id,source.points,source.modules,
      (select min(tc.due_at) from ticket_collaborations tc where tc.linked_entity_type='report_correction_cases'
       and tc.linked_entity_id=c.id::text and tc.org_id=c.org_id) due_at
    from report_correction_cases c cross join lateral unnest($2::uuid[]) selected(item_id)
    cross join lateral report_reinspection_sources(c.id,selected.item_id) source
    join inspection_tasks t on t.id=source.root_id
    join order_line_item_links a on a.id=source.assignment_id
    join warehouse_items w on w.id=selected.item_id
    where c.id=$1 and c.status='reinspection_in_progress' and ${freeRework}
    order by w.id for share of t,w,a`,[correction.id,itemIds])).rows;
  verified(rows.length>0 && rows.length===itemIds.length && new Set(rows.map(r=>r.item_id)).size===itemIds.length);
  await assertOriginalPaidScopeValid(db,correction.order_id,{
    order_line_id:rows[0]!.order_line_id,fact_version_id:correction.affected_fact_version_id,
  });
  for(const row of rows) {
    await assertWarehouseAccess(db,actor,row.warehouse_id);
    // Do not silently turn top/bottom or a prior amended component into a main-piece reading.
    verified(row.points?.length && row.points.length<=60 && row.points.every(p=>p.component && p.component.length<=64) &&
      new Set(row.points.map(p=>p.item_key)).size===row.points.length);
    const task=await one<{id:string}>(db,`insert into inspection_tasks
      (order_line_id,template_version_id,assignment_id,state,warehouse_id,priority,required_skill_code,
       measurement_template_version_id,sampling_plan_version_id,compiled_batch_id,compiled_modules,required_device_roles,
       calibration_verified,batch_sla_due_at,reinspection_case_id)
      select order_line_id,template_version_id,$4::uuid,'READY',warehouse_id,priority,required_skill_code,
        measurement_template_version_id,sampling_plan_version_id,compiled_batch_id,
        array(select m from unnest($5::text[]) m where m in ('M02','M05','measurements')),
        required_device_roles,calibration_verified,$2::timestamptz,$3
      from inspection_tasks where id=$1 returning id`,[row.task_id,row.due_at,correction.id,row.assignment_id,row.modules]);
    await db.query(`insert into report_reinspection_tasks
      (task_id,correction_case_id,source_task_id,source_assignment_id,warehouse_item_id,points,authorized_by)
      values ($1,$2,$3,$4,$5,$6::jsonb,$7)`,[task.id,correction.id,row.task_id,row.assignment_id,row.item_id,JSON.stringify(row.points),actor.id]);
    await db.query(`insert into dispatch_work_items
      (warehouse_id,task_domain,source_entity_id,inspection_task_id,required_role,required_skill_code,
       priority,dispatch_status,sla_due_at,created_by)
      select warehouse_id,'inspection',id::text,id,'inspector',required_skill_code,priority,'queued',batch_sla_due_at,$2
        from inspection_tasks where id=$1`,[task.id,actor.id]);
    const notified=await notifyInspectors(db,actor,task.id,row.warehouse_id,correction.opened_by);
    await audit(db,actor,"reinspection_task_authorized","inspection_tasks",task.id,
      {case_id:correction.id,source_task_id:row.task_id,source_release_id:correction.affected_release_id,notified});
  }
}

// Account aliases, staff numbers and verified mailboxes can identify the same
// operator even when a session or role changes. No super-admin bypass.
async function requireSeparatePeople(db:DB,actor:Pick<Actor,'id'>,others:string[]) {
  const conflict=await db.query(
    `with people as (
      select user_id, 'staff:'||lower(trim(employee_no)) k from staff_profiles
      union all select user_id,'mail:'||lower(trim(work_email)) from staff_profiles
      union all select user_id,'mail:'||lower(trim(normalized_email::text)) from user_emails where verified_at is not null
    ) select 1 from people me join people p using(k) where me.user_id=$1 and p.user_id=any($2::uuid[]) limit 1`,
    [actor.id,others]);
  guard(!others.includes(actor.id) && !conflict.rowCount,"REPORT_VARIANT_QA_SOD_VIOLATION",
    "Request, authorization, inspection and independent review must remain separate.",403);
}

export async function requireReinspectionOperator(db:DB,taskId:string,operatorId:string) {
  const rt=await one<{authorized_by:string;opened_by:string}>(db,
    `select rt.authorized_by,c.opened_by from report_reinspection_tasks rt
     join report_correction_cases c on c.id=rt.correction_case_id where rt.task_id=$1`,[taskId]);
  await requireSeparatePeople(db,{id:operatorId},[rt.authorized_by,rt.opened_by]);
}

export async function requireIndependentReinspectionQa(db:DB,actor:Actor,facts:Record<string,unknown>) {
  const trace=facts.reinspection as {case_id?:string}|undefined;
  if(!trace?.case_id) return;
  const people=await db.query<{id:string}>(`select distinct unnest(array[c.opened_by,rt.authorized_by,t.assignee_id,
      ir.recorded_by,ma.uploaded_by]) id from report_reinspection_tasks rt
      join inspection_tasks t on t.id=rt.task_id join report_correction_cases c on c.id=rt.correction_case_id
      left join inspection_results ir on ir.task_id=t.id left join media_assets ma on ma.task_id=t.id
      where c.id=$1`,[trace.case_id]);
  verified(people.rows.length);
  await requireSeparatePeople(db,actor,people.rows.map(p=>p.id).filter(Boolean));
}

// r is an actual result. A targeted QA return starts a new attempt window
// only for the named task and point; old readings remain visible in history.
// The compiler rejects duplicate point keys on distinct components.
export function reinspectionAttemptCurrent(withPhoto=false) {
  return `not exists(select 1 from report_qa_return_items qa
    join report_reinspection_tasks origin on origin.task_id=r.task_id
    join report_correction_cases cc on cc.id=origin.correction_case_id
      and qa.business_report_id=cc.business_report_id and qa.org_id=cc.org_id
    where coalesce(qa.task_id::text,qa.before_snapshot->>'task_id')=r.task_id::text
      and qa.target_type<>'translation_item'
      and (qa.target_ref=r.item_key or qa.before_snapshot#>>'{evidence,capture_key}'=r.item_key
        or qa.target_type='customer_requirement')
      and (r.recorded_at<=qa.created_at${withPhoto?" or m.created_at<=qa.created_at":""}))`;
}

export async function checkReinspectionEvidence(db:DB,taskId:string) {
  const rows=(await db.query<{
    id:string;task_id:string;item_key:string;component:string;attempt:number;typed_value:number;unit:string;method:string;
    recorded_at:string;reason:string|null;source_id:string;original_task_id:string;item_code:string;
    evidence_id:string;sha256:string;org_id:string;order_id:string;
  }>(`select r.id,r.task_id,r.item_key,r.component,r.attempt,r.typed_value,r.unit,r.method,r.recorded_at::text,
        r.reason,p->>'id' source_id,rt.source_task_id original_task_id,w.code item_code,
        photo.id evidence_id,photo.sha256,c.org_id,c.order_id
      from report_reinspection_tasks rt
      join report_correction_cases c on c.id=rt.correction_case_id
      join warehouse_items w on w.id=rt.warehouse_item_id and w.org_id=c.org_id
      cross join lateral jsonb_array_elements(rt.points) p
      join inspection_results r on r.task_id=rt.task_id and r.item_key=p->>'item_key'
        and r.method=p->>'method' and r.unit=p->>'unit' and r.is_final and r.status='RECORDED'
        and r.component=p->>'component' and jsonb_typeof(r.typed_value)='number'
      join lateral (select m.id,m.sha256 from media_assets m
        where m.task_id=rt.task_id and m.org_id=c.org_id and m.order_id=c.order_id and m.result_id=r.id
          and m.item_id=w.id and m.point_code=r.item_key and m.component=r.component
          and m.kind='shot' and m.status='ready' and m.created_at>=rt.authorized_at
          and m.mime like 'image/%' and m.uploaded_by=r.recorded_by
          and ${reinspectionAttemptCurrent(true)}
          and not exists(select 1 from media_assets old where old.task_id=rt.source_task_id and old.sha256=m.sha256)
          and not exists(select 1 from report_fact_versions fv, lateral jsonb_array_elements(fv.facts->'evidence_index') e
            where fv.id=c.affected_fact_version_id and e->>'original_sha256'=m.sha256)
        order by m.created_at desc,m.id limit 1
      ) photo on true
      where rt.task_id=$1 order by r.item_key`,[taskId])).rows;
  const expected=(await one<{n:number}>(db,"select jsonb_array_length(points) n from report_reinspection_tasks where task_id=$1",[taskId])).n;
  guard(rows.length===expected && new Set(rows.map(r=>r.sha256)).size===expected,"INSPECTION_INCOMPLETE",
    "Record each original point and attach its own new, verifiable measurement photo.",409);
  for(const r of rows) await reportMediaSource(db,r.org_id,r.order_id,{
    evidence_id:r.evidence_id,media_kind:"photo",original_sha256:r.sha256,
  },"verify_original");
  return rows;
}

// Build the amendment from the pinned release, never from a new sample plan,
// today's template, or a different task for the same order. Retain all unchanged
// sections. A checked result and its photo both point to the new physical work.
export async function reinspectionFacts(db:DB,actor:Actor,reportId:string,caseId:string) {
  const src=(await db.query<{
    facts:Record<string,any>;affected_release_id:string;affected_fact_version_id:string;
    report_locale_set:string[];primary_report_locale:string;locale_set_source:string;template_semantic_version:string;
  }>(`select f.facts,c.affected_release_id,c.affected_fact_version_id,f.report_locale_set,
       f.primary_report_locale,f.locale_set_source,f.template_semantic_version
     from report_correction_cases c join report_fact_versions f on f.id=c.affected_fact_version_id
       and f.business_report_id=c.business_report_id and f.org_id=c.org_id
     where c.business_report_id=$1 and c.id=$2 and c.status in ('reinspection_in_progress','awaiting_qa_revision')
       and ${freeRework} for update of c`,[reportId,caseId])).rows[0];
  verified(src);
  const tasks=(await db.query<{id:string;state:string;warehouse_id:string;revision:number;active:boolean;compiled_modules:string[];
    warehouse_item_id:string;item_code:string;assignee_id:string}>(
    `select t.id,t.state,t.warehouse_id,t.revision,t.compiled_modules,t.assignee_id,rt.warehouse_item_id,w.code item_code,
        ${activeReinspectionSql} active from report_reinspection_tasks rt join inspection_tasks t on t.id=rt.task_id
      join warehouse_items w on w.id=rt.warehouse_item_id
      where rt.correction_case_id=$1 order by t.id for update of t,w`,[caseId])).rows;
  verified(tasks.length && tasks.every(t=>t.active && t.state==='SUBMITTED') && tasks.some(t=>t.assignee_id===actor.id));
  const facts=src.facts;
  const units=[];
  const changed=new Set<string>();
  for(const task of tasks) {
    await assertWarehouseAccess(db,actor,task.warehouse_id);
    const checks=await checkReinspectionEvidence(db,task.id);
    facts.tasks.push({id:task.id,state:task.state,group_id:null,warehouse_item_id:task.warehouse_item_id,
      item_code:task.item_code,compiled_modules:task.compiled_modules,reinspection:true});
    units.push({id:task.id,revision:task.revision,source_task_id:checks[0]!.original_task_id});
    for(const r of checks) {
      const old=facts.inspection_results.find((p:Point)=>p.id===r.source_id && (p.task_id===r.original_task_id || p.source_task_id===r.original_task_id));
      verified(old && old.component===r.component && old.item_key===r.item_key && !changed.has(r.source_id));
      changed.add(r.source_id);
      if(old.tolerance?.customer_supplied) {
        const tol=old.tolerance;
        const result=convertMeasurementUnit(r.typed_value,r.unit,tol.unit);
        const deviation=Math.round((result-tol.target)*10000)/10000;
        old.tolerance={...tol,converted_value:result,deviation,within_customer_tolerance:deviation>=-tol.minus && deviation<=tol.plus};
      }
      Object.assign(old,{id:r.id,task_id:r.task_id,previous_task_id:old.task_id,source_task_id:r.original_task_id,source_result_id:r.source_id,
        attempt:r.attempt,component:r.component,typed_value:r.typed_value,recorded_at:r.recorded_at,reason:r.reason});
      facts.evidence_index.push({evidence_id:r.evidence_id,task_id:r.task_id,capture_key:r.item_key,checkpoint_code:r.item_key,
        evidence_purpose:"inspection_measurement",media_kind:"photo",original_sha256:r.sha256});
    }
  }
  refreshGroupMeasurements(facts,changed);
  facts.reinspection={case_id:caseId,source_release_id:src.affected_release_id,source_fact_id:src.affected_fact_version_id,tasks:units};
  await db.query("update report_correction_cases set status='awaiting_qa_revision',updated_at=now() where id=$1",[caseId]);
  return src;
}

export async function applyReinspectionRelease(db:DB,actor:Actor,reportId:string,facts:Record<string,any>,kind:string) {
  const trace=facts.reinspection;
  const jobs=(await db.query<{id:string;state:string;revision:number;active:boolean;case_id:string;affected_release_id:string}>(
    `select t.id,t.state,t.revision,${activeReinspectionSql} active,c.id case_id,c.affected_release_id
      from report_correction_cases c join report_reinspection_tasks rt on rt.correction_case_id=c.id
      join inspection_tasks t on t.id=rt.task_id join warehouse_items w on w.id=rt.warehouse_item_id
      where c.business_report_id=$1 and c.status in ('reinspection_in_progress','awaiting_qa_revision')
      order by t.id for update of c,t,w`,[reportId])).rows;
  if(!jobs.length) {
    verified(!trace || kind==="supplemental_locale");
    return;
  }
  verified(kind==="amendment" && trace?.tasks?.length===jobs.length && jobs.every(t=>t.active && t.state==="SUBMITTED" &&
    t.case_id===trace.case_id && t.affected_release_id===trace.source_release_id &&
    trace.tasks.some((f:{id:string;revision:number})=>f.id===t.id && f.revision===t.revision)));
  await requireIndependentReinspectionQa(db,actor,facts);
  for(const t of jobs) {
    const checks=await checkReinspectionEvidence(db,t.id);
    verified(checks.every(r=>facts.inspection_results.some((f:Point)=>f.id===r.id&&f.typed_value===r.typed_value) &&
      facts.evidence_index.some((e:{evidence_id:string;original_sha256:string})=>e.evidence_id===r.evidence_id&&e.original_sha256===r.sha256)));
  }
  const ids=jobs.map(t=>t.id);
  await db.query("update inspection_tasks set state='QA_APPROVED',revision=revision+1 where id=any($1::uuid[])",[ids]);
  await db.query("update dispatch_work_items set dispatch_status='completed',updated_at=now() where inspection_task_id=any($1::uuid[])",[ids]);
  await db.query(`update task_execution_leases set status='released',ended_at=now(),end_reason='reinspection_published'
    where status in ('active','paused') and work_item_id in
      (select id from dispatch_work_items where inspection_task_id=any($1::uuid[]))`,[ids]);
}

export async function closeReinspectionJobs(db:DB,caseId:string) {
  const ids=(await db.query<{id:string}>(`update inspection_tasks t set state='VOID',revision=revision+1
    from report_reinspection_tasks rt where rt.task_id=t.id and rt.correction_case_id=$1
    and t.state not in ('VOID','QA_APPROVED') returning t.id`,[caseId])).rows.map(t=>t.id);
  if(ids.length) {
    await db.query("update dispatch_work_items set dispatch_status='cancelled',updated_at=now() where inspection_task_id=any($1::uuid[])",[ids]);
    await db.query(`update task_execution_leases set status='revoked',ended_at=now(),end_reason='correction_closed'
      where status in ('active','paused') and work_item_id in
      (select id from dispatch_work_items where inspection_task_id=any($1::uuid[]))`,[ids]);
  }
}

// Case and support projections have already checked their report's warehouse.
// No customer request text or employee-only evidence URL is returned here.
export function reinspectionSummarySql(alias:"c"|"rc") {
  return `(select jsonb_build_object(
    'stage',case when cc.status='superseded' then 'superseded'
      when cc.status in ('closed_with_limitations','revoked') then cc.status
      when cc.physical_custody_at_open='fully_outbound' then 'outbound_review'
      when exists(select 1 from report_reinspection_tasks rt where rt.correction_case_id=cc.id)
        then case when revision.id is not null then 'published' else cc.status end
      when cc.responsibility<>'platform_error' then 'scope_required'
      when coalesce(cardinality(cc.frozen_item_ids),0)=0 or exists(
        select 1 from unnest(cc.frozen_item_ids) item(id)
         where (select count(*) from report_reinspection_sources(cc.id,item.id))<>1
      ) then 'source_required'
      else 'approval_required' end,
    'release_id',revision.id,'release_code',revision.release_code,
    'jobs',coalesce((select jsonb_agg(jsonb_build_object('id',t.id,'state',t.state,'item_code',w.code,
      'points',jsonb_array_length(rt.points),
      'outcome',case when t.state='QA_APPROVED' then (
        select jsonb_agg(jsonb_build_object('label',coalesce(p->>'point_label_en',ir.item_key),
          'label_zh',coalesce(p->>'point_label_zh',ir.item_key),'value',ir.typed_value,'unit',ir.unit) order by ir.item_key)
        from inspection_results ir join lateral jsonb_array_elements(rt.points) p on p->>'item_key'=ir.item_key
        where ir.task_id=t.id and ir.is_final and ir.status='RECORDED') end,
      'recorded',(select count(*) from inspection_results ir where ir.task_id=t.id and ir.status='RECORDED' and ir.is_final),
      'evidence',(select count(*) from media_assets m where m.task_id=t.id and m.kind='shot' and m.status='ready' and m.result_id is not null)
    ) order by w.code)
     from report_reinspection_tasks rt join inspection_tasks t on t.id=rt.task_id
     join warehouse_items w on w.id=rt.warehouse_item_id and w.org_id=cc.org_id
     where rt.correction_case_id=cc.id),'[]'::jsonb))
    from report_correction_cases cc join report_fact_versions original on original.id=cc.affected_fact_version_id
    left join lateral (select rel.id, rel.release_code from report_publish_releases rel
      join report_fact_versions fresh on fresh.id=rel.fact_version_id and fresh.fact_hash=rel.fact_hash
      where rel.business_report_id=cc.business_report_id and rel.release_kind='amendment'
        and fresh.facts#>>'{reinspection,case_id}'=cc.id::text
        and fresh.facts#>>'{reinspection,source_release_id}'=cc.affected_release_id::text
      order by rel.published_at desc limit 1) revision on true
    where cc.id=${alias}.id)`;
}

export async function reinspectionShot(db:DB,actor:Actor,input:{
  task_id?:string|null;item_id?:string|null;order_id?:string|null;point_code?:string|null;
  component?:string|null;result_id?:string|null;shot_code?:string|null;package_id?:string|null;kind:string;sha256:string;
}) {
  if(!input.task_id) return null;
  const row=(await db.query(`select t.assignee_id,t.warehouse_id,t.state,t.paused_at,rt.authorized_by,
      rt.warehouse_item_id item_id, c.order_id, rt.source_task_id, ${activeReinspectionSql} active,
      exists(select 1 from jsonb_array_elements(rt.points) p where p->>'item_key'=$2 and p->>'component'=$3) as matches
      from report_reinspection_tasks rt join inspection_tasks t on t.id=rt.task_id
      join report_correction_cases c on c.id=rt.correction_case_id where rt.task_id=$1 for update of t`,
    [input.task_id,input.point_code??null,input.component??null])).rows[0];
  if(!row) return null;
  await assertWarehouseAccess(db,actor,row.warehouse_id);
  guard(actor.kind==="staff" && actor.roles.includes("inspector") && actor.id===row.assignee_id &&
    row.authorized_by!==actor.id && row.state==="IN_PROGRESS" && !row.paused_at && row.active,
    "FORBIDDEN","Only the assigned inspector may upload new evidence for this reinspection.",403);
  guard(row.matches && input.kind==="shot" && !input.result_id && !input.package_id && !input.shot_code &&
    (!input.item_id || row.item_id===input.item_id) && (!input.order_id || row.order_id===input.order_id),
    "EVIDENCE_MISMATCH","Select an authorized point on this item.",422);
  guard(!(await db.query(`select 1 from media_assets m where m.status='ready' and m.sha256=$2
    and (m.task_id=$1 or m.task_id=$3 or m.item_id=$4) limit 1`,[input.task_id,input.sha256,row.source_task_id,row.item_id])).rowCount,
    "EVIDENCE_MISMATCH","Upload a new original for this reinspection.",422);
  return row;
}

// A replacement draft must not shed the same case’s pending QA work.
// Historical cases, other scopes and independently verified items do not
// become blockers. Non-reinspection variants retain the existing contract.
export function pendingQaReturnSql(target:"$1" | "$2" | "fv.id") {
  return `((ri.fact_version_id=${target} and ri.status='open') or
    (ri.status in ('open','resolved') and exists (
      select 1 from report_fact_versions active
      join report_fact_versions issued on issued.id=ri.fact_version_id
        and issued.business_report_id=active.business_report_id and issued.org_id=active.org_id
        and issued.fact_version<=active.fact_version
        and issued.facts#>>'{reinspection,case_id}'=active.facts#>>'{reinspection,case_id}'
        and issued.facts#>>'{reinspection,source_release_id}'=active.facts#>>'{reinspection,source_release_id}'
        and issued.facts#>>'{reinspection,source_fact_id}'=active.facts#>>'{reinspection,source_fact_id}'
      where active.id=${target} and active.business_report_id=ri.business_report_id and active.org_id=ri.org_id
    )))`;
}
