import { guard } from "./common";
import { convertMeasurementUnit } from "./measurement-units";
import { evaluateBenchmarkMeasurement, numericMeasurement } from "./measurement-execution";

type Reading = {
  id:string; task_id:string; component:string; item_key:string; status:string;
  typed_value:unknown; unit:string|null; method:string; source_result_id?:string;
};
type Member = { item_id:string; item_code:string };

// First issue and amendment must agree on conversions, missing readings,
// cross-size disclaimers and the member matrix. Never use just the retested rows.
export function comparisonMetricSpreads(
  inspectionResults:Reading[],comparisonMembers:Member[],expectedMemberCount:number,
  numericCheckKeys:Set<string>,taskItemCodeMap: Map<string,string>,
) {
  const memberByItemId = new Map(comparisonMembers.map((m) => [m.item_id, m.item_code]));
  const memberByItemCode = new Map(comparisonMembers.map((m) => [m.item_code, m.item_code]));

  const metricBuckets = new Map<
    string,
    { unit: string | null; values: number[]; missingCount: number; byMember: Record<string, number | null> }
  >();
  for (const r of inspectionResults) {
    if (!numericCheckKeys.has(r.item_key)) continue;
    const bucket = metricBuckets.get(r.item_key) ?? {
      unit: r.unit,
      values: [],
      missingCount: 0,
      byMember: {},
    };
    if (!bucket.unit && r.unit) bucket.unit = r.unit;
    const memberCode =
      memberByItemCode.get(r.component) ??
      memberByItemId.get(r.component) ??
      taskItemCodeMap.get(r.task_id) ??
      null;
    const num = r.status === "RECORDED" ? numericMeasurement(r.typed_value) : null;
    if (num === null) {
      bucket.missingCount += 1;
      if (memberCode && !(memberCode in bucket.byMember)) {
        bucket.byMember[memberCode] = null;
      }
    } else {
      const normalizedNum =
        bucket.unit && r.unit ? convertMeasurementUnit(num, r.unit, bucket.unit) : num;
      bucket.values.push(normalizedNum);
      if (memberCode) {
        bucket.byMember[memberCode] = normalizedNum;
      }
    }
    metricBuckets.set(r.item_key, bucket);
  }

  return [...metricBuckets.entries()]
    .sort((a, b) => a[0].localeCompare(b[0]))
    .map(([itemKey, bucket]) => {
      const valuesByMember: Record<string, number | null> = {};
      for (const m of comparisonMembers) {
        valuesByMember[m.item_code] = m.item_code in bucket.byMember ? bucket.byMember[m.item_code] : null;
      }
      const missing =
        bucket.missingCount > 0 || bucket.values.length < Math.max(2, expectedMemberCount);
      if (missing || bucket.values.length === 0) {
        return {
          item_key: itemKey,
          unit: bucket.unit,
          sample_count_recorded: bucket.values.length,
          expected_member_count: expectedMemberCount,
          values_by_member: valuesByMember,
          min: null,
          max: null,
          max_minus_min: null,
          display_diff: "—",
        };
      }
      const min = Math.min(...bucket.values);
      const max = Math.max(...bucket.values);
      const diff = Math.round((max-min)*10000)/10000;
      return {
        item_key: itemKey,
        unit: bucket.unit,
        sample_count_recorded: bucket.values.length,
        expected_member_count: expectedMemberCount,
        values_by_member: valuesByMember,
        min,
        max,
        max_minus_min: diff,
        display_diff: `${diff}${bucket.unit ? ` ${bucket.unit}` : ""}`,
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
    const codes=new Map<string,string>();
    for(const member of members) {
      codes.set(member.item_id,member.item_code);
      codes.set(member.item_code,member.item_code);
    }
    const changedKeys=new Set(updates.map(row=>row.item_key));
    for(const key of changedKeys) {
      const rows=readings.filter(row=>row.item_key===key);
      const codesForKey=rows.map(row=>codes.get(row.component));
      verify(keys.has(key) && codesForKey.every(Boolean) && new Set(codesForKey).size===rows.length);
      // The original side-by-side shot is evidence of the prior assessment.
      // It is not a replacement measurement or a new same-condition attestation.
      verify(new Set(rows.filter(row=>row.status==="RECORDED").map(row=>row.method)).size===1);
    }
    const recalculated=comparisonMetricSpreads(readings,members,members.length,changedKeys,new Map());
    comparison.metric_spreads=comparison.metric_spreads.map((entry:{item_key:string})=>
      recalculated.find(m=>m.item_key===entry.item_key) ?? entry);
    for (const picture of comparison.side_by_side_evidence) {
      if (picture.before_reinspection || (picture.check_key && !changedKeys.has(picture.check_key))) continue;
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
