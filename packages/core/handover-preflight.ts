import type { DB } from "../db";
import { guard, type Actor } from "./common";
import { inspectionTaskWarehouse } from "./inspection-queue";
import { assertWarehouseAccess } from "./label-templates";

export type ShiftWork = { id:string; warehouse_id:string; inspection_task_id:string|null };

export async function requireHandoverScope(db:DB,actor:Actor,wi:ShiftWork) {
  await assertWarehouseAccess(db,actor,wi.warehouse_id);
  if(wi.inspection_task_id) {
    const actual=await inspectionTaskWarehouse(db,wi.inspection_task_id,actor);
    guard(!actual||actual===wi.warehouse_id,"WAREHOUSE_SCOPE_DENIED","交接任务与实物所在仓不一致。",403);
  }
}

// Only authoritative links, not client-supplied codes or the operator's last scanned item.
export async function handoverPreflight(db:DB,wi:ShiftWork) {
  const args=[wi.id,wi.inspection_task_id,wi.warehouse_id];
  const objects=(await db.query<{code:string;kind:string;location:string|null;label_pending:boolean}>(
    `with match as (
       select i.code,'item' kind,l.code as location,(i.label_readback_required and i.label_readback_verified_at is null) label_pending
       from inspection_tasks t join order_line_item_links x on x.order_line_id=t.order_line_id and x.unlinked_at is null
         and (x.id=t.assignment_id or x.id in (select assignment_id from group_members where group_id=t.group_id))
       join warehouse_items i on i.id=x.item_id left join storage_locations l on l.id=i.location_id where t.id=$2
       union select p.code,'package',l.code,false from packages p left join storage_locations l on l.id=p.location_id
       where exists (select 1 from inspection_tasks t where t.id=$2 and t.carton_package_id=p.id)
         or (coalesce(p.warehouse_id,l.warehouse_id)=$3 and exists (select 1 from dispatch_work_items w
           where w.id=$1 and w.task_domain='receiving' and w.source_entity_id in (p.id::text,p.code)))
       union select g.benchmark_code,'golden',l.code,false from golden_sample_benchmarks g
         left join storage_locations l on l.id=g.vault_location_id where g.warehouse_id=$3 and g.active_callout_task_id=$2
     ) select * from match order by kind,code`, args)).rows;
  const attempts=(await db.query(
    `select r.item_key,r.component,r.attempt,r.status,r.is_final,r.recorded_at,u.display_name author
     from inspection_results r left join users u on u.id=r.recorded_by where task_id=$1 order by recorded_at desc,r.id desc limit 12`,
    [wi.inspection_task_id])).rows;
  const {rows:[counts]}=await db.query(
    `select
       (select count(*)::int from inspection_results where task_id=$2) result_count,
       (select max(recorded_at) from inspection_results where task_id=$2) latest_result,
       (select count(*)::int from capture_commands c where c.warehouse_id=$3 and
          (c.work_item_id=$1 or c.inspection_task_id=$2) and c.command_status in ('issued','acknowledged')) open_commands,
       (select count(*)::int from capture_local_upload_queue_items q join capture_commands c on c.id=q.command_id
         where q.warehouse_id=$3 and (c.work_item_id=$1 or c.inspection_task_id=$2)
         and q.queue_state not in ('cleaned_on_device','cleanup_eligible','ready_verified')) pending_uploads,
       (select count(*)::int from late_evidence_quarantine where work_item_id=$1 and resolution_status='quarantined') quarantined,
       (select count(*)::int from task_execution_leases where work_item_id=$1 and status='active') active_leases,
       (select workbench_autosave_at from inspection_tasks where id=$2) last_autosave,
       (select last_sync_client_seq from inspection_tasks where id=$2) last_sync_seq`,args);
  return {objects,attempts,...counts};
}

export function verifyHandoverObjects(snapshot:{objects?:{code:string;kind:string}[]},now:{objects:{code:string;kind:string}[]},scans:string[]) {
  // In-flight pre-H24 handovers have no frozen object set. Retain their previous acceptance contract.
  if(!Array.isArray(snapshot.objects)) return;
  const fingerprint=(objects:{kind:string;code:string}[])=>JSON.stringify(objects.map(o=>[o.kind,o.code]).sort());
  guard(fingerprint(snapshot.objects)===fingerprint(now.objects),"HANDOVER_OBJECTS_CHANGED","交接实物已变化，请撤销交接并重新核对。",409);
  const expected=new Set(now.objects.map(o=>o.code.toUpperCase()));
  const received=new Set(scans.map(c=>c.trim().toUpperCase()));
  guard(expected.size===received.size&&received.size===scans.length&&[...expected].every(code=>received.has(code)),
    "HANDOVER_SCAN_MISMATCH","实物扫码与交接清单不一致，请逐件重新核对。",409);
}
