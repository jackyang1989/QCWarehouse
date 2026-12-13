import type { DB } from "../db";
import { guard } from "./common";
import type { assignedInstructionProcedures } from "./instruction-delta";
import { loadVisualPhotos } from "./visual-inspection-execution";

type Procedure = Awaited<ReturnType<typeof assignedInstructionProcedures>>[number];
type FinalResult = {
  id:string; task_id:string; item_key:string; component:string; attempt:number;
  status:string; unit:string|null; typed_value:unknown; method:string;
};

function complete(condition:unknown):asserts condition {
  guard(condition,"REPORT_FACTS_INCOMPLETE",
    "Reconcile the approved additional check, final observation and original evidence before freezing.",422);
}

// The binding is the authority for names and method. The final result is the
// only source of observed values. Never substitute another component/attempt.
export async function freezeInstructionEvidence(db:DB, procedures:Procedure[], results:FinalResult[]) {
  const byTask = new Map<string,FinalResult[]>();
  for (const result of results) {
    const rows=byTask.get(result.task_id) ?? [];
    rows.push(result);
    byTask.set(result.task_id,rows);
  }
  const selected = procedures.flatMap(procedure=>{
    const {check,acknowledged_at,acknowledged_task_revision,task_revision_after}=procedure;
    complete(procedure.identified && procedure.item_code && acknowledged_at &&
      acknowledged_task_revision && acknowledged_task_revision>=task_revision_after);
    const matches=(byTask.get(procedure.task_id) ?? []).filter(r=>r.item_key===check.key);
    complete(matches.length && new Set(matches.map(r=>r.component)).size===matches.length);
    return matches.map(row=>{
      complete(row.status==="RECORDED" && row.method===check.method && (row.unit??undefined)===check.unit &&
        (check.type==="number" ? typeof row.typed_value==="number" && Number.isFinite(row.typed_value)
          : typeof row.typed_value==="string" && row.typed_value.trim()));
      return {row,procedure};
    });
  });
  const resultIds=new Set(selected.map(({row})=>row.id));
  complete(resultIds.size===selected.length);
  // A reserved execution key alone is not proof of an approved procedure.
  complete(results.every(r=>!/^ins_[a-f0-9]{32}_/.test(r.item_key) || resultIds.has(r.id)));
  const photos=await loadVisualPhotos(db,[...resultIds]);
  return selected.map(({row,procedure})=>{
    const {check,task_id,module_code,item_code,binding_id,instruction_no,source_version,approved_version,
      task_revision_after,acknowledged_task_revision,acknowledged_at,item_id,expected_item_id}=procedure;
    const linked=photos.filter(p=>p.result_id===row.id).map(({evidence_id,original_sha256})=>({evidence_id,original_sha256}));
    complete(!check.evidence || linked.length);
    return {
      result_id:row.id,task_id,component:row.component,item_code,module_code,check_key:check.key,
      label_en:check.label,label_zh:check.zh,method_en:check.method,method_zh:check.method_zh,
      instruction:{binding_id,instruction_no,source_version,approved_version,task_revision_after,
        acknowledged_task_revision,acknowledged_at,item_id,expected_item_id,attempt:row.attempt,
        result_type:check.type,unit:check.unit??null,requires_photo:check.evidence},
      photos:linked,
    };
  });
}
