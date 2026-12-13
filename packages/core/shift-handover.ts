import { qaReturnHold } from "./qa-return-status";
import { z } from "zod";
import type { DB } from "../db";
import { guard, one, role, type Actor } from "./common";
import { handoverPreflight, requireHandoverScope } from "./handover-preflight";
import { inspectionDeadlineSql, inspectionWarehouseAllowed, inspectionWarehouseJoin } from "./inspection-queue";
import { resolveScopedWarehouses } from "./label-templates";
import { ALLOWED_STATION_TYPES_BY_DOMAIN, TASK_DOMAINS } from "./scheduling-dispatch";
import { isSupervisor } from "./wireless-capture";
import { dispatchNoteSql, originalMediaIntactSql } from "./quarantine-binding";

const page=z.coerce.number().int().min(1).max(1000000).default(1);
const filters=z.object({
  warehouse_id:z.uuid().optional(), work_item_id:z.uuid().optional(),
  work_page:page, uploads_page:page, commands_page:page, recovery_page:page,
});
const size=24;
const slice=<T>(rows:T[],at:number)=>({rows:rows.slice(0,size),more:rows.length>size,page:at});

type Item={
  id:string;warehouse_id:string;inspection_task_id:string|null;current_assignee_id:string|null;
  required_role:string;required_skill_code:string|null;task_domain:(typeof TASK_DOMAINS)[number];
  dispatch_status:string;pause_reason:string|null;handover_id:string|null;can_accept:boolean;can_cancel:boolean;
};

async function handoverChoices(db:DB,wi:Item) {
  const stations=(await db.query(
    `select id,station_code,name_zh,name_en from workstations where warehouse_id=$1 and status='active'
      and ($2::text[] is null or station_type=any($2::text[])) order by station_code`,
    [wi.warehouse_id,ALLOWED_STATION_TYPES_BY_DOMAIN[wi.task_domain]])).rows;
  // These are suggestions only. W12 checks eligibility again when both parties act.
  const staff=(await db.query(
    `with shifts as (
       select s.* from staff_work_shifts s join warehouses w on w.id=s.warehouse_id
       where w.id=$1 and s.shift_date=(now() at time zone coalesce(w.timezone,'Asia/Shanghai'))::date
     )
     select u.id,u.display_name,p.employee_no,
       (select sum(s.available_minutes)::int from shifts s where s.user_id=u.id and s.status='scheduled') minutes
     from users u join staff_roles r on r.user_id=u.id and r.role=$2
     left join staff_profiles p on p.user_id=u.id
     where u.status='active' and u.id is distinct from $3::uuid
       and (p.user_id is null or (p.employment_status='active' and p.account_security_status='active'))
       and (coalesce(cardinality(p.allowed_warehouse_ids),0)=0 or $1::uuid::text=any(p.allowed_warehouse_ids))
       and not exists(select 1 from staff_custom_role_assignments a join rbac_roles cr on cr.id=a.role_id and cr.status='active'
         where a.user_id=u.id and cardinality(a.warehouse_scope)>0 and not ($1::uuid::text=any(a.warehouse_scope)))
       and ($4::text is null or exists(select 1 from inspector_skill_grants g where g.user_id=u.id and g.status='active'
         and g.skill_code=$4 and (g.valid_until is null or g.valid_until>now())))
       and not exists(select 1 from shifts s where s.user_id=u.id and s.status='on_leave')
       and (not exists(select 1 from shifts s where s.user_id=u.id) or exists(select 1 from shifts s
         where s.user_id=u.id and s.status='scheduled' and (cardinality(s.role_scope)=0 or $2=any(s.role_scope))))
     order by u.display_name,p.employee_no,u.id`,
    [wi.warehouse_id,wi.required_role,wi.current_assignee_id,wi.required_skill_code])).rows;
  return {stations,staff};
}

export async function shiftHandover(db:DB,actor:Actor,query:URLSearchParams) {
  role(actor,"receiver","inspector","reviewer","warehouse_admin","super_admin");
  const f=filters.parse(Object.fromEntries(query));
  const supervisor=isSupervisor(actor);
  const scope=await resolveScopedWarehouses(db,actor);
  const warehouses=(await db.query<{id:string;warehouse_code:string;name_zh:string;name_en:string}>(
    `select w.id,w.warehouse_code,w.name_zh,w.name_en,w.status,
       (now() at time zone coalesce(w.timezone,'Asia/Shanghai'))::date::text shift_date
     from warehouses w where ($1::text[] is null or w.id::text=any($1::text[]))
       and (w.status<>'archived' or exists(select 1 from dispatch_work_items d where d.warehouse_id=w.id
         and d.dispatch_status not in ('completed','cancelled')) or exists(select 1 from capture_local_upload_queue_items q
           where q.warehouse_id=w.id and q.queue_state not in ('ready_verified','cleanup_eligible','cleaned_on_device')))
     order by exists(select 1 from dispatch_work_items d
       left join task_handovers h on h.work_item_id=d.id and h.status='pending_acceptance'
       where d.warehouse_id=w.id and (d.current_assignee_id=$2 or h.to_user_id=$2)
         and d.dispatch_status not in ('completed','cancelled')) desc,
       (w.status='active') desc,w.warehouse_code`,[scope,actor.id])).rows;
  const warehouse=f.warehouse_id?warehouses.find(w=>w.id===f.warehouse_id):warehouses[0];
  if(!warehouse) {
    guard(!f.warehouse_id&&!f.work_item_id,"NOT_FOUND","未找到此权限范围内的仓库。",404);
    return {warehouses,warehouse:null};
  }
  const wh=warehouse.id;
  const args=[wh,actor.id,supervisor];
  const shifts=(await db.query(
    `select s.id,s.shift_code,u.display_name,s.start_time::text,s.end_time::text,s.available_minutes,
       s.status,ws.station_code from staff_work_shifts s join users u on u.id=s.user_id
       join warehouses w on w.id=s.warehouse_id left join workstations ws on ws.id=s.workstation_id
       where s.warehouse_id=$1 and ($3 or s.user_id=$2)
         and s.shift_date=(now() at time zone coalesce(w.timezone,'Asia/Shanghai'))::date
       order by start_time,u.display_name,s.id`,args)).rows;
  const devices=(await db.query(
    `select d.device_code,d.device_role,d.approval_status,d.online_status,ws.station_code,
       d.calibration_due_at,d.calibration_due_at<now() calibration_due,s.session_status,
       s.control_channel_state,s.upload_channel_state,s.last_control_ack_at,s.battery_pct
     from warehouse_devices d left join workstations ws on ws.id=d.workstation_id
     left join lateral(select cs.* from capture_control_sessions cs where cs.device_id=d.id
       and cs.warehouse_id=d.warehouse_id and cs.session_status in ('active','reconnecting')
       order by cs.updated_at desc limit 1) s on true
     where d.warehouse_id=$1 and (d.approval_status='approved' or s.id is not null
       or exists(select 1 from capture_local_upload_queue_items q where q.device_id=d.id
         and q.queue_state not in ('cleaned_on_device','ready_verified','cleanup_eligible')))
     order by (d.online_status='online') asc,d.device_code`,[wh])).rows;
  const deadline=inspectionDeadlineSql("coalesce(t.batch_sla_due_at,ctb.batch_sla_due_at,d.sla_due_at,o.sla_due_at)");
  const workSql=`from dispatch_work_items d
    left join inspection_tasks t on t.id=d.inspection_task_id
    ${inspectionWarehouseJoin()}
    left join order_lines l on l.id=t.order_line_id left join orders o on o.id=l.order_id
    left join compiled_task_batches ctb on ctb.id=t.compiled_batch_id and ctb.org_id=o.org_id
    left join users u on u.id=d.current_assignee_id left join workstations ws on ws.id=d.workstation_id
    left join task_handovers h on h.work_item_id=d.id and h.status='pending_acceptance'
    left join users target on target.id=h.to_user_id left join workstations dest on dest.id=h.to_workstation_id
    where d.warehouse_id=$1 and (t.id is null or ${inspectionWarehouseAllowed("$4")})
      and d.dispatch_status not in ('completed','cancelled')
      and ($3 or d.current_assignee_id=$2 or h.to_user_id=$2 or h.initiated_by=$2)`;
  const workColumns=`select d.id,d.warehouse_id,d.inspection_task_id,d.task_domain,d.dispatch_status,
      d.required_role,d.required_skill_code,d.current_assignee_id,d.execution_generation,d.priority,
      ${deadline} deadline, ${deadline}<now() overdue,
      o.public_no,case when d.source_entity_id !~* '^[0-9a-f-]{36}$' then d.source_entity_id end business_code,
      u.display_name owner,ws.station_code,d.pause_reason,h.id handover_id,h.reason,h.created_at requested_at,
      h.preflight_snapshot->'objects' frozen_objects,h.preflight_snapshot->'saved_inspection_results_count' saved_count,
      target.display_name target,dest.station_code target_station,
      h.to_user_id=$2 or (h.handover_type='emergency_takeover' and $3) can_accept,
      h.id is not null and ($3 or $2 in (h.from_user_id,h.to_user_id,h.initiated_by)) can_cancel`;
  const params=[...args,scope];
  const tasks=(await db.query<Item>(`${workColumns} ${workSql}
    order by (h.to_user_id=$2) desc nulls last,(h.id is not null) desc,deadline asc nulls last,d.priority,d.created_at,d.id
    limit ${size+1} offset $5`,[...params,(f.work_page-1)*size])).rows;
  const summary=await one(db,`select count(*)::int work,
      count(*) filter(where ${deadline}<now())::int overdue,
      count(*) filter(where h.id is not null)::int handovers,count(*) filter(where d.current_assignee_id is null)::int unassigned
      ${workSql}`,params);
  const selected=f.work_item_id?(await db.query<Item>(`${workColumns} ${workSql} and d.id=$5`,[...params,f.work_item_id])).rows[0]:tasks[0];
  guard(!f.work_item_id||selected,"NOT_FOUND","该任务已移交、已结束或不在当前范围内，请重读当班队列。",404);
  let detail=null;
  if(selected) {
    await requireHandoverScope(db,actor,selected);
    const choices=selected.handover_id?{stations:[],staff:[]}:await handoverChoices(db,selected);
    const preflight=await handoverPreflight(db,selected);
    detail={...selected,...choices,preflight,...(selected.pause_reason===qaReturnHold ? {qa_return_handover_required:true} : {})};
  }
  const history=(await db.query(
    `select h.status,h.accepted_at,h.reason,h.handover_type,h.to_generation,
       prev.display_name previous,target.display_name target,by_user.display_name completed_by,
       ws.station_code,d.task_domain,o.public_no
     from task_handovers h join dispatch_work_items d on d.id=h.work_item_id
     left join inspection_tasks t on t.id=d.inspection_task_id ${inspectionWarehouseJoin()}
     left join order_lines l on l.id=t.order_line_id left join orders o on o.id=l.order_id
     left join users prev on prev.id=h.from_user_id left join users target on target.id=h.to_user_id
     left join users by_user on by_user.id=h.accepted_by left join workstations ws on ws.id=h.to_workstation_id
     where d.warehouse_id=$1 and (t.id is null or ${inspectionWarehouseAllowed("$4")}) and h.accepted_at is not null
       and ($3 or $2 in(h.from_user_id,h.to_user_id,h.initiated_by,h.accepted_by))
     order by h.accepted_at desc,h.id limit 12`,params)).rows;
  const commands=(await db.query(
    `select c.command_key,c.evidence_purpose,c.capture_mode,c.command_status,c.expires_at,
       d.device_code,w.station_code,u.display_name,evt.event_type,evt.server_recorded_at,
       coalesce(rec.event_type='recording_started',false) recording,count(*) over()::int total
     from capture_commands c left join warehouse_devices d on d.id=c.device_id
     left join workstations w on w.id=c.workstation_id left join users u on u.id=c.capture_responsible_user_id
     left join lateral(select e.event_type,e.server_recorded_at from capture_command_events e where e.command_id=c.id order by seq desc limit 1) evt on true
     left join lateral(select e.event_type from capture_command_events e where e.command_id=c.id
       and e.event_type in ('recording_started','recording_stopped','file_generated','cancelled','failed','ready')
       order by seq desc limit 1) rec on true
     where c.warehouse_id=$1 and ($3 or $2 in (c.command_issuer_user_id,c.capture_responsible_user_id))
       and (c.command_status in ('issued','acknowledged') or rec.event_type='recording_started')
     order by recording desc,c.server_issued_at,c.id limit ${size+1} offset $4`,[...args,(f.commands_page-1)*size])).rows;
  const uploads=(await db.query(
    `select q.id,q.capture_key,q.file_kind,q.mime_type,q.queue_state,q.file_size_bytes,q.bytes_uploaded,
       q.local_storage_backend,q.updated_at,q.last_error_code,q.expected_sha256,c.command_key,
       d.device_code,d.approval_status,d.auth_generation<>q.device_auth_generation generation_changed,
       u.display_name author,e.processing_state,e.id evidence_id,q.evidence_id linked_evidence_id,
       (c.frozen_business_snapshot ? 'commercial_video' or c.capture_params->>'browser_video'='true') restricted_video,
       (c.command_status in ('cancelled','expired','failed') or c.expires_at<=now()
         or wi.execution_generation<>c.execution_generation or dl.status='revoked'
         or not exists(select 1 from staff_roles sr where sr.user_id=q.created_by
             and sr.role in ('receiver','inspector','warehouse_admin','super_admin'))) inactive_source,
       q.command_id is not null and c.device_id=q.device_id and c.warehouse_id=q.warehouse_id and
         cs.operator_user_id=q.created_by and cs.device_id=q.device_id and cs.control_lease_id=c.control_lease_id and
         cs.warehouse_id=q.warehouse_id and cs.device_auth_generation=q.device_auth_generation and
         c.capture_responsible_user_id=q.created_by and c.device_auth_generation=q.device_auth_generation matched_command,
       (u.status<>'active' or coalesce(p.employment_status<>'active' or p.account_security_status<>'active',false)) staff_unavailable,
       count(*) over()::int total
     from capture_local_upload_queue_items q left join warehouse_devices d on d.id=q.device_id
     left join users u on u.id=q.created_by left join staff_profiles p on p.user_id=q.created_by
     left join capture_commands c on c.id=q.command_id and c.warehouse_id=q.warehouse_id
     left join dispatch_work_items wi on wi.id=c.work_item_id
     left join capture_control_sessions cs on cs.id=q.session_id
     left join device_control_leases dl on dl.id=c.control_lease_id
     left join media_evidence_records e on e.capture_key=q.capture_key and e.device_id=q.device_id and e.warehouse_id=q.warehouse_id
     where q.warehouse_id=$1 and ($3 or q.created_by=$2)
       and q.queue_state not in ('ready_verified','cleanup_eligible','cleaned_on_device')
       and e.processing_state is distinct from 'cancelled'
     order by (d.approval_status<>'approved' or u.status<>'active') desc,q.created_at,q.id
     limit ${size+1} offset $4`,[...args,(f.uploads_page-1)*size])).rows;
  // Keep unresolved records in the review queue. Resolve links only for this page,
  // from the original command/dispatch and current, non-conflicting inspection scope.
  const recovery=supervisor?(await db.query(
    `select r.kind,r.id,r.capture_key,r.digest,r.quarantine_reason,r.created_at,r.author,
       r.device_code,r.command_key,r.generation,coalesce(r.item_code,link.assigned_code) item_code,
       r.checkpoint_code,r.evidence_purpose,r.status,
       (r.can_accept and (not r.has_task or link.scope_verified is true)) can_accept,r.total,
       link.inspection_task_id,link.public_no
     from (select *,count(*) over()::int total from (
       select 'media' kind,e.id,e.capture_key,e.original_sha256 digest,e.quarantine_reason,
         e.created_at,u.display_name author,d.device_code,c.command_key,c.execution_generation generation,
         case when c.inspection_task_id is null and source.inspection_task_id is null
           and loc.warehouse_id=e.warehouse_id and (pkg.warehouse_id is null or pkg.warehouse_id=e.warehouse_id)
           then i.code end item_code,c.checkpoint_code,e.evidence_purpose,e.processing_state status,
         (c.inspection_task_id is not null or source.inspection_task_id is not null) has_task,
         case when c.capture_responsible_user_id=e.capture_responsible_user_id
           and (c.work_item_id is null or (source.warehouse_id=e.warehouse_id
             and source.inspection_task_id=c.inspection_task_id))
           then c.inspection_task_id end source_task,
         c.order_id source_order,c.org_id source_org,c.warehouse_item_id source_item,
         (${originalMediaIntactSql} and (c.work_item_id is null or source.warehouse_id=e.warehouse_id)) can_accept
       from media_evidence_records e left join users u on u.id=e.capture_responsible_user_id
       left join capture_commands c on c.id=e.command_id and c.warehouse_id=e.warehouse_id
       left join dispatch_work_items source on source.id=c.work_item_id
       left join warehouse_items i on i.id=c.warehouse_item_id and i.org_id=c.org_id
       left join storage_locations loc on loc.id=i.location_id left join packages pkg on pkg.id=i.package_id
       left join warehouse_devices d on d.id=e.device_id left join storage_objects s on s.id=e.original_object_id
       where e.warehouse_id=$1 and e.processing_state='quarantined'
       union all
       select 'late' kind,q.id,null,q.evidence_sha256,q.quarantine_reason,q.created_at,u.display_name,
         d.device_code,null,q.submitted_generation,null,q.item_key,q.component,q.resolution_status,
         (q.inspection_task_id is not null or w.inspection_task_id is not null),
         case when w.inspection_task_id=q.inspection_task_id then w.inspection_task_id end,null,null,null,true
       from late_evidence_quarantine q join dispatch_work_items w on w.id=q.work_item_id
       left join warehouse_devices d on d.id=q.device_id left join users u on u.id=q.captured_by
       where w.warehouse_id=$1 and q.resolution_status='quarantined' and ${dispatchNoteSql}
     ) pending order by created_at,id limit ${size+1} offset $2) r
     left join lateral (
       select true scope_verified,
         case when r.source_item is null or i.id=r.source_item then t.id end inspection_task_id,
         case when r.source_item is null or i.id=r.source_item then o.public_no end public_no,
         case when r.source_item is null or i.id=r.source_item then i.code end assigned_code
       from inspection_tasks t ${inspectionWarehouseJoin()}
       join order_lines l on l.id=t.order_line_id
       join orders o on o.id=l.order_id and o.org_id=l.org_id
       left join order_line_item_links a on a.id=t.assignment_id and a.order_line_id=l.id and a.unlinked_at is null
       left join warehouse_items i on i.id=a.item_id and i.org_id=o.org_id
       where t.id=r.source_task and task_scope.warehouse_id=$1 and not task_scope.conflicting
         and (r.source_order is null or o.id=r.source_order)
         and (r.source_org is null or o.org_id=r.source_org)
     ) link on true order by r.created_at,r.id`,[wh,(f.recovery_page-1)*size])).rows:[];
  const offline=await one(db,`select count(*)::int pending from mobile_offline_drafts
    where warehouse_id=$1 and ($3 or user_id=$2) and status in ('conflict_needs_pc','rejected_permission')`,args);
  return {supervisor,warehouses,warehouse,shifts,devices,summary,history,offline,
    tasks:slice(tasks,f.work_page),detail,commands:slice(commands,f.commands_page),
    uploads:slice(uploads,f.uploads_page),recovery:slice(recovery,f.recovery_page)};
}
