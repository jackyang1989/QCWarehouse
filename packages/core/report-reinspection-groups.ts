import { guard } from "./common";
import { convertMeasurementUnit, normalizeMeasurementUnit } from "./measurement-units";
import { evaluateBenchmarkMeasurement, numericMeasurement } from "./measurement-execution";

type Reading = {
  id:string; task_id:string; component:string; item_key:string; status:string;
  typed_value:unknown; unit:string|null; method:string; source_result_id?:string; source_task_id?:string;
};
type Member = { item_id:string; item_code:string; group_id?:string };
export type MeasurementTask = {
  id:string; group_id?:string|null; item_code?:string|null; warehouse_item_id?:string|null;
  reinspection?:boolean; compiled_modules?:string[]; measurement_scope?:{point_ids:string[]};
};
type ComparisonScope = {
  tasks:MeasurementTask[]; group_ids:string[];
  assessments?:{group_id:string; member_count_expected:number}[];
  points?:{point_id:string;unit:string;method_en:string}[];
};
type Link = Pick<Reading,"component"|"task_id"|"source_task_id">;

// A task for the whole group cannot stand in for an unidentified item. A
// single-item recheck still belongs to the group of the original task.
export function comparisonMember(
  row:Link, members:Member[], scope?:ComparisonScope, taskCode?:string,
) {
  const task = scope?.tasks.find(t => t.id === row.task_id);
  const source = task?.reinspection ? scope?.tasks.find(t => t.id === row.source_task_id) : task;
  if (scope && (!task || !source)) return;
  const code = task?.item_code ?? taskCode;
  const ref = code && !task?.group_id && !task?.reinspection && ["main","measurement","default"].includes(row.component)
    ? code : row.component;
  const matches = members.filter(m => m.item_id === ref || m.item_code === ref);
  if (matches.length !== 1) return;
  const [member] = matches;
  if (!member.item_code || !member.item_id || members.some(m => m !== member &&
    (member.item_code === m.item_code || member.item_id === m.item_id))) return;
  if ((code && member.item_code !== code) || (task?.warehouse_item_id && task.warehouse_item_id !== member.item_id)) return;
  const group = member.group_id ?? (scope?.group_ids.length === 1 ? scope.group_ids[0] : undefined);
  if (scope && (!group || !scope.group_ids.includes(group) ||
      (source?.group_id ? source.group_id !== group : !code))) return;
  return member;
}

export function comparableValue(value:number, unit:string|null|undefined, target:string|null|undefined) {
  if (typeof unit!=="string" || typeof target!=="string") return null;
  const from = normalizeMeasurementUnit(unit), to = normalizeMeasurementUnit(target);
  if (!from || !to || from.group!==to.group) return null;
  const result = convertMeasurementUnit(value,unit,target);
  return Number.isFinite(result) ? result : null;
}

// Aggregate only after resolving the entire (group, point, member) key.
// Invalid observations remain in the frozen rows, not in a numeric range.
export function comparisonMetricSpreads(
  inspectionResults:Reading[],comparisonMembers:Member[],expectedMemberCount:number,
  numericCheckKeys:Set<string>,taskItemCodeMap: Map<string,string>,scope?:ComparisonScope,
) {
  const groups:(string|undefined)[] = scope?.group_ids.length ? scope.group_ids : [undefined];
  const buckets = new Map<string, {group_id?:string; item_key:string; readings:{row:Reading; code?:string}[]}>();
  for (const row of inspectionResults) {
    if (!numericCheckKeys.has(row.item_key)) continue;
    const member = comparisonMember(row,comparisonMembers,scope,taskItemCodeMap.get(row.task_id));
    const group = member?.group_id ?? scope?.tasks.find(t => t.id === (row.source_task_id ?? row.task_id))?.group_id;
    // A row with no provable parent must not validate any group's range.
    for (const group_id of group && groups.includes(group) ? [group] : groups) {
      const key = JSON.stringify([group_id,row.item_key]);
      const bucket = buckets.get(key) ?? {group_id,item_key:row.item_key,readings:[]};
      bucket.readings.push({row,code:member?.item_code});
      buckets.set(key,bucket);
    }
  }
  return [...buckets.values()].sort((a,b) =>
    (a.group_id ?? "").localeCompare(b.group_id ?? "") || a.item_key.localeCompare(b.item_key)
  ).map(({group_id,item_key,readings}) => {
    const members = comparisonMembers.filter(m => !group_id || group_id===m.group_id ||
      (!m.group_id && groups.length===1));
    const expected = groups.length===1 ? expectedMemberCount : Math.max(2,members.length,
      ...(scope?.assessments ?? []).filter(a=>a.group_id===group_id).map(a=>a.member_count_expected));
    const values_by_member:Record<string,number|null> = Object.fromEntries(members.map(m=>[m.item_code,null]));
    const counts = new Map<string,number>();
    for (const {code} of readings) if (code) counts.set(code,(counts.get(code) ?? 0)+1);
    const point = scope?.points?.find(p=>p.point_id===item_key);
    const methods = new Set(readings.filter(r=>r.code && r.row.status==="RECORDED").map(r=>r.row.method));
    let unit:string|null = null;
    let unverified = 0;
    const values:number[] = [];
    for (const {row,code} of readings) {
      if (!code || counts.get(code)!==1 || !Object.hasOwn(values_by_member,code)) { unverified++; continue; }
      if (row.status !== "RECORDED") continue;
      const task = scope?.tasks.find(t=>t.id===row.task_id);
      const source = task?.reinspection ? scope?.tasks.find(t=>t.id===row.source_task_id) : task;
      if (typeof row.method!=="string" || !row.method.trim() ||
          (point && (row.method!==point.method_en || comparableValue(1,row.unit,point.unit)===null ||
            !task?.compiled_modules?.includes("M02") || !source?.compiled_modules?.includes("M02") ||
            (source.measurement_scope && !source.measurement_scope.point_ids.includes(item_key))))) {
        unverified++;
        continue;
      }
      const number = numericMeasurement(row.typed_value);
      const normalized = number === null ? null : comparableValue(number,row.unit,unit ?? row.unit);
      if (normalized === null) { unverified++; continue; }
      unit ??= row.unit;
      values_by_member[code] = normalized;
      values.push(normalized);
    }
    if (methods.size>1 && !unverified) unverified++;
    const verified = !unverified && values.length===expected && expected===members.length && expected>=2;
    const min = verified ? Math.min(...values) : null;
    const max = verified ? Math.max(...values) : null;
    const diff = max===null || min===null ? null : Math.round((max-min)*10000)/10000;
    return {
      ...(group_id ? {group_id} : {}), item_key, unit, sample_count_recorded:values.length,
      expected_member_count:expected, values_by_member, min, max, max_minus_min:diff,
      display_diff: diff === null ? "—" : `${diff} ${unit}`,
      ...(unverified ? { unverified_count:unverified } : {}),
    };
  });
}

function verify(ok:unknown):asserts ok {
  guard(ok,"INVALID_CORRECTION_TARGET",
    "Confirm the published member, comparison evidence and locked reference before revising this report.",409);
}

// Given a copy of the prior signed fact, recompute only the derived facts.
// No selection, fresh baseline lookup, vault callout, price or template reset.
export function refreshGroupMeasurements(facts:Record<string,any>,changed:Set<string>) {
  if (facts.report_kind==="product_inspection") return;
  const readings:Reading[]=facts.inspection_results;
  const updates=readings.filter(row=>row.source_result_id && changed.has(row.source_result_id));
  verify(updates.length===changed.size && updates.length>0);
  if (facts.report_kind==="sample_comparison") {
    const comparison=facts.comparison;
    const members:Member[]=comparison?.members;
    verify(members?.length>=2 && members.length===comparison.expected_member_count &&
      new Set(members.map(m=>m.item_code)).size===members.length &&
      new Set(members.map(m=>m.item_id)).size===members.length);
    const keys:Set<string>=new Set(comparison.metric_spreads.map((m:{item_key:string})=>m.item_key));
    const scope = {tasks:facts.tasks,group_ids:comparison.group_ids,assessments:comparison.assessments,
      points:facts.measurement_diagrams?.flatMap((d:{points:unknown[]})=>d.points)};
    const changedKeys=new Set(updates.map(row=>row.item_key));
    const groupOf = (row:Reading) => comparisonMember(row,members,scope)?.group_id ??
      (scope.group_ids.length===1 ? scope.group_ids[0] : undefined);
    const affected = (group:string|undefined,key:string) => updates.some(row =>
      row.item_key===key && groupOf(row)===(group ?? (scope.group_ids.length===1 ? scope.group_ids[0] : undefined)));
    for(const update of updates) {
      const group = groupOf(update);
      verify(group && comparisonMember(update,members,scope) && keys.has(update.item_key) &&
        comparison.metric_spreads.filter((m:{item_key:string;group_id?:string})=>m.item_key===update.item_key &&
          (m.group_id ?? (scope.group_ids.length===1 ? scope.group_ids[0]:undefined))===group).length===1);
      const rows=readings.filter(row=>row.item_key===update.item_key && groupOf(row)===group);
      const codesForKey=rows.map(row=>comparisonMember(row,members,scope)?.item_code);
      verify(codesForKey.every(Boolean) && new Set(codesForKey).size===rows.length);
      verify(new Set(rows.filter(row=>row.status==="RECORDED").map(row=>row.method)).size===1);
    }
    const recalculated=comparisonMetricSpreads(readings,members,members.length,changedKeys,new Map(),scope);
    comparison.metric_spreads=comparison.metric_spreads.map((entry:{item_key:string; group_id?:string})=>{
      if (!affected(entry.group_id,entry.item_key)) return entry;
      const match=recalculated.find(m=>m.item_key===entry.item_key && m.group_id===(entry.group_id ?? scope.group_ids[0]));
      verify(match && !match.unverified_count);
      return match;
    });
    for (const picture of comparison.side_by_side_evidence) {
      if (picture.before_reinspection || !updates.some(row => groupOf(row)===picture.group_id &&
          (!picture.check_key || picture.check_key===row.item_key))) continue;
      picture.before_reinspection=true;
      if (picture.diff_summary_en) picture.diff_summary_en="Original comparison, before reinspection. See the revised measurements table. "+picture.diff_summary_en;
      if (picture.diff_summary_zh) picture.diff_summary_zh="复测前的原对比记录，现行读数请见修订测量表。"+picture.diff_summary_zh;
    }
    return;
  }
  const archive=facts.golden_benchmark;
  verify(facts.report_kind==="golden_sample_matching" && archive?.benchmarks?.length===1 &&
    archive.locked_benchmarks?.length===1 && Array.isArray(archive.benchmark_deltas));
  const [benchmark]=archive.benchmarks;
  const [lock]=archive.locked_benchmarks;
  verify(benchmark.id===lock.benchmark_id && benchmark.version===lock.version &&
    benchmark.archived_measurement_spec_hash===lock.archived_measurement_spec_hash);
  for(const row of updates) {
    const task=facts.tasks.find((t:{id:string})=>t.id===row.task_id);
    verify(task?.item_code && task.warehouse_item_id!==benchmark.item_id &&
      [task.warehouse_item_id,task.item_code].includes(row.component));
    const matching=archive.benchmark_deltas.filter((d:{benchmark_code:string;item_code:string;metric_key:string})=>
      d.benchmark_code===benchmark.benchmark_code && d.item_code===task.item_code && d.metric_key===row.item_key);
    const baseline=benchmark.measurement_snapshot?.[row.item_key];
    if (!matching.length && numericMeasurement(baseline)===null) continue;
    verify(matching.length===1 && numericMeasurement(baseline)!==null);
    const evaluation=evaluateBenchmarkMeasurement({
      baseline,actual:row.typed_value,actualUnit:row.unit,actualMethod:row.method,
    });
    const {delta}=evaluation;
    const prior=matching[0];
    // A sealed legacy measurement with no comparable method/unit stays "review
    // required". A different baseline can never be silently substituted.
    verify(prior.original_baseline_value===evaluation.original_baseline_value &&
      prior.baseline_unit===evaluation.baseline_unit && prior.baseline_method===evaluation.baseline_method);
    delete prior.review_reason;
    Object.assign(prior,evaluation,{display_delta:delta===null?"Review required":
      (delta>0?"+":"")+delta+" "+evaluation.unit});
  }
}
