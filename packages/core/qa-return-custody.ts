import type { DB } from "../db";
import { audit, guard, Problem, type Actor } from "./common";
import { inspectionWarehouseJoin } from "./inspection-queue";
import { resolveScopedWarehouses } from "./label-templates";
import { pauseOpenTaskOrWorkItemLaborEvents } from "./labor-cost-engine";

// Persisted on the inspection, and on its dispatch if registered. A QA
// reviewer may request a correction, never appoint an operator or a warehouse.
import { qaReturnHold } from "./qa-return-status";
export { qaReturnHold } from "./qa-return-status";
const retry = "Custody changed during QA review. Refresh the task before returning it.";
type Target = { orderId: string; ids: string[]; lineId?: string; batchId?: string | null };
type Source = { id: string; assignee_id: string | null; work_id: string | null; revision: number };

async function lockSources(db: DB, target: Target) {
  const sources = (await db.query<Source>(
    `select t.id,t.assignee_id,d.id work_id,t.revision
       from inspection_tasks t join order_lines l on l.id=t.order_line_id
       left join dispatch_work_items d on d.inspection_task_id=t.id
      where t.id=any($1::uuid[]) and t.state='SUBMITTED' and l.order_id=$2
        and ($3::uuid is null or l.id=$3) and ($4::uuid is null or t.compiled_batch_id=$4)
      order by t.id`, [target.ids, target.orderId, target.lineId ?? null, target.batchId ?? null])).rows;
  if (!sources.length) return sources;
  // Start/disable/exit take staff and work locks before the task/org. QA
  // already holds an org or variant lock. Never wait on the inverse order.
  const people = [...new Set(sources.flatMap(s => s.assignee_id ? [s.assignee_id] : []))].sort();
  const work = sources.flatMap(s => s.work_id ? [s.work_id] : []).sort();
  const keys = [...people.map(id => "staff-execution:" + id), ...work.map(id => "work-item:" + id)];
  const acquired = await db.query(
    `select 1 from unnest($1::text[]) as keys(k) where not pg_try_advisory_xact_lock(hashtextextended(k,0)) limit 1`, [keys]);
  guard(!acquired.rowCount, "HANDOVER_CHANGED", retry, 409);
  try {
    // Role changes also lock users directly. Re-read roles after this statement.
    await db.query("select id from users where id=any($1::uuid[]) order by id for share nowait", [people]);
    if (work.length) await db.query("select id from dispatch_work_items where id=any($1::uuid[]) order by id for update nowait", [work]);
    await db.query("select id from inspection_tasks where id=any($1::uuid[]) order by id for update nowait", [sources.map(s => s.id)]);
  } catch (error) {
    if ((error as {code?: string}).code === "55P03") throw new Problem("HANDOVER_CHANGED", retry, 409);
    throw error;
  }
  return sources;
}

export async function reopenQaInspections(db: DB, actor: Actor, target: Target) {
  const sources = await lockSources(db, target);
  if (!sources.length) return [];
  const current = (await db.query<Source & {
    warehouse_id: string | null; conflicting: boolean; roles: string[]; active: boolean; canonical: boolean;
  }>(
    `select t.id,t.assignee_id,t.revision,d.id work_id,task_scope.warehouse_id,task_scope.conflicting,
            array(select role from staff_roles where user_id=t.assignee_id) roles,
            u.status='active' and (p.user_id is null or (p.employment_status='active' and p.account_security_status='active'))
              and (t.required_skill_code is null or exists (select 1 from inspector_skill_grants g
                   where g.user_id=t.assignee_id and g.skill_code=t.required_skill_code and g.status='active'
                     and (g.valid_until is null or g.valid_until>now()))) active,
            d.task_domain='inspection' and lower(d.source_entity_id)=t.id::text and d.required_role='inspector'
              and d.required_skill_code is not distinct from t.required_skill_code
              and d.current_assignee_id=t.assignee_id and d.execution_generation=t.execution_generation
              and d.dispatch_status in ('queued','assigned','in_progress','paused') canonical
       from inspection_tasks t join order_lines l on l.id=t.order_line_id
       left join dispatch_work_items d on d.inspection_task_id=t.id
       left join users u on u.id=t.assignee_id left join staff_profiles p on p.user_id=u.id
       ${inspectionWarehouseJoin()}
      where t.id=any($1::uuid[]) and t.state='SUBMITTED' and l.order_id=$2
        and ($3::uuid is null or l.id=$3) and ($4::uuid is null or t.compiled_batch_id=$4)
      order by t.id`, [sources.map(s => s.id), target.orderId, target.lineId ?? null, target.batchId ?? null])).rows;
  guard(current.length === sources.length, "HANDOVER_CHANGED", retry, 409);
  const scopes = new Map<string, string[] | null>();
  const held: string[] = [];
  for (const [index, task] of current.entries()) {
    const before = sources[index];
    guard(task.id===before.id && task.assignee_id===before.assignee_id && task.revision===before.revision &&
      task.work_id===before.work_id, "HANDOVER_CHANGED", retry, 409);
    guard(task.assignee_id && !task.conflicting && (!task.work_id || task.canonical),
      "INSPECTION_CUSTODY_REVIEW_REQUIRED", "核对原质检员、仓库和派工状态后再退回。Verify original custody and dispatch before QA return.", 409);
    if (task.active && task.roles.includes("inspector")) {
      if (!scopes.has(task.assignee_id)) scopes.set(task.assignee_id, await resolveScopedWarehouses(db, {
        kind: "staff", id: task.assignee_id, roles: task.roles, org: null,
      }));
      const scope = scopes.get(task.assignee_id);
      if (scope === null || (task.warehouse_id && scope?.includes(task.warehouse_id))) continue;
    }
    held.push(task.id);
    if (task.work_id) {
      await db.query(`update task_execution_leases set status='paused',ended_at=now(),end_reason=$2
                       where work_item_id=$1 and status='active'`, [task.work_id, qaReturnHold]);
      await db.query(`update dispatch_work_items set dispatch_status='paused',paused_at=now(),pause_reason=$2,
                        execution_generation=execution_generation+1,updated_at=now() where id=$1`, [task.work_id, qaReturnHold]);
    }
    await pauseOpenTaskOrWorkItemLaborEvents(db, {
      inspectionTaskId: task.id, dispatchWorkItemId: task.work_id, waitReason: qaReturnHold,
    });
    await audit(db, actor, "qa_return_custody_held", "inspection_tasks", task.id, {
      original_inspector_id: task.assignee_id, work_item_id: task.work_id, revision: task.revision + 1,
    });
  }
  const ids = current.map(t => t.id);
  await db.query(
    `update inspection_tasks set state='IN_PROGRESS',revision=revision+1,
       paused_at=case when id=any($2::uuid[]) then now() else paused_at end,
       pause_reason=case when id=any($2::uuid[]) then $3 else pause_reason end,
       execution_generation=execution_generation+case when id=any($2::uuid[]) then 1 else 0 end
     where id=any($1::uuid[])`, [ids, held, qaReturnHold]);
  return ids;
}
