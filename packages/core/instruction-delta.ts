import { z } from "zod";
import type { DB } from "../db";
import { guard, hash, Problem } from "./common";
import { instructionChargeJoins, instructionPaymentSql } from "./customer-order-actions";
import { verifySemanticFactIntegrity } from "./ai-semantic-guard";
import { businessDeadline } from "./orders";
import { resolveCalendarParams } from "./sampling-compiler";
import { specialInspectionCheckSchema, specialInspectionChecks } from "./special-inspection";
import { loadScopedOrderTasks, taskMatchesInstructionScope, type InstructionScope, type ScopedTaskCandidate } from "./instruction-scope";

// Additional custom procedures must have an executable definition. A code by
// itself cannot buy a standard catalog module or create a warehouse obligation.
const customCode = z.string().trim().regex(/^[a-z][a-z0-9_]{1,30}$/);
export const instructionDeltaSchema = z.object({
  add_modules: z.array(customCode).min(1).max(20).optional(),
  fulfillment_checks: z.array(z.object({
    module_code: customCode,
    check: specialInspectionCheckSchema,
  }).strict()).min(1).max(20).optional(),
}).strict().refine(delta => {
  const codes=delta.add_modules??[];
  const checks=delta.fulfillment_checks??[];
  return codes.length===checks.length && new Set(codes).size===codes.length &&
    codes.every((code,index)=>code===checks[index].module_code && !/^m\d+$/.test(code));
}, "Each added procedure needs one matching bilingual inspection check, in order.");

type Delta=z.infer<typeof instructionDeltaSchema>;
type Order={id:string; sla_due_at:Date|string|null};
type Calendar=Awaited<ReturnType<typeof resolveCalendarParams>>;
type Schedule={
  current_due_at:string|null;
  proposed_due_at:string|null;
  business_days:number;
  target_count:number;
  target_digest:string|null;
};
export type AssessedDelta=Delta & {schedule?:Schedule};

// Retests and published revisions have their own immutable work and schedule.
// A pre-inspection change must not collect money for an unbindable procedure.
export function requirePreInspectionDelta(delta: Delta, days: number, retest: boolean, published: boolean) {
  if (!delta.add_modules && !days) return;
  guard(!retest && !published, "INSTRUCTION_NOT_APPLICABLE",
    "Use the controlled retest or report revision workflow for this change.", 409);
}

export function validateProcedureTerms(delta:Delta, category:string, fee:number, platform:boolean) {
  if(!delta.add_modules) return;
  guard(category==="paid_scope_change" || (platform && category==="platform_correction"),
    "INSTRUCTION_REQUIRES_STRUCTURED_ASSESSMENT","Additional checks require a scope-change assessment.",409);
  guard(fee>=0,"VALIDATION_FAILED","An added check cannot be presented as a scope reduction.",422);
  for(const {check} of delta.fulfillment_checks!) {
    for(const [sourceText,candidateText] of [[check.label_en,check.label_zh],[check.method_en,check.method_zh]]) {
      guard(verifySemanticFactIntegrity({sourceText,candidateText}).ok,"TRANSLATION_FACT_INTEGRITY_FAILED",
        "Review the numbers, units and meaning in both versions of the additional check.",422);
    }
  }
}

function dateIso(value:Date|string|null) {
  return value ? new Date(value).toISOString() : null;
}

// The same China workday calendar is used for both extensions and reductions.
function shiftDeadline(value:string,days:number,calendar:Calendar) {
  const {holidays,extraWorkdays}=calendar;
  const date=new Date(value);
  if(days>=0) return businessDeadline(date,days,holidays,extraWorkdays).toISOString();
  let remaining=-days;
  while(remaining>0) {
    date.setUTCDate(date.getUTCDate()-1);
    const prior=new Date(date.valueOf()-86400000);
    if(businessDeadline(prior,1,holidays,extraWorkdays).valueOf()===date.valueOf()) remaining--;
  }
  guard(date.valueOf()>Date.now(),"VALIDATION_FAILED","The proposed deadline must be in the future.",422);
  return date.toISOString();
}

export async function planInstructionDelta(db:DB,order:Order,scope:InstructionScope,delta:Delta,days:number,
  allTasks?:ScopedTaskCandidate[],businessCalendar?:Calendar) {
  const taskDeadlines=new Map<string,string>();
  const {add_modules,fulfillment_checks}=instructionDeltaSchema.parse({
    add_modules:delta.add_modules,fulfillment_checks:delta.fulfillment_checks,
  });
  const proposed:AssessedDelta=add_modules?{add_modules,fulfillment_checks}:{};
  if(!add_modules&&!days) return {proposed,taskDeadlines};
  const tasks=allTasks??await loadScopedOrderTasks(db,order.id,true);
  if (scope.target_scope_type==="order" && !scope.target_sku_ref && tasks.length) {
    const {rows:[live]}=await db.query<{partial:boolean}>(`
      SELECT EXISTS (SELECT 1 FROM compiled_task_batches b
        WHERE b.order_id=o.id AND b.org_id=o.org_id AND b.status<>'cancelled' AND b.batch_sla_started_at IS NOT NULL)
        AND EXISTS (SELECT 1 FROM order_lines l JOIN expected_items e ON e.order_line_id=l.id AND e.in_scope
          WHERE l.order_id=o.id AND l.org_id=o.org_id AND NOT EXISTS (
            SELECT 1 FROM order_line_item_links a JOIN inspection_tasks t ON t.order_line_id=l.id AND t.state<>'VOID'
            WHERE a.expected_item_id=e.id AND a.org_id=l.org_id AND a.order_line_id=l.id
              AND a.unlinked_at IS NULL AND (t.assignment_id=a.id OR EXISTS (
                SELECT 1 FROM group_members gm WHERE gm.group_id=t.group_id
                  AND gm.order_line_id=l.id AND gm.assignment_id=a.id))
          )
        ) AS partial
      FROM orders o WHERE o.id=$1`,[order.id]);
    guard(!live?.partial,"INSTRUCTION_NOT_APPLICABLE",
      "Wait for the full order to be scheduled, or select a specific item or batch.",409);
  }
  const selected=tasks.filter(task=>taskMatchesInstructionScope(task,scope));
  if (days && tasks.length) {
    guard(selected.length > 0 && selected.every(task => task.state === "READY"),
      "INSTRUCTION_NOT_APPLICABLE", "Wait for the selected pre-inspection tasks to be scheduled.", 409);
  }
  if(add_modules) {
    guard(selected.length>0,"NO_TARGET_TASKS_COMPILED","Compile the affected items before quoting additional procedures.",409);
    guard(selected.every(t=>t.can_add_checks&&t.item_id&&t.expected_item_id&&!t.group_id&&t.state==="READY"&&
      add_modules.every(module=>!t.compiled_modules.includes(module))),
      "INSTRUCTION_NOT_APPLICABLE","Use an unstarted, individually assigned item without a duplicate procedure.",409);
  }
  const current=dateIso(order.sla_due_at);
  const calendar=days ? businessCalendar ?? await resolveCalendarParams(db) : {holidays:new Set<string>(),extraWorkdays:new Set<string>()};
  const committed: string[]=[];
  for(const task of tasks) {
    const date=dateIso(task.batch_sla_due_at)??(task.batch_sla_unverified?null:current);
    if(!date) continue;
    if(days && selected.includes(task)) {
      const next=shiftDeadline(date,days,calendar);
      taskDeadlines.set(task.task_id,next);
      committed.push(next);
    } else committed.push(date);
  }
  if (days && selected.length) guard(taskDeadlines.size === selected.length,
    "INSTRUCTION_NOT_APPLICABLE", "Every affected task needs a scheduled deadline.", 409);
  if(days<0) guard(current&&selected.length&&taskDeadlines.size===selected.length,
    "INSTRUCTION_NOT_APPLICABLE","Wait for an actual schedule before bringing the deadline forward.",409);
  // Never advance a neighboring item's committed deadline or extend the same
  // overall deadline twice for two different items in the same batch.
  if (days > 0 && current && committed.length) committed.push(current);
  const proposedDue=!days?current:committed.length?committed.sort().at(-1)!:current?shiftDeadline(current,days,calendar):null;
  proposed.schedule={
    current_due_at:current,proposed_due_at:proposedDue,business_days:days,target_count:selected.length,
    target_digest:selected.length?hash(JSON.stringify(selected.map(t=>[
      t.task_id,t.order_line_id,t.expected_item_id,t.item_id,t.instruction_generation,
      ...(add_modules?[t.revision,t.state,t.compiled_modules]:[]),
      t.batch_sla_due_at,taskDeadlines.get(t.task_id)??null,
    ]))):null,
  };
  return {proposed,taskDeadlines};
}

export async function verifyInstructionPlan(db:DB,order:Order,instr:Record<string,any>,tasks?:ScopedTaskCandidate[],calendar?:Calendar) {
  const delta:AssessedDelta=instr.proposed_scope_delta??{};
  const days=Number(instr.sla_impact_business_days??0);
  guard(instr.executable_assessment!=="not_executable_out_of_capability",
    "INSTRUCTION_NOT_APPLICABLE","This request is outside the available capability.",409);
  const {schedule,...raw}=delta;
  const parsed=instructionDeltaSchema.safeParse(raw);
  guard(parsed.success,"INSTRUCTION_NOT_APPLICABLE","Request a new assessment with executable checks.",409);
  requirePreInspectionDelta(parsed.data, days, instr.retest_required, instr.post_publish_revision_required);
  if(parsed.data.add_modules) {
    validateProcedureTerms(parsed.data,instr.category,Number(instr.fee_delta_cents),instr.responsibility_party==="platform_error");
    guard(schedule?.target_digest,"INSTRUCTION_NOT_APPLICABLE","This scope needs a new confirmed assessment.",409);
  }
  const plan=await planInstructionDelta(db,order,instr as InstructionScope,parsed.data,days,tasks,calendar);
  guard(!days || schedule, "INSTRUCTION_NOT_APPLICABLE", "Reassess the missing deadline before authorizing.", 409);
  if(schedule?.target_digest || schedule?.current_due_at) {
    const live=plan.proposed.schedule;
    // The digest seals the exact target deadlines and approved actions. An
    // overall projection first appearing when unrelated batches become ready
    // does not change a scoped acceptance made before any overall promise.
    // No-day procedure amendments do not bargain for an overall date at all.
    const checkOverallDates=Boolean(days && (!schedule.target_digest || schedule.current_due_at!==null));
    if (days>0 && instr.authorized_at && instr.target_scope_type==="order" && !instr.target_sku_ref &&
        !schedule.target_digest && schedule.target_count===0 && schedule.current_due_at &&
        schedule.proposed_due_at && live?.target_digest &&
        live.current_due_at===schedule.current_due_at && live.business_days===schedule.business_days) {
      // Historical whole-order extensions were sometimes signed against the
      // existing fixed promise before any assignments were scheduled. Honor
      // that exact promise after evidenced whole receipt if the scoped task
      // adjustments still fit within it. Never infer new terms or readiness.
      const {rows:[receipt]}=await db.query<{received:boolean}>(`
        SELECT o.sampled_receipt_verified_at IS NOT NULL AND NOT EXISTS (
          SELECT 1 FROM order_lines l JOIN expected_items e ON e.order_line_id=l.id AND e.in_scope
          WHERE l.order_id=o.id AND l.org_id=o.org_id AND NOT EXISTS (
            SELECT 1 FROM order_line_item_links a JOIN inspection_tasks t ON t.order_line_id=l.id
              AND t.state<>'VOID' AND t.batch_sla_due_at IS NOT NULL
            WHERE a.expected_item_id=e.id AND a.org_id=l.org_id AND a.order_line_id=l.id
              AND a.unlinked_at IS NULL AND (t.assignment_id=a.id OR EXISTS (
                SELECT 1 FROM group_members gm WHERE gm.group_id=t.group_id
                  AND gm.order_line_id=l.id AND gm.assignment_id=a.id))
          )
        ) AS received FROM orders o WHERE o.id=$1 AND o.org_id=$2`,[order.id,instr.org_id]);
      const approvedDue=shiftDeadline(schedule.current_due_at,days,calendar??await resolveCalendarParams(db));
      guard(receipt?.received && approvedDue===schedule.proposed_due_at && live.proposed_due_at &&
        live.proposed_due_at<=approvedDue && plan.taskDeadlines.size===live.target_count,
        "INSTRUCTION_VERSION_STALE","Wait for all samples and confirm the original whole-order promise.",409);
      live.proposed_due_at=approvedDue;
    }
    guard(live&&(!schedule.target_digest||live.target_digest===schedule.target_digest)&&
      (!checkOverallDates || (live.current_due_at===schedule.current_due_at&&live.proposed_due_at===schedule.proposed_due_at))&&
      live.business_days===schedule.business_days,
      "INSTRUCTION_VERSION_STALE","The target items or promised deadline changed. Request a new assessment.",409);
  }
  return plan;
}

type PendingPlan = Record<string, any> & InstructionScope;

async function pendingTaskPlans(db: DB, instr: Record<string, any>) {
  return (await db.query<PendingPlan>(
    `SELECT i.* FROM order_inspection_instructions i
      WHERE i.order_id=$1 AND i.org_id=$2 AND i.id<>$3
        AND i.status IN ('approved','awaiting_payment') AND i.applied_at IS NULL
        AND (i.sla_impact_business_days<>0 OR i.proposed_scope_delta ? 'add_modules')`,
    [instr.order_id, instr.org_id, instr.id],
  )).rows;
}

// Customer authorization holds the organization and order locks through
// the eventual charge insert. A schedule changes the shared order deadline.
// Two check-only reservations can coexist only on verifiably disjoint items.
export async function reserveInstructionPlan(db: DB, order: Order, instr: Record<string, any>) {
  const tasks = await loadScopedOrderTasks(db, order.id, true);
  const { proposed } = await verifyInstructionPlan(db, order, instr, tasks);
  const peers = await pendingTaskPlans(db, instr);
  const conflict = "Another accepted change needs to be applied first. Refresh and request a new assessment before authorizing.";
  const targets = tasks.filter(t => taskMatchesInstructionScope(t, instr as InstructionScope));
  for (const peer of peers) {
    guard(!instr.sla_impact_business_days && !peer.sla_impact_business_days && proposed.add_modules &&
      peer.proposed_scope_delta?.add_modules && peer.authorized_at && targets.length,
      "INSTRUCTION_VERSION_STALE", conflict, 409);
    await verifyInstructionPlan(db, order, peer, tasks);
    const reserved = tasks.filter(t => taskMatchesInstructionScope(t, peer));
    guard(reserved.length && reserved.every(r => targets.every(t =>
      r.task_id!==t.task_id && r.item_id!==t.item_id && r.expected_item_id!==t.expected_item_id)),
      "INSTRUCTION_VERSION_STALE", conflict, 409);
  }
}

// An ordinary note can still be approved. Bind the already-reserved task
// change first so that the note does not invalidate its accepted generation.
export async function checkInstructionBindingOrder(db: DB, instr: Record<string, any>, targets: ScopedTaskCandidate[]) {
  if (instr.proposed_scope_delta?.add_modules || instr.sla_impact_business_days) return;
  const peers = await pendingTaskPlans(db, instr);
  guard(!peers.some(row => targets.some(task => taskMatchesInstructionScope(task,row))),
    "INSTRUCTION_VERSION_STALE", "Apply the accepted task or schedule change before binding this note.", 409);
}

function groupByOrder<T extends Record<string, any>>(rows: readonly T[]) {
  const groups = new Map<string, T[]>();
  for (const row of rows) {
    if (!row.order_id) continue;
    const group = groups.get(row.order_id);
    if (group) group.push(row);
    else groups.set(row.order_id, [row]);
  }
  return groups;
}

// The same projection serves both queue pages, task detail and locked start.
// No instruction data or payment identifiers are added to the response.
// Fetch only the already-authorized page's order IDs, then batch the live
// scope and calendar lookups, irrespective of the number of cards shown.
export async function projectInstructionHolds(db: DB, tasks: Record<string, any>[]) {
  const active = tasks.filter(t => t.state==="READY" || t.state==="IN_PROGRESS");
  if (!active.length) return;
  const orderIds = [...new Set(active.map(t=>String(t.order_id)))];
  const { rows } = await db.query<PendingPlan>(
    `SELECT i.*, o.sla_due_at, (${instructionPaymentSql()}) AS charge_state,
       (i.proposed_scope_delta->'schedule'->>'target_digest'=c.snapshot->>'instruction_target_digest'
        AND c.snapshot->>'instruction_target_digest'=iq.terms_snapshot->>'instruction_target_digest'
        AND i.customer_acknowledgements->'proposed_scope_delta'=i.proposed_scope_delta
        AND i.customer_acknowledgements->>'accepted_version'=i.version::text
        AND i.customer_acknowledgements->>'fee_delta_cents'=i.fee_delta_cents::text
        AND i.customer_acknowledgements->'confirm_high_risk'='true'::jsonb) AS scoped_charge
     FROM order_inspection_instructions i
     JOIN orders o ON o.id=i.order_id AND o.org_id=i.org_id
     ${instructionChargeJoins}
     WHERE i.order_id=ANY($1::uuid[]) AND i.authorized_at IS NOT NULL
       AND ((i.status='approved' AND i.sla_impact_business_days<>0)
         OR (i.proposed_scope_delta ? 'fulfillment_checks'
           AND i.proposed_scope_delta->'schedule'->>'target_digest' IS NOT NULL))
       AND ((i.status='approved' AND i.approved_at IS NOT NULL AND i.applied_at IS NULL)
         OR (i.status='awaiting_payment' AND EXISTS (SELECT 1 FROM order_blocks ob
            WHERE ob.order_id=i.order_id AND ob.reason='instruction_payment_pending'
              AND ob.object_key=i.id::text AND ob.resolved_at IS NULL)))`,
    [orderIds],
  );
  if (!rows.length) return;
  const byOrder = groupByOrder(rows);
  const candidates = await loadScopedOrderTasks(db, [...byOrder.keys()]);
  const scoped = groupByOrder(candidates);
  const calendar = rows.some(r => r.status==="awaiting_payment" && r.sla_impact_business_days)
    ? await resolveCalendarParams(db) : undefined;
  const visible = groupByOrder(active);
  for (const [orderId, plans] of byOrder) {
    const all = scoped.get(orderId) ?? [];
    const blocked = new Set<string>();
    const disjoint = new Map<string, number>();
    for (const row of plans) {
      const targets = all.filter(t => taskMatchesInstructionScope(t, row));
      if (row.status==="approved") {
        // Even deadline-only approval requires READY until binding.
        for (const t of targets) blocked.add(t.task_id);
        continue;
      }
      if (!row.scoped_charge || row.target_scope_type==="order" ||
          !["open","processing","expired"].includes(row.charge_state)) continue;
      try {
        const { proposed } = await verifyInstructionPlan(db, {id:orderId,sla_due_at:row.sla_due_at}, row, all, calendar);
        if (!proposed.add_modules || !targets.length) continue;
        for (const t of all) {
          if (t.can_add_checks && t.item_id && t.expected_item_id && targets.every(other =>
              other.item_id!==t.item_id && other.expected_item_id!==t.expected_item_id)) {
            disjoint.set(t.task_id, (disjoint.get(t.task_id)??0)+1);
          }
        }
      } catch (error) {
        if (!(error instanceof Problem)) throw error;
        // A stale assessment never grants an exception to an order hold.
      }
    }
    for (const task of visible.get(orderId) ?? []) {
      const holds: string[] = task.order_blocks ?? [];
      const pending = holds.filter(reason=>reason==="instruction_payment_pending").length;
      // The active hold index is unique per order/reason/instruction. Count
      // every hold; one legacy, malformed or order-wide hold keeps the block.
      if (pending && disjoint.get(task.id)===pending)
        task.order_blocks = holds.filter(reason=>reason!=="instruction_payment_pending");
      if (task.state==="READY" && blocked.has(task.id))
        task.instruction_application_pending = true;
    }
  }
}

// Warehouse execution and report freezing must derive the same check key from
// the approved binding, never recover identity by parsing a recorded key.
export async function assignedInstructionProcedures(db:DB,taskIds:string[]) {
  if (!taskIds.length) return [];
  const rows=(await db.query<{
    task_id:string; binding_id:string; instruction_id:string; instruction_no:string;
    approved_version:number; source_version:number; delta:AssessedDelta; assigned:boolean;
    acknowledged_task_revision:number|null; task_revision_after:number; acknowledged_at:Date|null;
    item_id:string; expected_item_id:string; item_code:string; identified:boolean;
  }>(
    `SELECT b.task_id,b.id binding_id,b.instruction_id,i.public_no instruction_no,
       b.approved_version,b.source_version,b.approved_scope_snapshot->'proposed_scope_delta' delta,
       b.acknowledged_task_revision,b.task_revision_after,b.acknowledged_at,
       a.item_id,a.expected_item_id,w.code item_code,w.identity_state='identified' identified,
       (i.status='applied' AND i.version=b.approved_version AND b.instruction_id=ANY(t.active_instruction_ids)
        AND t.order_line_id=b.order_line_id AND l.org_id=b.org_id AND l.order_id=b.order_id
        AND a.item_id::text=b.approved_scope_snapshot->'assigned_item'->>'item_id'
        AND a.expected_item_id::text=b.approved_scope_snapshot->'assigned_item'->>'expected_item_id') assigned
     FROM order_instruction_task_bindings b
     JOIN inspection_tasks t ON t.id=b.task_id
     JOIN order_lines l ON l.id=t.order_line_id
     LEFT JOIN order_line_item_links a ON a.id=t.assignment_id AND a.order_line_id=l.id AND a.org_id=l.org_id AND a.unlinked_at IS NULL
     LEFT JOIN warehouse_items w ON w.id=a.item_id AND w.org_id=b.org_id
     LEFT JOIN order_inspection_instructions i ON i.id=b.instruction_id AND i.org_id=b.org_id AND i.order_id=b.order_id
     WHERE b.task_id=ANY($1::uuid[]) AND b.binding_mode='in_place_pre_inspection'
       AND b.approved_scope_snapshot->'proposed_scope_delta' ? 'fulfillment_checks'
     ORDER BY b.task_id,b.applied_at,b.id`,[taskIds])).rows;
  return rows.flatMap(({delta,assigned,instruction_id,...binding})=>{
    guard(assigned, "INSTRUCTION_VERSION_STALE", "Review the sample assignment before completing the supplemental check.", 409);
    const {add_modules,fulfillment_checks}=delta;
    const typed=instructionDeltaSchema.parse({add_modules,fulfillment_checks});
    return (typed.fulfillment_checks??[]).map(({module_code,check})=>({
      ...binding,module_code,
      check:{
        ...specialInspectionChecks({special_inspection_checks:[check]})[0],
        key:`ins_${instruction_id.replaceAll("-","")}_${binding.approved_version}_${module_code}`,
      },
    }));
  });
}

export async function assignedInstructionChecks(db:DB,taskId:string) {
  return (await assignedInstructionProcedures(db,[taskId])).map(row=>row.check);
}
