import { assignedInstructionChecks, projectInstructionHolds } from "./instruction-delta";
import { loadScopedOrderTasks, taskMatchesInstructionScope, type InstructionScope } from "./instruction-scope";
import { applyPaidScope, assertOriginalPaidScopeValid, hydratePaidTask } from "./paid-scope-recovery";
import { assignedCommercialVideos, commercialVideoDeliveries, loadCommercialVideoEvidence, purchasedCommercialVideos } from "./commercial-video";
import { specialInspectionChecks } from "./special-inspection";
import { assignedCommercialPhotos, commercialPhotoEvidence, loadCommercialPhotos, purchasedCommercialPhotos } from "./commercial-photo";
import fs from "node:fs";
import path from "node:path";
import { conditionMatches } from "./template-conditions";
import { PDFDocument, PDFHexString, PDFName, rgb, type PDFFont, type PDFPage } from "pdf-lib";
import fontkit from "@pdf-lib/fontkit";
import { readReportFont } from "./report-font";
import sharp from "sharp";
import { BRAND_ASSETS, BRAND_NAME, BRAND_UPPERCASE } from "./brand";
import { z } from "zod";
import { orderOperationNotes } from "./order-operation-notes";
import { pool, transaction, type DB } from "../db";
import { audit, code, event, guard, hash, lock, one, organization, reportCode, resolveSampleCode, revision, role, uuid, type Actor } from "./common";
import { attachEvidence, receivingReviewItemIds } from "./intake";
import { checkSchema, templateSchema } from "./orders";
import { requireReinspectionDispatch } from "./scheduling-dispatch";
import { reopenQaInspections } from "./qa-return-custody";
import { hydrateReinspection, checkReinspectionEvidence, reinspectionAttemptCurrent, unverifiedReinspectionItem } from "./report-reinspection";
import { compileKnowledgeTaskBlueprint } from "./knowledge-base";
import { assertWarehouseAccess, resolveScopedWarehouses } from "./label-templates";
import { inspectionTaskWarehouse, inspectionWarehouseAllowed, inspectionWarehouseJoin, queueAction, queueDeadlineSql, queueStateSql } from "./inspection-queue";
import { resolvePublishedMeasurementForProductType } from "./measurement-templates";
import { frozenModuleCoverage, purchasedMeasurement } from "./measurement-execution";
import { convertMeasurementUnit } from "./measurement-units";
import { assertWeighingEquipment, purchasedWeighing } from "./weighing-execution";
import { assignedVisualInspections, loadVisualPhotos, purchasedCartonInspection, purchasedVisualInspections, visualResultDetails } from "./visual-inspection-execution";
import { staffAccess } from "./staff-access";
import { sampleCodePattern } from "./portal-routes";
import { assertItemsOutsideQuarantine } from "./storage";
import { completeLaborEvent, completeOpenTaskLaborEvents, startLaborEvent } from "./labor-cost-engine";

const STEP_TO_LABOR_ACTIVITY: Record<"prep" | "measure" | "visual" | "compare" | "qa_review", "garment_prep" | "measurement_point" | "visual_inspect" | "module_inspect" | "qa_review"> = {
  prep: "garment_prep",
  measure: "measurement_point",
  visual: "visual_inspect",
  compare: "module_inspect",
  qa_review: "qa_review",
};

type ResultInput={item_key:string;component:string;attempt:number;status:string;method:string;is_final:boolean;typed_value?:unknown;unit?:string;reason?:string;evidence_ids?:string[];details?:Record<string,unknown>};

const FORBIDDEN_WORDING_PATTERNS:RegExp[]=[
  /\bcertified\b/i,
  /\bcertificate\b/i,
  /\blab\s+tested\b/i,
  /\blaboratory\b/i,
  /\b100\s*%/i,
  /\bdefect[- ]?free\b/i,
  /\baql\b/i,
  /\bauthentic\b/i,
  /\bgenuine\b/i,
  /\bcounterfeit\b/i,
  /\bfake\b/i,
  /\bguaranteed\b/i,
  /\bsafe\s+for\b/i,
  /\bnon[- ]?toxic\b/i,
  /\bhypoallergenic\b/i,
  /\bpassed\b/i,
  /\bfailed\b/i,
  /\bapproved\b/i,
  /\brejected\b/i,
  /\bbest\b/i,
  /\bworst\b/i,
  /\brecommend(?:ed|s)?\b/i,
  /ΔE/i,
  /\bdelta[- ]?e\b/i,
  /\bspectrophotometer\b/i,
  /\bopaque\b/i,
  /\bsquat[- ]?proof\b/i,
  /\bgsm\s*[:=]?\s*\d/i,
  /\b\d+\s*%\s*(cotton|nylon|polyester|spandex|elastane)\b/i,
];

const DEFAULT_NOT_INSPECTED=[
  "Fiber content or fabric composition",
  "Fabric weight (GSM)",
  "Chemical safety or restricted substances",
  "Colorfastness, shrinkage, or wash durability",
  "Formal abrasion or pilling resistance",
  "Elasticity recovery over time",
  "Brand authenticity or intellectual property status",
  "Regulatory or labeling compliance",
  "Comfort or fit on a body",
  "Quality of any production batch",
];

export function assertAllowedWording(...texts:(string|null|undefined)[]) {
  for(const raw of texts) {
    if(!raw) continue;
    for(const pattern of FORBIDDEN_WORDING_PATTERNS) {
      guard(!pattern.test(raw),"FORBIDDEN_WORDING",
        "Report text contains prohibited certification, grading, or laboratory claim wording.",422);
    }
  }
}

function hasUntranslatedChinese(text:string|null|undefined):boolean {
  if(!text) return false;
  return /[\u4e00-\u9fff]/.test(text);
}

export type ToleranceRule={point_code:string;min?:number;max?:number;target?:number;unit?:string};
export function extractTolerances(options:unknown,attributes:unknown):ToleranceRule[] {
  const rules:ToleranceRule[]=[];
  for(const src of [options,attributes]) {
    if(!src || typeof src!=="object") continue;
    const raw=(src as Record<string,unknown>).customer_tolerance ?? (src as Record<string,unknown>).tolerances;
    if(Array.isArray(raw)) {
      for(const item of raw) {
        if(item && typeof item==="object" && typeof (item as Record<string,unknown>).point_code==="string") {
          const rec=item as Record<string,unknown>;
          const minVal=typeof rec.min==="number"?Number(rec.min):undefined;
          const maxVal=typeof rec.max==="number"?Number(rec.max):undefined;
          const targetVal=typeof rec.target==="number"?Number(rec.target):(minVal!==undefined && maxVal!==undefined?Math.round(((minVal+maxVal)/2)*1000)/1000:undefined);
          rules.push({
            point_code:String(rec.point_code),
            ...(minVal!==undefined?{min:minVal}:{}),
            ...(maxVal!==undefined?{max:maxVal}:{}),
            ...(targetVal!==undefined?{target:targetVal}:{}),
            ...(typeof rec.unit==="string"?{unit:String(rec.unit)}:{}),
          });
        }
      }
    }
  }
  return rules;
}

const componentLabels:Record<string,string>={
  main:"Item",
  top:"Top (上装)",
  bottom:"Bottom (下装)",
  set:"Set (套装整体)",
  group:"Comparison Group",
};

export function roundMetric(n:number) {
  return Math.round(n*1e6)/1e6;
}

type ReportMeasurement={status:string;typed_value?:unknown};
function reportTolerance(result:ReportMeasurement,rule?:ToleranceRule) {
  if(result.status!=="RECORDED"||typeof result.typed_value!=="number"||!rule||
    (rule.min===undefined&&rule.max===undefined))return {};
  const value=result.typed_value;
  return {
    within_tolerance:(rule.min===undefined||value>=rule.min)&&(rule.max===undefined||value<=rule.max),
    target:rule.target,tolerance_min:rule.min,tolerance_max:rule.max,
    deviation:rule.target===undefined?undefined:roundMetric(value-rule.target),
  };
}

function circumference(result:ReportMeasurement,check:z.infer<typeof checkSchema>) {
  if(result.status!=="RECORDED"||check.type!=="number"||typeof result.typed_value!=="number")return undefined;
  if(["value*2","2x"].includes(check.derived?.circumference_cm??"")||
    ((check.key.endsWith("_flat")||check.key.endsWith("_flat_cm"))&&check.unit==="cm"))
    return Math.round(result.typed_value*200)/100;
}

function comparisonDifference(results:(ReportMeasurement|undefined)[]) {
  if(results.length<2||!results.every(result=>result?.status==="RECORDED"&&typeof result.typed_value==="number"))
    return {max_minus_min:null,display_diff:"—"};
  const numbers=results.map(result=>Number(result!.typed_value));
  const diff=roundMetric(Math.max(...numbers)-Math.min(...numbers));
  return {max_minus_min:diff,display_diff:String(diff)};
}

function checkThreshold(
  check:{unit?:string;retry_threshold?:number},
  policy?:{threshold_by_unit?:Record<string,number>}
):number|undefined {
  if(typeof check.retry_threshold==="number" && check.retry_threshold>0) return check.retry_threshold;
  const unit=check.unit??"";
  if(policy?.threshold_by_unit && typeof policy.threshold_by_unit[unit]==="number") {
    return policy.threshold_by_unit[unit];
  }
  if(unit==="cm") return 0.5;
  if(unit==="g") return 1;
  return undefined;
}

async function lockedTask(db:DB,actor:Actor,id:string) {
  const initial=await one(db,`select l.org_id from inspection_tasks t join order_lines l on l.id=t.order_line_id where t.id=$1`,[id]);
  await lock(db,"org:"+initial.org_id);
  const task = await one(db,`select t.*,l.org_id,l.order_id,l.options line_options,l.attributes line_attributes,v.content,o.state order_state,o.commerce_cart_id,o.commercial_snapshot,o.paid_at,
    e.declared_fields,a.item_id task_item_id,carton.code carton_code
    from inspection_tasks t join order_lines l on l.id=t.order_line_id join orders o on o.id=l.order_id
    join template_versions v on v.id=t.template_version_id
    left join order_line_item_links a on a.id=t.assignment_id
    left join expected_items e on e.id=a.expected_item_id
    left join packages carton on carton.id=t.carton_package_id
    where t.id=$1 for update of t,o`,[id]);
  await inspectionTaskWarehouse(db,id,actor);
  await hydratePaidTask(db,task,true);
  await hydrateReinspection(db,task,actor);
  await loadInstructionChecks(db,task);
  return task;
}

type AdditionalChecks = Awaited<ReturnType<typeof assignedInstructionChecks>>;
async function loadInstructionChecks(db:DB,task:Record<string,any>) {
  if(!task.id||task.instruction_checks||task.reinspection||task.carton_package_id) return;
  if(Array.isArray(task.active_instruction_ids)&&!task.active_instruction_ids.length) return;
  task.instruction_checks=await assignedInstructionChecks(db,task.id);
}

function taskSpecialChecks(task:TaskModuleScope) {
  return [
    ...(task.commerce_cart_id&&!task.carton_package_id?specialInspectionChecks(task.line_attributes):[]),
    ...(task.instruction_checks??[]),
  ];
}

type TaskModuleScope = { instruction_checks?:AdditionalChecks; reinspection?: unknown; commerce_cart_id?: unknown; line_attributes?: unknown; commercial_snapshot?: unknown; compiled_modules?: unknown; functional_test_groups?: number[]; carton_package_id?: string | null };

function taskHasDimensionalChecks(task: TaskModuleScope) {
  if ((task.line_attributes as Record<string, any> | null)?.paid_scope_blocked?.includes("M02")) return false;
  if (task.carton_package_id) return false;
  if (!task.commerce_cart_id || (purchasedWeighing(task.line_attributes) === undefined && !purchasedMeasurement(task.line_attributes,task.commercial_snapshot))) return true;
  return Array.isArray(task.compiled_modules) && task.compiled_modules.includes("M02");
}

export function executionTemplate(task: TaskModuleScope & { content?: unknown }): z.infer<typeof templateSchema> {
  const template = templateSchema.parse(task.content);
  if(task.reinspection) return template;
  const purchase = task.commerce_cart_id ? purchasedMeasurement(task.line_attributes,task.commercial_snapshot) : undefined;
  const weighing = task.commerce_cart_id ? purchasedWeighing(task.line_attributes) : undefined;
  const visual = assignedVisualInspections(task);
  if (task.carton_package_id) {
    guard(visual.length && visual.every(scope => scope.checks.length), "VISUAL_SCOPE_UNAVAILABLE",
      "This carton task does not have a frozen purchased inspection.", 409);
    return { ...template, checks: visual.flatMap(scope => scope.checks), shots: [], order_shots: [] };
  }
  const specialChecks = taskSpecialChecks(task);
  if (!purchase && weighing === undefined && !visual.length) return { ...template, checks:[...template.checks,...specialChecks] };
  const dimensional = taskHasDimensionalChecks(task);
  const checks = template.checks.filter(check =>
    (weighing === undefined || check.key !== "unit_weight_g") &&
    ((!purchase && dimensional) || check.type !== "number" || !["cm", "in", "inch", "mm"].includes(check.unit ?? "")),
  );
  const modules = Array.isArray(task.compiled_modules) ? task.compiled_modules : [];
  if (purchase && modules.includes("M02")) {
    for (const point of purchase.points) {
      checks.push({
        key: point.point_id, label: point.name_en, zh: point.name_zh,
        type: "number", kind: "measurement", unit: point.unit, precision: 10 ** -point.precision_decimals,
        required: true, evidence: point.requires_photo, method: point.method_en,
        retry_threshold: point.retest_threshold,
      });
    }
  }
  if (weighing && modules.includes("M05")) checks.push(weighing.check);
  for (const scope of visual) {
    for (const check of scope.checks) checks.push(check);
  }
  return { ...template, checks:[...checks,...specialChecks] };
}

function groupCheckModules(task: TaskModuleScope) {
  const checks = new Map<string,string>();
  if (!task.commerce_cart_id) return checks;
  for (const point of purchasedMeasurement(task.line_attributes,task.commercial_snapshot)?.points ?? []) checks.set(point.point_id,"M02");
  const weighing = purchasedWeighing(task.line_attributes);
  if (weighing) checks.set(weighing.check.key,"M05");
  for (const scope of assignedVisualInspections(task)) {
    for (const check of scope.checks) checks.set(check.key,scope.module_code);
  }
  return checks;
}

function groupCheckApplies(checkModule: string | undefined, member: { id:string; is_reference?:boolean; assigned_modules?:string[] }) {
  return !checkModule || (!member.is_reference && (member.assigned_modules?.includes(checkModule) ?? false));
}

async function components(db:DB,t:{group_id?:string|null;content?:unknown;carton_package_id?:string|null;carton_code?:string|null;sampling_plan_version_id?:string|null}) {
  if(t.carton_package_id) return [{id:"main",code:t.carton_code ?? t.carton_package_id}];
  if(!t.group_id) {
    const parsed=t.content?templateSchema.safeParse(t.content):null;
    if(parsed?.success) {
      if(parsed.data.components?.length) {
        return parsed.data.components.map(c=>typeof c==="string"?{id:c,code:componentLabels[c]??c}:c);
      }
      const compIds=[
        ...parsed.data.checks.map(c=>c.component).filter((c):c is string=>Boolean(c)),
        ...(parsed.data.shots??[]).map(s=>s.component).filter((c):c is string=>Boolean(c)),
      ];
      const unique=[...new Set(compIds)];
      if(unique.length>0 && !(unique.length===1 && unique[0]==="main")) {
        return unique.map(id=>({id,code:componentLabels[id]??id}));
      }
    }
    return [{id:"main",code:"Item"}];
  }
  const group=await one(db,"select * from inspection_groups where id=$1",[t.group_id]);
  const members=(await db.query<{id:string;code:string;location_code:string|null;declared_fields:Record<string,unknown>|null;is_reference?:boolean;seal_code?:string|null;assigned_modules?:string[]}>(
    `select w.id,w.code,sl.code location_code,e.declared_fields,false is_reference,null::text seal_code,spi.assigned_modules
     from group_members m
     join order_line_item_links a on a.id=m.assignment_id join warehouse_items w on w.id=a.item_id
     left join expected_items e on e.id=a.expected_item_id
     left join storage_locations sl on sl.id=w.location_id
     left join sampling_plan_items spi on spi.plan_version_id=$2 and spi.warehouse_item_id=w.id and spi.assignment_id=a.id
       and spi.selection_role in ('selected_for_inspection','replacement_in')
     where m.group_id=$1 order by w.code`,[t.group_id,t.sampling_plan_version_id ?? null])).rows;
  if(group.reference_id) {
    const r=await one<{id:string;code:string;location_code:string|null;declared_fields:Record<string,unknown>|null;seal_code:string|null}>(
      db,
      `select w.id,w.code,sl.code location_code,e.declared_fields,r.authorization_snapshot->>'seal_code' seal_code
       from reference_samples r join warehouse_items w on w.id=r.item_id
       left join storage_locations sl on sl.id=w.location_id
       left join order_line_item_links a on a.item_id=w.id and a.unlinked_at is null
       left join expected_items e on e.id=a.expected_item_id
       where r.id=$1`,[group.reference_id]);
    members.push({...r,is_reference:true});
  }
  return members;
}

async function assertTaskItemsOutsideQuarantine(db:DB,t:{group_id?:string|null;task_item_id?:string|null}) {
  const itemIds=t.group_id?(await components(db,t)).map(member=>member.id):t.task_item_id?[t.task_item_id]:[];
  await assertItemsOutsideQuarantine(db,itemIds,"TASK_UNAVAILABLE");
}

export type MissingCompletenessItem = {
  sample_id:string;
  component:string;
  kind:"measurement"|"photo"|"video"|"observation"|"order_photo"|"instruction_ack"|"exception";
  code:string;
  label:string;
  hint:string;
  label_zh?:string;
  hint_zh?:string;
};

export async function evaluateCompleteness(
  db:DB,
  t:{id?:string;group_id?:string|null;content?:unknown;line_attributes?:unknown;declared_fields?:unknown}&Record<string,any>
):Promise<{ok:boolean;missing:MissingCompletenessItem[]}> {
  await loadInstructionChecks(db,t);
  const template=executionTemplate(t);
  const fixedPointIds = new Set(t.commerce_cart_id ? purchasedMeasurement(t.line_attributes,t.commercial_snapshot)?.points.map(point => point.point_id) : []);
  const weighing = t.commerce_cart_id ? purchasedWeighing(t.line_attributes) : undefined;
  if (weighing) fixedPointIds.add(weighing.check.key);
  const visualChecks = new Map(assignedVisualInspections(t).flatMap(scope => scope.checks).map(check => [check.key, check]));
  const members=await components(db,t);
  const attrs:Record<string,unknown>={
    ...(typeof t.line_attributes==="object"&&t.line_attributes?t.line_attributes as Record<string,unknown>:{}),
    ...(typeof t.declared_fields==="object"&&t.declared_fields?t.declared_fields as Record<string,unknown>:{}),
  };
  const allResults=(await db.query<{
    id:string;item_key:string;component:string;attempt:number;status:string;
    typed_value:unknown;unit:string|null;reason:string|null;details:Record<string,unknown>|null;
    is_final:boolean;has_evidence:boolean;
  }>(`select r.*,
    exists(
      select 1 from media_assets m
      where m.status='ready'
        ${t.reinspection?`and m.task_id=r.task_id and m.result_id=r.id and m.uploaded_by=r.recorded_by
          and m.kind='shot' and m.component=r.component and m.point_code=r.item_key and ${reinspectionAttemptCurrent(true)}`:""}
        and (
        m.result_id=r.id
        or (m.task_id=r.task_id and coalesce(m.component,r.component)=r.component and m.point_code=r.item_key)
        or m.result_id in (
          select r2.id from inspection_results r2
          where r2.task_id=r.task_id and r2.item_key=r.item_key and r2.component=r.component
        )
      )
    ) has_evidence
    from inspection_results r where r.task_id=$1 ${t.reinspection?"and "+reinspectionAttemptCurrent():""}
    order by r.component,r.item_key,r.attempt`,[t.id])).rows;

  const readyShots=(await db.query<{id:string;component:string|null;shot_code:string|null}>(
    `select id,component,shot_code from media_assets where task_id=$1 and status='ready' and kind<>'commercial_photo' and shot_code is not null`,
    [t.id]
  )).rows;
  const specialKeys = new Set(taskSpecialChecks(t).map(check => check.key));
  const visualResultIds = allResults.filter(row => row.is_final && (visualChecks.has(row.item_key) || specialKeys.has(row.item_key))).map(row => row.id);
  const visualPhotoResultIds = new Set((await loadVisualPhotos(db, visualResultIds)).map(photo => photo.result_id));

  const missing:MissingCompletenessItem[]=[];
  if (t.commerce_cart_id && t.paid_at) {
    if (t.compiled_modules?.includes("M02") && frozenModuleCoverage(t.line_attributes,"M02") &&
      !purchasedMeasurement(t.line_attributes,t.commercial_snapshot)) {
      missing.push({sample_id:members[0]?.code ?? "main",component:"main",kind:"measurement",code:"M02",
        label_zh:"已付量测范围",hint_zh:"提交前须根据原订单恢复已购量测点位。",
        label:"Paid measurement scope",hint:"Recover the purchased point list from the original order before submission."});
    }
    if (t.compiled_modules?.includes("M10") && frozenModuleCoverage(t.line_attributes,"M10") && !assignedCommercialVideos(t).length) {
      missing.push({sample_id:members[0]?.code ?? "main",component:"main",kind:"video",code:"M10",
        label_zh:"已付录像范围",hint_zh:"提交前须根据原订单恢复已购录像分段要求。",
        label:"Paid video scope",hint:"Recover the purchased clip instructions from the original order before submission."});
    }
  }
  const photoSlots = assignedCommercialPhotos(t);
  const deliveredPhotos = photoSlots.length && t.id ? commercialPhotoEvidence(await loadCommercialPhotos(db,[t.id]), photoSlots) : [];
  for (const slot of photoSlots.filter(slot => !deliveredPhotos.some(photo => photo.code === slot.code))) {
    missing.push({ sample_id:members[0]?.code ?? "main", component:"main", kind:"photo", code:slot.code, label:slot.en,
      label_zh:slot.zh,hint_zh:`须归档已购专项照片的原件：${slot.zh}。`,
      hint:`Missing purchased original photo: ${slot.en}.` });
  }


  const videoSlots = assignedCommercialVideos(t);
  const deliveredVideo = videoSlots.length && t.id
    ? commercialVideoDeliveries(videoSlots,await loadCommercialVideoEvidence(db,[t.id])) : [];
  for (const slot of videoSlots.filter(slot => !deliveredVideo.some(clip => clip.code === slot.code))) {
    missing.push({sample_id:members[0]?.code ?? "main",component:"main",kind:"video",code:slot.code,
      label_zh:slot.demonstration,hint_zh:"须归档本段已核验的视频原件。",
      label:slot.demonstration,hint:"Archive a verified original for this purchased video clip."});
  }
  const groupedChecks = groupCheckModules(t);
  if (t.group_id) {
    for (const module of new Set(groupedChecks.values())) {
      const count = frozenModuleCoverage(t.line_attributes,module);
      if (!count) continue;
      if (members.filter(member=>groupCheckApplies(module,member)).length !== count) {
        missing.push({sample_id:members[0]?.code ?? "main",component:"main",kind:"exception",code:module,
          label_zh:"对比组加项分配",hint_zh:`实物分配数量须与已购 ${module} 数量一致。`,
          label:"Paid group allocation",hint:"The allocated physical samples must match this purchased module count."});
      }
    }
  }

  for(const member of members) {
    const sampleZh=t.reinspection && member.code===unverifiedReinspectionItem ? "待核实实物" : member.code;
    for(const c of template.checks) {
      if (t.group_id && !groupCheckApplies(groupedChecks.get(c.key),member)) continue;
      if(!t.group_id && c.component && c.component!==member.id) continue;
      const applicable=conditionMatches(c.applies_if,attrs) && conditionMatches(c.required_if,attrs);
      if(!applicable) continue;

      const attempts=allResults.filter(r=>r.component===member.id && r.item_key===c.key);
      const finalResult=attempts.find(r=>r.is_final);
      const itemKind=c.type==="number"?"measurement":"observation";
      const label_zh=c.zh||c.label;
      const visualCheck = visualChecks.get(c.key);
      const validVisualResult = !visualCheck || Boolean(finalResult?.status === "RECORDED" &&
        typeof finalResult.typed_value === "string" && finalResult.typed_value.trim() &&
        visualResultDetails(visualCheck, finalResult.details ?? {}).success);

      if(c.required && (!finalResult || !validVisualResult || (specialKeys.has(c.key) && finalResult.status !== "RECORDED") || finalResult.status==="BLOCKED" || (fixedPointIds.has(c.key) && finalResult.status !== "RECORDED"))) {
        missing.push({
          sample_id:member.code,
          component:member.id,
          kind:itemKind,
          code:c.key,
          label:c.label,
          label_zh, hint_zh:finalResult?.status==="BLOCKED"
            ?`须先解决 ${sampleZh} 的受阻检查项再提交。`
            :`请完成 ${sampleZh} 的这项检查。`,
          hint:finalResult?.status==="BLOCKED"
            ?`Blocked check ${c.label} (${member.code}) must be resolved before submission.`
            :`Complete ${c.label} for ${member.code}.`,
        });
        continue;
      }
      if(!finalResult) continue;

      if(c.type==="number" && finalResult.status==="RECORDED") {
        if(c.unit && finalResult.unit!==c.unit) {
          missing.push({
            sample_id:member.code,
            component:member.id,
            kind:"measurement",
            code:c.key,
            label:c.label,
            label_zh, hint_zh:`${sampleZh} 须使用 ${c.unit} 记录。`,
            hint:`Unit for ${c.label} (${member.code}) must be ${c.unit}.`,
          });
        }
        const recordedAttempts=attempts.filter(a=>a.status==="RECORDED" && typeof a.typed_value==="number");
        const threshold=checkThreshold(c,template.measurement_policy);
        if(template.measurement_policy && template.measurement_policy.attempts>=2 && recordedAttempts.length<2) {
          missing.push({
            sample_id:member.code,
            component:member.id,
            kind:"measurement",
            code:c.key,
            label:c.label,
            label_zh, hint_zh:`${sampleZh} 须至少记录 ${template.measurement_policy.attempts} 次实测。`,
            hint:`Record at least ${template.measurement_policy.attempts} measurement attempts for ${c.label} (${member.code}).`,
          });
        } else if(threshold!==undefined && recordedAttempts.length===2) {
          const diff=roundMetric(Math.abs(Number(recordedAttempts[0].typed_value)-Number(recordedAttempts[1].typed_value)));
          if(diff>threshold) {
            missing.push({
              sample_id:member.code,
              component:member.id,
              kind:"measurement",
              code:c.key,
              label:c.label,
              label_zh, hint_zh:`${sampleZh} 两次实测相差 ${diff}${c.unit??""}，超过阈值 ${threshold}${c.unit??""}，须进行第三次实测。`,
              hint:`Two attempts for ${c.label} (${member.code}) differ by ${diff}${c.unit??""} (> ${threshold}${c.unit??""}); a 3rd attempt is required.`,
            });
          }
        } else if(threshold!==undefined && recordedAttempts.length>=3) {
          const [a1,a2,a3]=recordedAttempts;
          const d12=roundMetric(Math.abs(Number(a1.typed_value)-Number(a2.typed_value)));
          const d13=roundMetric(Math.abs(Number(a1.typed_value)-Number(a3.typed_value)));
          const d23=roundMetric(Math.abs(Number(a2.typed_value)-Number(a3.typed_value)));
          const minDiff=Math.min(d12,d13,d23);
          const note=finalResult.reason?.trim() || (typeof finalResult.details?.note==="string"?finalResult.details.note.trim():"");
          if(minDiff>threshold && !note) {
            missing.push({
              sample_id:member.code,
              component:member.id,
              kind:"measurement",
              code:c.key,
              label:c.label,
              label_zh, hint_zh:`${sampleZh} 三次实测两两相差均超过 ${threshold}${c.unit??""}，须说明测量存疑原因。`,
              hint:`All 3 attempts for ${c.label} (${member.code}) exceed threshold ${threshold}${c.unit??""}; an uncertain measurement note is required.`,
            });
          }
        }
      }

      if(finalResult.status==="OBSERVED_ISSUE") {
        if(!finalResult.has_evidence) {
          missing.push({
            sample_id:member.code,
            component:member.id,
            kind:"photo",
            code:c.key,
            label:c.label,
            label_zh, hint_zh:`请附上 ${sampleZh} 的异常实拍证据。`,
            hint:`Attach evidence photo for observed issue on ${c.label} (${member.code}).`,
          });
        }
        const note=finalResult.reason?.trim() || (typeof finalResult.details?.note==="string"?finalResult.details.note.trim():"");
        if(!note) {
          missing.push({
            sample_id:member.code,
            component:member.id,
            kind:"observation",
            code:c.key,
            label:c.label,
            label_zh, hint_zh:`请描述在 ${sampleZh} 上观察到的异常。`,
            hint:`Describe the observed issue for ${c.label} (${member.code}).`,
          });
        }
      } else if(c.evidence && finalResult.status==="RECORDED" &&
        !(visualCheck || specialKeys.has(c.key) ? visualPhotoResultIds.has(finalResult.id) : finalResult.has_evidence)) {
        missing.push({
          sample_id:member.code,
          component:member.id,
          kind:"photo",
          code:c.key,
          label:c.label,
          label_zh, hint_zh:`请附上 ${sampleZh} 的必需证据照片。`,
          hint:`Attach required evidence photo for ${c.label} (${member.code}).`,
        });
      }
    }

    for(const shot of template.shots??[]) {
      if(!t.group_id && shot.component && shot.component!==member.id) continue;
      const required=shot.required && conditionMatches(shot.required_if,attrs);
      if(!required) continue;
      const hasShot=readyShots.some(s=>s.shot_code===shot.code && (s.component??"main")===member.id);
      if(!hasShot) {
        missing.push({
          sample_id:member.code,
          component:member.id,
          kind:"photo",
          code:shot.code,
          label:shot.name,
          label_zh:shot.zh||shot.name,hint_zh:`请补拍 ${sampleZh} 的必拍视角 ${shot.code}。`,
          hint:`Missing required shot ${shot.name} (${shot.code}) for ${member.code}.`,
        });
      }
    }
  }

  if(t.group_id && template.order_shots?.length) {
    for(const code of template.order_shots) {
      const hasOrderShot=readyShots.some(s=>s.shot_code===code && ["group","order","main",null].includes(s.component));
      if(!hasOrderShot) {
        missing.push({
          sample_id:"group",
          component:"group",
          kind:"order_photo",
          code,
          label:code,
          label_zh:code,hint_zh:`请补拍对比组合照 ${code}。`,
          hint:`Missing comparison group shot ${code}.`,
        });
      }
    }
  }

  if(t.id) {
    const unackBindings=(await db.query<{instruction_public_no:string}>(
      `select i.public_no as instruction_public_no
       from order_instruction_task_bindings b
       join order_inspection_instructions i on i.id=b.instruction_id
       where b.task_id=$1 and b.acknowledged_at is null
       order by b.applied_at asc`,
      [t.id]
    )).rows;
    for(const ub of unackBindings) {
      missing.push({
        sample_id:"task",
        component:"main",
        kind:"instruction_ack",
        code:ub.instruction_public_no,
        label:`Acknowledge ${ub.instruction_public_no}`,
        label_zh:`追加指令 ${ub.instruction_public_no}`,hint_zh:"提交本任务前请确认已读。",
        hint:`Confirm you have read applied instruction ${ub.instruction_public_no} before submitting this task.`,
      });
    }

    const openBlockExceptions=(await db.query<{exception_type:string;note_zh:string}>(
      `select exception_type,note_zh
       from inspection_task_exceptions
       where task_id=$1
         and status in ('open','escalated')
         and exception_type in ('uninspectable','tool_calibration_issue','destructive_test_blocked')
       order by reported_at asc`,
      [t.id]
    )).rows;
    for(const ex of openBlockExceptions) {
      missing.push({
        sample_id:"task",
        component:"main",
        kind:"exception",
        code:ex.exception_type,
        label:ex.exception_type,
        label_zh:"阻断异常",hint_zh:`请先解决阻断异常：${ex.note_zh}`,
        hint:`Resolve blocking workbench exception (${ex.exception_type}): ${ex.note_zh}`,
      });
    }

    if(t.group_id) {
      const compAssess=(await db.query<{comparability_status:string;incomparability_reason:string|null}>(
        `select comparability_status,incomparability_reason from comparison_assessments where task_id=$1`,
        [t.id]
      )).rows[0];
      if(compAssess?.comparability_status==="incomparable_blocked") {
        missing.push({
          sample_id:"task",
          component:"main",
          kind:"exception",
          code:"incomparable_blocked",
          label:"incomparable_blocked",
          label_zh:"对比组不可比",hint_zh:compAssess.incomparability_reason||"当前对比组已标记为不可比，不能提交。",
          hint:compAssess.incomparability_reason||"Comparison group is marked incomparable and blocked from submission.",
        });
      }
    }
  }

  return {ok:missing.length===0,missing};
}

export async function checkTaskCompleteness(db:DB,actor:Actor,id:string) {
  role(actor,"inspector","reviewer","warehouse_admin","super_admin","support");
  const warehouses=await resolveScopedWarehouses(db,actor);
  const t=await one(db,`select t.id,t.order_line_id,t.revision,t.group_id,t.template_version_id,t.active_instruction_ids,t.compiled_modules,t.functional_test_groups,t.carton_package_id,carton.code carton_code,v.content,t.sampling_plan_version_id,o.commerce_cart_id,o.commercial_snapshot,o.paid_at,
    l.attributes line_attributes,e.declared_fields,
    task_scope.warehouse_id task_warehouse_id,${inspectionWarehouseAllowed("$2")} warehouse_allowed
    from inspection_tasks t join template_versions v on v.id=t.template_version_id
    join order_lines l on l.id=t.order_line_id join orders o on o.id=l.order_id
    left join order_line_item_links a on a.id=t.assignment_id
    left join warehouse_items w on w.id=a.item_id
    left join packages carton on carton.id=t.carton_package_id
    left join packages pkg on pkg.id=w.package_id
    ${inspectionWarehouseJoin()}
    left join storage_locations sl on sl.id=w.location_id
    left join expected_items e on e.id=a.expected_item_id
    where t.id=$1`,[id,warehouses]);
  guard(t.warehouse_allowed,"WAREHOUSE_SCOPE_DENIED","This task is unavailable in the current warehouse scope.",403);
  await hydratePaidTask(db,t);
  await hydrateReinspection(db,t);
  if(t.reinspection) role(actor,"inspector","reviewer","warehouse_admin","super_admin");
  const res=await evaluateCompleteness(db,t);
  return {task_id:t.id,revision:t.revision,...res};
}

export async function findInspectionTaskByScan(db:DB,actor:Actor,input:{code:string;order_id?:string|null}) {
  role(actor,"inspector","reviewer","warehouse_admin","super_admin");
  const normalized=input.code.trim().toUpperCase();
  const itemId=sampleCodePattern.test(normalized)?(await resolveSampleCode(db,normalized))?.id:null;
  const row=(await db.query<{
    task_id:string;state:string;revision:number;order_id:string;public_no:string;item_code:string|null;carton_package_id:string|null;warehouse_id:string|null;
  }>(`select t.id task_id,t.state,t.revision,o.id order_id,o.public_no,coalesce(w.code,carton.code) item_code,t.carton_package_id,t.warehouse_id
    from inspection_tasks t
    join order_lines l on l.id=t.order_line_id
    join orders o on o.id=l.order_id
    left join order_line_item_links a on a.id=t.assignment_id
    left join warehouse_items w on w.id=a.item_id
    left join packages carton on carton.id=t.carton_package_id
    left join dispatch_work_items dwi on dwi.inspection_task_id=t.id
    left join compiled_task_batches ctb on ctb.id=t.compiled_batch_id and ctb.org_id=o.org_id
    ${inspectionWarehouseJoin()}
    where t.state<>'VOID' and ${inspectionWarehouseAllowed("$4")}
      and ($2::uuid is null or o.id=$2)
      and (
        w.id=$3
        or upper(carton.code)=$1
        or (t.carton_package_id is null and replace(upper(o.public_no),'-','')=replace($1,'-',''))
        or exists(
          select 1 from group_members gm
          join order_line_item_links ga on ga.id=gm.assignment_id
          where gm.group_id=t.group_id and ga.item_id=$3
        )
      )
    order by case when t.state='IN_PROGRESS' and t.assignee_id=$5 then 0
      when t.state='READY' and (coalesce(t.assignee_id,dwi.current_assignee_id) is null or coalesce(t.assignee_id,dwi.current_assignee_id)=$5) then 1
      when t.state='IN_PROGRESS' then 2 when t.state='READY' then 3 else 4 end,
      ${queueDeadlineSql} asc nulls last,t.id limit 1`,
    [normalized,input.order_id??null,itemId??null,await resolveScopedWarehouses(db,actor),actor.id])).rows[0];
  guard(row,"NOT_FOUND","No matching inspection task found for this code.",404);
  return row;
}

export async function taskDetail(db:DB,actor:Actor,id:string) {
  role(actor,"inspector","reviewer","warehouse_admin","super_admin","support");
  const warehouses=await resolveScopedWarehouses(db,actor);
  const t=await one(db,`select t.id,t.state,t.revision,t.order_line_id,t.assignee_id,u.display_name assignee_name,t.group_id,t.template_version_id,t.measurement_template_version_id,
    t.warehouse_id,t.workstation_id,
    t.instruction_generation,t.applied_measurement_spec_version_id,t.active_instruction_ids,t.compiled_modules,t.functional_test_groups,t.sampling_plan_version_id,
    t.carton_package_id,carton.code carton_code,t.active_camera_preset_code,t.workbench_autosave_at,t.last_sync_client_seq,v.content,
    v.version template_version,parsed_key.key template_key,
    o.org_id,o.public_no,o.id order_id,o.revision order_revision,o.state order_state,${queueStateSql},o.samples_ready_at,o.customer_notes,o.commerce_cart_id,o.commercial_snapshot,o.paid_at,
    crp.receiving_code,l.options line_options,l.attributes line_attributes,e.id expected_item_id,e.declared_fields,e.position expected_position,
    w.id item_id,coalesce(w.code,carton.code) item_code,w.service_group_id item_service_group_id,w.actual_attributes,sl.code location_code,coalesce(pkg.code,carton.code) package_code,
    task_scope.warehouse_id task_warehouse_id,${inspectionWarehouseAllowed("$2")} warehouse_allowed,
    st.code service,so.title service_title,cat.labels category_labels,
    case when o.state='inspecting' then (select ae.after->>'reason' from reports r
      join report_versions rv on rv.report_id=r.id and rv.state='draft'
      join audit_events ae on ae.entity_id=rv.id and ae.entity_type='report_versions' and ae.action='return_report'
      where r.order_id=o.id order by rv.version desc limit 1) end review_feedback
    from inspection_tasks t join template_versions v on v.id=t.template_version_id join order_lines l on l.id=t.order_line_id
    cross join lateral (select v.content->>'key' as key) parsed_key
    join service_offers so on so.id=l.offer_id join service_types st on st.id=so.service_type_id
    join categories cat on cat.id=l.category_id
    join orders o on o.id=l.order_id
    left join dispatch_work_items dwi on dwi.inspection_task_id=t.id
    left join compiled_task_batches ctb on ctb.id=t.compiled_batch_id and ctb.org_id=o.org_id
    left join users u on u.id=coalesce(t.assignee_id,dwi.current_assignee_id)
    left join customer_receiving_profiles crp on crp.org_id=o.org_id
    left join order_line_item_links a on a.id=t.assignment_id
    left join expected_items e on e.id=a.expected_item_id
    left join warehouse_items w on w.id=a.item_id
    left join packages carton on carton.id=t.carton_package_id
    left join packages pkg on pkg.id=w.package_id
    ${inspectionWarehouseJoin()}
    left join storage_locations sl on sl.id=w.location_id
    where t.id=$1`,[id,warehouses]);
  guard(t.warehouse_allowed,"WAREHOUSE_SCOPE_DENIED","This task is unavailable in the current warehouse scope.",403);
  await hydratePaidTask(db,t);
  await hydrateReinspection(db,t);
  if(t.reinspection) role(actor,"inspector","reviewer","warehouse_admin","super_admin");
  const siblingTasks=(await db.query(`select t2.id,t2.state,t2.revision,t2.assignee_id,u2.display_name assignee_name,t2.group_id,l2.id order_line_id,
    so2.title service_title,w2.id item_id,coalesce(w2.code,carton2.code) item_code,w2.actual_attributes,sl2.code location_code,coalesce(pkg2.code,carton2.code) package_code,
    e2.position,e2.declared_fields,
    cc.case_code reinspection_code,rt.source_task_id reinspection_origin,
    (t2.reinspection_case_id is not null and cc.id is null) unverified_reinspection,
    (select count(distinct (r.item_key,r.component))::int from inspection_results r
      where r.task_id=t2.id and (t2.reinspection_case_id is null or (r.is_final and ${reinspectionAttemptCurrent()}))) done_count,
    (select count(*)::int from inspection_results ir where ir.task_id=t2.id and ir.attempt=(
      select max(ir2.attempt) from inspection_results ir2 where ir2.task_id=t2.id and ir2.item_key=ir.item_key and ir2.component=ir.component
    ) and (ir.status='OBSERVED_ISSUE' or coalesce(ir.details->>'severity','') in ('material_issue','attention','uncertain'))) issue_count,
    (select count(*)::int from order_instruction_task_bindings b2 where b2.task_id=t2.id) applied_instruction_count,
    (select count(*)::int from order_instruction_task_bindings b2 where b2.task_id=t2.id and b2.acknowledged_at is null) unack_instruction_count
    from inspection_tasks t2 join order_lines l2 on l2.id=t2.order_line_id
    join service_offers so2 on so2.id=l2.offer_id
    left join users u2 on u2.id=t2.assignee_id
    left join order_line_item_links a2 on a2.id=t2.assignment_id
    left join warehouse_items w2 on w2.id=a2.item_id
    left join report_reinspection_tasks rt on rt.task_id=t2.id and rt.correction_case_id=t2.reinspection_case_id
      and rt.source_assignment_id=a2.id and rt.warehouse_item_id=w2.id
      and a2.org_id=l2.org_id and a2.order_line_id=l2.id and w2.org_id=l2.org_id
      and exists(select 1 from inspection_tasks source where source.id=rt.source_task_id
        and source.order_line_id=l2.id and source.warehouse_id=t2.warehouse_id and source.reinspection_case_id is null
        and (source.assignment_id=a2.id or exists (select 1 from group_members gm
          where gm.assignment_id=a2.id and gm.order_line_id=l2.id and gm.group_id=source.group_id)))
    left join report_correction_cases cc on cc.id=rt.correction_case_id and cc.order_id=l2.order_id and cc.org_id=l2.org_id
      and exists(select 1 from report_business_reports b where b.id=cc.business_report_id and b.org_id=cc.org_id
        and b.order_id=cc.order_id and b.order_line_id=l2.id)
    left join storage_locations sl2 on sl2.id=w2.location_id
    left join packages pkg2 on pkg2.id=w2.package_id
    left join packages carton2 on carton2.id=t2.carton_package_id
    left join expected_items e2 on e2.id=a2.expected_item_id
    ${inspectionWarehouseJoin("t2")}
    where l2.order_id=$1 and t2.state<>'VOID' and ${inspectionWarehouseAllowed("$2")}
      and (t2.reinspection_case_id is null or $3::boolean)
    order by l2.id,e2.position nulls last,w2.code nulls last,t2.id`,[t.order_id,warehouses,
      actor.roles.some(r=>["inspector","reviewer","warehouse_admin","super_admin"].includes(r))])).rows;
  // An original inspection and each later case remain distinct, even when
  // both use the same physical label and have the same number of results.
  const origins=new Map<string,Set<string>>();
  for(const row of siblingTasks) {
    if(row.unverified_reinspection) {
      row.item_code=null;
      row.location_code=null;
      row.declared_fields=null;
    } else delete row.unverified_reinspection;
    if(row.reinspection_code && row.reinspection_origin && row.item_id && row.item_code) {
      const codes=origins.get(row.reinspection_origin)??new Set<string>();
      codes.add(row.item_code);
      origins.set(row.reinspection_origin,codes);
    }
    delete row.reinspection_origin;
  }
  for(const row of siblingTasks) {
    const codes=origins.get(row.id);
    if(!row.reinspection_code && codes) {
      row.original_inspection=true;
      if(row.group_id) row.reinspection_item_codes=[...codes].sort();
    }
  }
  const tolerances=extractTolerances(t.line_options,t.line_attributes);
  const shots=(await db.query(`select id,component,shot_code,point_code,result_id,sha256,created_at
    from media_assets where task_id=$1 and status='ready' and kind<>'commercial_photo' and (shot_code is not null or point_code is not null)
    order by created_at,id`,[id])).rows;
  const stepTimings=(await db.query(`select id,step_code,operator_id,started_at,ended_at,seconds
    from step_timings where order_id=$1 order by started_at desc,id desc limit 50`,[t.order_id])).rows;
  const laborTimeEvents=(await db.query(`select id,activity_code,time_bucket,operator_id,source_kind,started_at,ended_at,effective_seconds,status
    from labor_time_events where inspection_task_id=$1 order by started_at desc,id desc limit 50`,[id])).rows;
  const completeness=await evaluateCompleteness(db,t);
  const parsedTpl=executionTemplate(t);
  const attrs:Record<string,unknown>={
    ...(typeof t.line_attributes==="object"&&t.line_attributes?t.line_attributes as Record<string,unknown>:{}),
    ...(typeof t.declared_fields==="object"&&t.declared_fields?t.declared_fields as Record<string,unknown>:{}),
  };
  const filteredContent={
    ...parsedTpl,
    checks:parsedTpl.checks.filter(c=>conditionMatches(c.applies_if,attrs) && conditionMatches(c.required_if,attrs)),
    shots:(parsedTpl.shots??[]).filter(s=>conditionMatches(s.required_if,attrs)),
  };
  const lineAttr=(typeof t.line_attributes==="object"&&t.line_attributes?t.line_attributes:{}) as Record<string,unknown>;
  const itemDecl=(typeof t.declared_fields==="object"&&t.declared_fields?t.declared_fields:{}) as Record<string,unknown>;
  const seenAttIds=new Set<string>();
  const referenceAttachments:Array<{id:string;purpose:string;name:string|null;source:"item"|"line"|"instruction"}>=[];
  const pushAttachments=(rawIds:unknown,purposeRaw:unknown,nameRaw:unknown,source:"item"|"line"|"instruction")=>{
    if(!Array.isArray(rawIds)) return;
    const purpose=typeof purposeRaw==="string"&&["reference_photo","size_chart","attachment"].includes(purposeRaw)?purposeRaw:"reference_photo";
    const name=typeof nameRaw==="string"&&nameRaw.trim()?nameRaw.trim():null;
    for(const entry of rawIds) {
      const attId=typeof entry==="string"?entry.trim():typeof entry==="object"&&entry&&"id" in entry?String((entry as Record<string,unknown>).id??"").trim():"";
      if(!attId || seenAttIds.has(attId)) continue;
      seenAttIds.add(attId);
      const entryObj=(typeof entry==="object"&&entry?entry:{}) as Record<string,unknown>;
      referenceAttachments.push({
        id:attId,
        purpose:typeof entryObj.purpose==="string"?entryObj.purpose:purpose,
        name:typeof entryObj.name==="string"?entryObj.name:name,
        source,
      });
    }
  };
  pushAttachments(itemDecl.attachment_ids,itemDecl.attachment_purpose,itemDecl.attachment_name,"item");
  pushAttachments(lineAttr.attachment_ids,lineAttr.attachment_purpose,lineAttr.attachment_name,"line");
  if(Array.isArray(lineAttr.expected_lines)) {
    const matchedEl=lineAttr.expected_lines.find((el:unknown)=>Boolean(el&&typeof el==="object"&&(
      (itemDecl.expected_line_id && String((el as Record<string,unknown>).id)===String(itemDecl.expected_line_id))
      || (itemDecl.sku_code && String((el as Record<string,unknown>).sku_code??"")===String(itemDecl.sku_code))
    ))) as Record<string,unknown>|undefined;
    if(matchedEl) pushAttachments(matchedEl.attachment_ids??matchedEl.evidence_ids,matchedEl.attachment_purpose,matchedEl.attachment_name,"item");
  }
  const appliedInstructions=(await db.query<Record<string,unknown>>(`select b.id as binding_id,b.instruction_id,b.source_version,b.approved_version,
    b.task_revision_before,b.task_revision_after,b.binding_mode,b.requires_retest_attempt,b.retest_responsibility,
    b.published_report_version_id,b.obligation_id,b.paid_payment_id,b.approved_scope_snapshot,
    b.original_locale,b.original_text,b.staff_translation_locale,b.staff_translation_text,
    b.staff_translation_source,b.staff_translation_confirmed_at,b.measurement_spec_version_id,
    b.attachment_media_ids,b.applied_by,au.display_name as applied_by_name,b.applied_at,
    b.acknowledged_by,ku.display_name as acknowledged_by_name,b.acknowledged_at,b.acknowledged_task_revision,
    i.public_no as instruction_public_no,i.category,i.status as instruction_status,i.initiated_by_side,
    i.spec_diff_summary,i.objective_measurement_only,i.destructive_test_risk,
    i.assessment_note_en,i.assessment_note_zh
    from order_instruction_task_bindings b
    join order_inspection_instructions i on i.id=b.instruction_id
    left join users au on au.id=b.applied_by
    left join users ku on ku.id=b.acknowledged_by
    where b.task_id=$1
    order by b.applied_at desc,b.id desc`,[id])).rows;
  for(const ai of appliedInstructions) {
    pushAttachments(ai.attachment_media_ids,"attachment",String(ai.instruction_public_no??"Instruction attachment"),"instruction");
  }
  const pendingApprovedRows=(await db.query<Record<string,unknown> & InstructionScope>(`select i.id,i.public_no,i.category,i.target_scope_type,
    i.service_group_id,i.order_line_id,i.expected_item_id,i.target_sku_ref,i.target_module_code,
    i.original_locale,i.original_text,i.staff_translation_locale,i.staff_translation_text,
    i.version,i.revision,i.approved_at,i.retest_required,i.post_publish_revision_required
    from order_inspection_instructions i
    where i.order_id=$1 and i.status='approved'
      and (i.order_line_id is null or i.order_line_id=$2)
      and not exists(select 1 from order_instruction_task_bindings b where b.instruction_id=i.id and b.task_id=$3)
    order by i.approved_at desc nulls last,i.created_at desc`,[t.order_id,t.order_line_id,id])).rows;
  const taskActualAttr=(typeof t.actual_attributes==="object"&&t.actual_attributes?t.actual_attributes:{}) as Record<string,unknown>;
  const taskLineOpts=(typeof t.line_options==="object"&&t.line_options?t.line_options:{}) as Record<string,unknown>;
  const taskLineServiceGroupId=typeof taskLineOpts.service_group_id==="string"?taskLineOpts.service_group_id:null;
  const taskItemServiceGroupId=t.item_service_group_id?String(t.item_service_group_id):null;
  const taskSkuNorms=new Set([
    String(taskActualAttr.sku_code??"").trim().toUpperCase(),
    String(itemDecl.sku_code??"").trim().toUpperCase(),
    String(attrs.sku_code??"").trim().toUpperCase(),
  ].filter(Boolean));
  const scopedTask = pendingApprovedRows.length ? (await loadScopedOrderTasks(db, t.order_id, false, id))[0] : null;
  const pendingApprovedInstructions = scopedTask
    ? pendingApprovedRows.filter(row => taskMatchesInstructionScope(scopedTask, row)) : [];
  const purchaseEvidences=Array.isArray(lineAttr.purchase_evidences)?lineAttr.purchase_evidences:[];
  const productUrl=(typeof itemDecl.product_url==="string"&&itemDecl.product_url.trim())
    ||(typeof lineAttr.product_url==="string"&&lineAttr.product_url.trim())
    ||null;
  const toleranceMode=Object.keys(tolerances).length>0?"custom":"record_only";
  const lineOptObj=(typeof t.line_options==="object"&&t.line_options?t.line_options:{}) as Record<string,unknown>;
  const ptCode=typeof attrs.product_type_code==="string"&&attrs.product_type_code.trim()
    ? attrs.product_type_code.trim()
    : typeof lineOptObj.product_type_code==="string"&&lineOptObj.product_type_code.trim()
      ? lineOptObj.product_type_code.trim()
      : null;
  let knowledgeBlueprint:Record<string,unknown>|null=null;
  if(ptCode && !t.carton_package_id) {
    try {
      const selMods=Array.isArray(lineOptObj.selected_module_codes)?lineOptObj.selected_module_codes.map(String):[];
      knowledgeBlueprint=await compileKnowledgeTaskBlueprint(db,{
        product_type_code:ptCode,
        selected_module_codes:selMods,
        customer_authorized_destructive:lineOptObj.customer_authorized_destructive===true,
      });
    } catch {
      knowledgeBlueprint=null;
    }
  }
  const measurementScope = t.commerce_cart_id ? purchasedMeasurement(t.line_attributes,t.commercial_snapshot) : undefined;
  const assignedMeasurement = taskHasDimensionalChecks(t);
  const frozenMeasVersionId=measurementScope?.template_version_id ?? (typeof t.measurement_template_version_id==="string"&&t.measurement_template_version_id.trim()
    ? t.measurement_template_version_id.trim()
    : null);
  let measurementDiagram:Record<string,unknown>|null=null;
  if(assignedMeasurement && (ptCode || frozenMeasVersionId)) {
    const resolved=await resolvePublishedMeasurementForProductType(db,ptCode ?? "",frozenMeasVersionId);
    const selectedIds = new Set(measurementScope?.points.map(point => point.point_id));
    measurementDiagram=resolved ? {
      ...resolved,
      ...(measurementScope ? { points: resolved.points.filter(point => selectedIds.has(point.point_id))
        .map(point => ({ ...point, check_item_code: point.point_id })) } : {}),
    } : null;
  }
  const specCandidateIds=[
    typeof t.applied_measurement_spec_version_id==="string"?t.applied_measurement_spec_version_id.trim():"",
    typeof itemDecl.measurement_spec_version_id==="string"?itemDecl.measurement_spec_version_id.trim():"",
    typeof lineAttr.measurement_spec_version_id==="string"?lineAttr.measurement_spec_version_id.trim():"",
    typeof lineOptObj.measurement_spec_version_id==="string"?lineOptObj.measurement_spec_version_id.trim():"",
  ].filter(Boolean);
  if(!t.carton_package_id && specCandidateIds.length===0 && (taskItemServiceGroupId || taskLineServiceGroupId)) {
    const sgRes=await db.query<{active_measurement_spec_version_id:string|null}>(
      `select active_measurement_spec_version_id from commerce_service_groups where id=$1 and org_id=$2`,
      [taskItemServiceGroupId ?? taskLineServiceGroupId,t.org_id],
    );
    if(sgRes.rows[0]?.active_measurement_spec_version_id) {
      specCandidateIds.push(sgRes.rows[0].active_measurement_spec_version_id);
    }
  }
  const itemSizeLabelRaw=taskActualAttr.size_label ?? taskActualAttr.size ?? itemDecl.size_label ?? itemDecl.size ?? null;
  const itemSizeLabel=typeof itemSizeLabelRaw==="string"&&itemSizeLabelRaw.trim()?itemSizeLabelRaw.trim():null;
  let resolvedSpec:Record<string,unknown>|null=null;
  if(!t.carton_package_id && specCandidateIds.length>0) {
    const specRow=(await db.query<Record<string,unknown>>(
      `select id,spec_code,version_no,title,status,source_kind,evaluation_mode,unit,measurement_basis,
        body_size_conversion_confirmed,stretch_state,tolerance_source,suggested_tolerance_confirmed,rows,confirmed_at
       from measurement_spec_versions
       where id=$1::uuid and org_id=$2 and status in ('confirmed','superseded')`,
      [specCandidateIds[0],t.org_id],
    )).rows[0];
    if(specRow) {
      const allRows=Array.isArray(specRow.rows)?(specRow.rows as Array<Record<string,unknown>>):[];
      let filteredRows=allRows;
      let specMismatchReason:string|null=null;
      const hasSizeScopedRows=allRows.some(r=>String(r.size_label??"").trim().length>0);
      if(itemSizeLabel && hasSizeScopedRows) {
        filteredRows=allRows.filter(r=>{
          const rowSize=String(r.size_label??"").trim();
          return !rowSize || rowSize.toLowerCase()===itemSizeLabel.toLowerCase();
        });
        if(filteredRows.length===0) specMismatchReason="size_not_found_in_spec";
      }
      const hasSkuScopedRows=filteredRows.some(r=>typeof r.sku_ref==="string"&&r.sku_ref.trim().length>0);
      if(taskSkuNorms.size>0 && hasSkuScopedRows) {
        filteredRows=filteredRows.filter(r=>{
          const ref=typeof r.sku_ref==="string"?r.sku_ref.trim().toUpperCase():"";
          return !ref || taskSkuNorms.has(ref);
        });
        if(!specMismatchReason && filteredRows.length===0) specMismatchReason="sku_not_found_in_spec";
      }
      resolvedSpec={
        ...specRow,
        item_size_label:itemSizeLabel,
        spec_mismatch_reason:specMismatchReason,
        rows:filteredRows,
        all_rows_count:allRows.length,
      };
    }
  }
  const taskComponents=await components(db,t);
  const primaryComponent=taskComponents.find(c=>c.id==="main")?.id
    ?? taskComponents.find(c=>!(c as Record<string,unknown>).is_reference)?.id
    ?? taskComponents[0]?.id
    ?? "main";
  const resultsRows=(await db.query<Record<string,unknown>>(
    `select r.*,${t.reinspection?reinspectionAttemptCurrent()+" as current_round,":""}
       array(select m.id from media_assets m where m.result_id=r.id order by m.id) evidence_ids
     from inspection_results r where r.task_id=$1 order by r.item_key,r.component,r.attempt`,
    [id],
  )).rows;
  const latestResultsByCompAndKey=new Map<string,Record<string,unknown>>();
  for(const r of resultsRows) {
    // Historical final flags and photos remain available for the audit view.
    if(r.current_round===false) continue;
    const compKey=`${String(r.component??"main")}::${String(r.item_key??"")}`;
    const prev=latestResultsByCompAndKey.get(compKey);
    if(!prev) {
      latestResultsByCompAndKey.set(compKey,r);
    } else if(Boolean(r.is_final) && !Boolean(prev.is_final)) {
      latestResultsByCompAndKey.set(compKey,r);
    } else if(Boolean(r.is_final)===Boolean(prev.is_final) && Number(r.attempt??0)>=Number(prev.attempt??0)) {
      latestResultsByCompAndKey.set(compKey,r);
    }
  }
  const pointMediaCount=new Map<string,number>();
  for(const s of shots) {
    if(t.reinspection) continue; // Count only the current attempt’s bound evidence below.
    const sComp=typeof s.component==="string"&&s.component.trim()?s.component.trim():"main";
    if(sComp!==primaryComponent) continue;
    const pc=typeof s.point_code==="string"?s.point_code.trim():"";
    if(pc) pointMediaCount.set(pc,(pointMediaCount.get(pc)??0)+1);
  }
  const specRowsList=Array.isArray(resolvedSpec?.rows)?(resolvedSpec!.rows as Array<Record<string,unknown>>):[];
  const specEvaluationMode=resolvedSpec?String(resolvedSpec.evaluation_mode??"spec_with_tolerance"):toleranceMode==="custom"?"spec_with_tolerance":"record_actual_only";
  const specByPoint=new Map<string,Record<string,unknown>>();
  for(const sr of specRowsList) {
    const pc=String(sr.point_code??"").trim();
    if(pc && !specByPoint.has(pc)) specByPoint.set(pc,sr);
  }
  const rawDiagramPoints=Array.isArray(measurementDiagram?.points)?(measurementDiagram!.points as Array<Record<string,unknown>>):[];
  const seenPointCodes=new Set<string>();
  const pointsState:Array<Record<string,unknown>>=[];
  const buildPointState=(pt:Record<string,unknown>,fromSpec?:Record<string,unknown>)=>{
    const pointId=String(pt.point_id??fromSpec?.point_code??"").trim();
    if(!pointId || seenPointCodes.has(pointId)) return;
    seenPointCodes.add(pointId);
    const checkKey=typeof pt.check_item_code==="string"&&pt.check_item_code.trim()?pt.check_item_code.trim():pointId;
    const specMatch=fromSpec ?? specByPoint.get(pointId) ?? specByPoint.get(checkKey);
    const legacyTol=tolerances.find(tl=>tl.point_code===checkKey || tl.point_code===pointId);
    const recordUnit = String(pt.unit ?? "cm");
    const specUnit = String(specMatch?.unit ?? resolvedSpec?.unit ?? recordUnit);
    const convertSpec = (value: number, fromUnit = specUnit) => measurementScope
      ? convertMeasurementUnit(value, fromUnit, recordUnit) : value;
    const legacyMin = legacyTol?.min === undefined ? undefined : convertSpec(legacyTol.min, legacyTol.unit ?? recordUnit);
    const legacyMax = legacyTol?.max === undefined ? undefined : convertSpec(legacyTol.max, legacyTol.unit ?? recordUnit);
    const targetValue=specEvaluationMode==="record_actual_only"
      ? null
      : typeof specMatch?.target_value==="number"
        ? convertSpec(specMatch.target_value)
        : legacyMin!==undefined&&legacyMax!==undefined
          ? roundMetric((legacyMin+legacyMax)/2)
          : null;
    const tolPlus=specEvaluationMode==="record_actual_only"
      ? null
      : typeof specMatch?.tolerance_plus==="number"
        ? convertSpec(specMatch.tolerance_plus)
        : legacyMax!==undefined&&targetValue!==null
          ? roundMetric(legacyMax-targetValue)
          : typeof pt.default_tolerance_plus==="number"&&targetValue!==null
            ? Number(pt.default_tolerance_plus)
            : null;
    const tolMinus=specEvaluationMode==="record_actual_only"
      ? null
      : typeof specMatch?.tolerance_minus==="number"
        ? convertSpec(specMatch.tolerance_minus)
        : legacyMin!==undefined&&targetValue!==null
          ? roundMetric(targetValue-legacyMin)
          : typeof pt.default_tolerance_minus==="number"&&targetValue!==null
            ? Number(pt.default_tolerance_minus)
            : null;
    const minVal=targetValue!==null&&tolMinus!==null?roundMetric(targetValue-tolMinus):legacyMin??null;
    const maxVal=targetValue!==null&&tolPlus!==null?roundMetric(targetValue+tolPlus):legacyMax??null;
    const component=t.reinspection?String(pt.component??primaryComponent):primaryComponent;
    const resRow=t.reinspection?latestResultsByCompAndKey.get(`${component}::${checkKey}`):
      latestResultsByCompAndKey.get(`${primaryComponent}::${checkKey}`)
      ?? latestResultsByCompAndKey.get(`${primaryComponent}::${pointId}`)
      ?? latestResultsByCompAndKey.get(`${primaryComponent}::meas_${pointId}`);
    const actualVal=resRow&&resRow.status==="RECORDED"&&typeof resRow.typed_value==="number"?Number(resRow.typed_value):null;
    const deviation=actualVal!==null&&targetValue!==null?roundMetric(actualVal-targetValue):null;
    const withinTolerance=actualVal!==null&&specEvaluationMode==="spec_with_tolerance"&&(minVal!==null||maxVal!==null)
      ? (minVal===null||actualVal>=minVal)&&(maxVal===null||actualVal<=maxVal)
      : null;
    const retestThreshold=typeof pt.retest_threshold==="number"?Number(pt.retest_threshold):0.5;
    const detailsObj=(typeof resRow?.details==="object"&&resRow.details?resRow.details:{}) as Record<string,unknown>;
    const retryRequired=Boolean(detailsObj.retry_required) || (deviation!==null&&withinTolerance===false&&Math.abs(deviation)>=retestThreshold);
    const uncertain=Boolean(detailsObj.uncertain);
    let toleranceStatus:"pending"|"pass"|"warning"|"fail"|"recorded"="pending";
    if(resRow) {
      if(["NOT_APPLICABLE","NOT_TESTED","BLOCKED"].includes(String(resRow.status))) toleranceStatus="recorded";
      else if(withinTolerance===false) toleranceStatus="fail";
      else if(withinTolerance===true) {
        const nearEdge=(minVal!==null&&actualVal!==null&&tolMinus!==null&&tolMinus>0&&actualVal-minVal<=tolMinus*0.2)
          || (maxVal!==null&&actualVal!==null&&tolPlus!==null&&tolPlus>0&&maxVal-actualVal<=tolPlus*0.2);
        toleranceStatus=uncertain||nearEdge?"warning":"pass";
      } else {
        toleranceStatus=uncertain?"warning":"recorded";
      }
    }
    const resEvIds=Array.isArray(resRow?.evidence_ids)?resRow!.evidence_ids.length:0;
    const evCount=Math.max(resEvIds,pointMediaCount.get(pointId)??0,pointMediaCount.get(checkKey)??0);
    pointsState.push({
      point_id:pointId,
      view_key:String(pt.view_key??"front"),
      component,
      check_key:checkKey,
      point_code:pointId,
      name_zh:String(pt.name_zh??specMatch?.point_label??pointId),
      name_en:String(pt.name_en??specMatch?.point_label??pointId),
      camera_preset_code:typeof pt.camera_preset_code==="string"?pt.camera_preset_code:null,
      unit:measurementScope?recordUnit:specUnit,
      circumference_mode:String(specMatch?.circumference_mode??(pt.value_type==="derived_circumference"?"full_circumference":"linear")),
      stretch_state:String(specMatch?.stretch_state??resolvedSpec?.stretch_state??"natural_relaxed"),
      evaluation_mode:specEvaluationMode,
      target_value:targetValue,
      tolerance_plus:tolPlus,
      tolerance_minus:tolMinus,
      min:minVal,
      max:maxVal,
      actual_value:actualVal,
      deviation,
      within_tolerance:withinTolerance,
      tolerance_status:toleranceStatus,
      retry_required:retryRequired,
      uncertain,
      result_id:resRow?.id??null,
      attempt:resRow?.attempt??null,
      status:resRow?.status??"PENDING",
      evidence_count:evCount,
      requires_photo:Boolean(pt.requires_photo),
      is_required:pt.is_required!==false,
    });
  };
  if(t.reinspection) {
    // The approved source, not SVG availability, defines the current scope.
    for(const check of filteredContent.checks) {
      const diagramPoint=rawDiagramPoints.find(p=>(p.check_item_code??p.point_id)===check.key);
      buildPointState({...diagramPoint,point_id:diagramPoint?.point_id??check.key,
        check_item_code:check.key,component:check.component,unit:check.unit,
        requires_photo:true,name_zh:check.zh,name_en:check.label});
    }
  } else {
    for(const pt of rawDiagramPoints) buildPointState(pt);
    if (!measurementScope) for(const sr of specRowsList) buildPointState({},sr);
  }
  const resultTranslations=(await db.query<Record<string,unknown>>(
    `select * from inspection_result_translations where task_id=$1 and is_current=true order by updated_at desc,id desc`,
    [id],
  )).rows;
  const taskExceptions=(await db.query<Record<string,unknown>>(
    `select e.*,ru.display_name as reported_by_name,rv.display_name as resolved_by_name
     from inspection_task_exceptions e
     left join users ru on ru.id=e.reported_by
     left join users rv on rv.id=e.resolved_by
     where e.task_id=$1
     order by e.reported_at desc,e.id desc`,
    [id],
  )).rows;
  const effectivePresetCode=typeof t.active_camera_preset_code==="string"&&t.active_camera_preset_code.trim()
    ? t.active_camera_preset_code.trim()
    : Array.isArray(measurementDiagram?.camera_preset_codes)&&measurementDiagram!.camera_preset_codes.length>0
      ? String(measurementDiagram!.camera_preset_codes[0])
      : null;
  // The order-wide sale record can contain another sample's demonstrations
  // or unverified recovery material. It is evidence for the server, not work
  // instructions. Only the hydrated current assignment supplies video slots.
  await projectInstructionHolds(db, [t]);
  const visible={...t};
  delete visible.instruction_checks; // Public task content includes the rendered procedure, not hydration state.
  const sale=t.commercial_snapshot;
  if(frozenModuleCoverage(t.line_attributes,"M10") || sale?.commercial_videos ||
      (Array.isArray(sale?.groups) && sale.groups.some((g:Record<string,unknown>)=>g?.commercial_videos))) {
    delete visible.commercial_snapshot;
    if(t.line_attributes?.commercial_videos) {
      visible.line_attributes={...t.line_attributes};
      delete visible.line_attributes.commercial_videos;
    }
  }
  return {
    ...visible,
    ...queueAction(t,actor),
    tolerances,
    tolerance_mode:resolvedSpec?specEvaluationMode:toleranceMode,
    resolved_spec:resolvedSpec,
    knowledge_blueprint:knowledgeBlueprint,
    measurement_diagram:measurementDiagram,
    measurement_diagram_state:{
      evaluation_mode:specEvaluationMode,
      unit:resolvedSpec?.unit??"cm",
      size_label:itemSizeLabel,
      active_camera_preset_code:effectivePresetCode,
      points_state:pointsState,
      summary:{
        total:pointsState.length,
        recorded:pointsState.filter(p=>p.tolerance_status!=="pending").length,
        pass:pointsState.filter(p=>p.tolerance_status==="pass").length,
        warning:pointsState.filter(p=>p.tolerance_status==="warning").length,
        fail:pointsState.filter(p=>p.tolerance_status==="fail").length,
        pending:pointsState.filter(p=>p.tolerance_status==="pending").length,
        retry_required:pointsState.filter(p=>p.retry_required===true).length,
      },
    },
    active_camera_preset_code:effectivePresetCode,
    measurement_template_version_id:frozenMeasVersionId,
    grouped_check_modules:t.group_id ? Object.fromEntries(groupCheckModules(t)) : {},
    attachment_ids:referenceAttachments.map(a=>a.id),
    reference_attachments:referenceAttachments,
    purchase_evidences:purchaseEvidences,
    product_url:productUrl,
    content:filteredContent,
    components:t.reinspection?taskComponents.map(component=>{
      // Group sources key the component to the physical item. Never substitute
      // the next available member if that exact relationship is unavailable.
      if(!/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(component.id)) return component;
      return {...component,code:component.id===t.item_id && component.code===t.item_code?t.item_code:null};
    }):taskComponents,
    sibling_tasks:siblingTasks,
    shots,
    commercial_video_slots: assignedCommercialVideos(t),
    commercial_video_evidence: commercialVideoDeliveries(
      assignedCommercialVideos(t), await loadCommercialVideoEvidence(db,assignedCommercialVideos(t).length ? [id] : [])),
    commercial_photo_slots: assignedCommercialPhotos(t),
    commercial_photo_evidence: commercialPhotoEvidence(
      await loadCommercialPhotos(db, assignedCommercialPhotos(t).length ? [id] : []), assignedCommercialPhotos(t),
    ),
    step_timings:stepTimings,
    labor_time_events:laborTimeEvents,
    operation_notes:await orderOperationNotes(db,t.order_id,id),
    applied_instructions:appliedInstructions,
    pending_approved_instructions:pendingApprovedInstructions,
    result_translations:resultTranslations,
    task_exceptions:taskExceptions,
    completeness,
    results:resultsRows,
  };
}
function dto(t:{id:string;state:string;revision:number;template_version_id:string}) {
  return {id:t.id,state:t.state,revision:t.revision,template_version_id:t.template_version_id};
}
async function assertCartonTaskAccess(db: DB, actor: Actor, task: Record<string, any>) {
  if (!task.carton_package_id) return;
  await assertWarehouseAccess(db, actor, task.warehouse_id ?? null);
  const carton = await one(db, "SELECT state,org_id FROM packages WHERE id=$1 FOR UPDATE", [task.carton_package_id]);
  guard(carton.state === "checked_in" && carton.org_id === task.org_id, "CARTON_SCOPE_MISMATCH",
    "The carton is no longer available for this inspection.", 409);
}

function taskOrderAllowsResults(task: Record<string, any>) {
  if(task.reinspection || task.reinspection_case_id) return Boolean(task.reinspection?.active);
  return task.order_state === "inspecting" ||
    Boolean(task.carton_package_id && ["awaiting_samples", "samples_ready", "queued"].includes(task.order_state));
}

export async function startTask(db:DB,actor:Actor,id:string,rev:number) {
  role(actor,"inspector");
  await lock(db,`staff-execution:${actor.id}`);
  const operator=await one<{status:string}>(db,"select status from users where id=$1",[actor.id]);
  guard(operator.status==="active","STAFF_INACTIVE","Staff must be active to start an inspection.",409);
  const dispatch=(await db.query(
    "select id from dispatch_work_items where inspection_task_id=$1",[id])).rows[0];
  if(dispatch) await lock(db,"work-item:"+dispatch.id);
  const t=await lockedTask(db,actor,id);
  revision(t.revision,rev);
  guard(!t.paused_at,"TASK_PAUSED","This task is currently paused or undergoing handover.");
  guard(!t.assignee_id || t.assignee_id===actor.id,"TASK_ASSIGNED_TO_OTHER","This task is assigned to another inspector.",403);
  const wi=(await db.query<{dispatch_status:string;current_assignee_id:string|null;inspection_link:boolean}>(
    `select dispatch_status,current_assignee_id,(task_domain='inspection' and lower(source_entity_id)=$1::uuid::text) inspection_link
     from dispatch_work_items where inspection_task_id=$1 for update`,
    [id],
  )).rows[0];
  if(wi) {
    guard(wi.inspection_link,"INSPECTION_CUSTODY_DOMAIN_MISMATCH","Ask a supervisor to verify the inspection's dispatch record.",409);
    guard(!["paused","handover_pending","completed","cancelled"].includes(wi.dispatch_status),"TASK_PAUSED","This task is currently paused or undergoing handover.");
    guard(!wi.current_assignee_id || wi.current_assignee_id===actor.id,"TASK_ASSIGNED_TO_OTHER","This task is assigned to another inspector.",403);
  }
  if(t.reinspection) await requireReinspectionDispatch(db,id,actor);
  const blocks=(await db.query<{reason:string;object_key:string|null}>(
    `select reason,object_key from order_blocks where order_id=$1 and resolved_at is null
      and ($2::uuid is null or reason<>'report_correction_freeze' or object_key is distinct from $2::uuid::text)`,
    [t.order_id,t.reinspection_case_id])).rows;
  const projection = {id:t.id, order_id:t.order_id, state:t.state, order_blocks:blocks.map(b=>b.reason), instruction_application_pending:false};
  await projectInstructionHolds(db, [projection]);
  const blocked = projection.order_blocks.length > 0 || projection.instruction_application_pending;
  await assertCartonTaskAccess(db,actor,t);
  guard(t.state==="READY" && ((!t.reinspection && !t.reinspection_case_id && t.order_state==="queued") || taskOrderAllowsResults(t)) && !blocked,"TASK_UNAVAILABLE","The task is already claimed or blocked.");
  if (!t.reinspection && !t.carton_package_id && t.commerce_cart_id && purchasedVisualInspections(t.line_attributes).length) {
    guard(t.compiled_batch_id && t.task_item_id, "VISUAL_SCOPE_UNAVAILABLE", "Compile the purchased visual checks for the received item before starting.", 409);
    const scopedGroups = assignedVisualInspections(t).find(scope => scope.billing_unit === "per_test_group");
    guard(!scopedGroups || scopedGroups.checks.length,
      "VISUAL_SCOPE_UNAVAILABLE", "Assign a purchased functional test group to this representative item before starting.", 409);
  }
  const weighing = t.commerce_cart_id ? purchasedWeighing(t.line_attributes) : undefined;
  if (weighing && !t.carton_package_id) {
    guard(t.compiled_batch_id, "WEIGHING_SCOPE_UNAVAILABLE", "Compile the purchased weighing allocation before beginning this order line.", 409);
    if (t.compiled_modules?.includes("M05")) await assertWeighingEquipment(db, t.warehouse_id ?? null, weighing);
  }
  await assertTaskItemsOutsideQuarantine(db,t);
  // lockedTask already holds the organization's receiving lock. Recheck
  // the physical work after compilation and before recording any start.
  const intakeScope=t.group_id?(await components(db,t)).map(member=>member.id):t.task_item_id?[t.task_item_id]:[];
  guard(!(await receivingReviewItemIds(db,intakeScope)).size,"RECEIVING_EXCEPTION_REVIEW_REQUIRED",
    "Resolve open receiving exceptions on this inspection's items before starting.",409);
  const ref=(await db.query(`select r.id from inspection_groups g join reference_samples r on r.id=g.reference_id
    where g.id=$1 and (r.state<>'active' or r.expires_at<=now())`,[t.group_id])).rowCount;
  guard(!ref,"REFERENCE_UNAVAILABLE","The reference sample is no longer active.");
  const attrs:Record<string,unknown>={
    ...(typeof t.line_attributes==="object"&&t.line_attributes?t.line_attributes as Record<string,unknown>:{}),
    ...(typeof t.declared_fields==="object"&&t.declared_fields?t.declared_fields as Record<string,unknown>:{}),
  };
  const lineOptObj=(typeof t.line_options==="object"&&t.line_options?t.line_options:{}) as Record<string,unknown>;
  const ptCode=typeof attrs.product_type_code==="string"&&attrs.product_type_code.trim()
    ? attrs.product_type_code.trim()
    : typeof lineOptObj.product_type_code==="string"&&lineOptObj.product_type_code.trim()
      ? lineOptObj.product_type_code.trim()
      : null;
  const scope = t.commerce_cart_id ? purchasedMeasurement(t.line_attributes,t.commercial_snapshot) : undefined;
  let frozenMeasurementVersionId:string|null= scope
    ? (t.compiled_modules?.includes("M02") ? scope.template_version_id : null)
    : typeof t.measurement_template_version_id==="string" ? t.measurement_template_version_id : null;
  if(!scope && !frozenMeasurementVersionId && ptCode && taskHasDimensionalChecks(t)) {
    const resolvedMeas=await resolvePublishedMeasurementForProductType(db,ptCode);
    if(resolvedMeas && typeof (resolvedMeas as Record<string,unknown>).measurement_template_version_id==="string") {
      frozenMeasurementVersionId=String((resolvedMeas as Record<string,unknown>).measurement_template_version_id);
    }
  }
  const updated=await one<{id:string;state:string;revision:number;template_version_id:string;measurement_template_version_id:string|null}>(db,`update inspection_tasks
    set state='IN_PROGRESS',assignee_id=$2,revision=revision+1,measurement_template_version_id=coalesce(measurement_template_version_id,$3::uuid) where id=$1 returning *`,[id,actor.id,frozenMeasurementVersionId]);
  if(wi&&!wi.current_assignee_id) {
    // Mirror the successful claim, not a device lease. The dispatch service
    // still owns lease issuance, station/skill checks, pause and handover.
    await db.query(`update dispatch_work_items set current_assignee_id=$2,dispatch_status='assigned',updated_at=now()
      where inspection_task_id=$1 and task_domain='inspection' and lower(source_entity_id)=$1::uuid::text
        and current_assignee_id is null and dispatch_status in ('queued','assigned')`,[id,actor.id]);
  }
  if (!t.reinspection && !t.carton_package_id) await db.query("update orders set state='inspecting',revision=revision+1 where id=$1 and state='queued'",[t.order_id]);
  const template=executionTemplate(t);
  const members=await components(db,t);
  const groupedChecks = groupCheckModules(t);
  for(const member of members) {
    for(const c of template.checks) {
      if (t.group_id && !groupCheckApplies(groupedChecks.get(c.key),member)) continue;
      if(!t.group_id && c.component && c.component!==member.id) continue;
      const applicable=conditionMatches(c.applies_if,attrs) && conditionMatches(c.required_if,attrs);
      if(!applicable) {
        await db.query(`insert into inspection_results(task_id,item_key,component,attempt,status,typed_value,unit,method,reason,is_final,recorded_by)
          values($1,$2,$3,1,'NOT_APPLICABLE',null,null,$4,'Not applicable for item attributes',true,$5)
          on conflict(task_id,item_key,component,attempt) do nothing`,
          [id,c.key,member.id,c.method,actor.id]);
      }
    }
  }
  await startLaborEvent(db,actor,{
    order_id:t.order_id,
    inspection_task_id:id,
    product_type_code:ptCode??undefined,
    activity_code:"visual_inspect",
    time_bucket:"active_labor",
    source_kind:"auto_hook",
  });
  await audit(db,actor,"start_task","inspection_tasks",id);
  return dto(updated);
}
export async function recordResults(db:DB,actor:Actor,id:string,rev:number,results:ResultInput[]) {
  role(actor,"inspector");
  const t=await lockedTask(db,actor,id);
  revision(t.revision,rev);
  guard(!t.paused_at,"TASK_PAUSED","This task is currently paused or undergoing handover.");
  await assertCartonTaskAccess(db,actor,t);
  guard(t.state==="IN_PROGRESS" && t.assignee_id===actor.id && taskOrderAllowsResults(t),"TASK_UNAVAILABLE","This task is not assigned to you.");
  const template=executionTemplate(t),members=await components(db,t);
  const visualChecks = new Map(assignedVisualInspections(t).flatMap(scope => scope.checks).map(check => [check.key, check]));
  const specialKeys = new Set(taskSpecialChecks(t).map(check => check.key));

  const weighing = t.commerce_cart_id ? purchasedWeighing(t.line_attributes) : undefined;
  if (weighing && t.compiled_modules?.includes("M05") &&
    results.some(value => value.item_key === weighing.check.key && value.status === "RECORDED")) {
    await assertWeighingEquipment(db, t.warehouse_id ?? null, weighing);
  }
  guard(results.length<=300,"RESULT_LIMIT","Save fewer results at once.",422);
  const groupedChecks = groupCheckModules(t);
  const touchedKeys=new Set<string>();
  for(const value of results) {
    const check=template.checks.find(c=>c.key===value.item_key);
    const visualCheck = visualChecks.get(value.item_key);
    const componentAllowed=members.some(m=>m.id===value.component &&
      (!t.group_id || groupCheckApplies(groupedChecks.get(value.item_key),m))) && (Boolean(t.group_id) || !check?.component || check.component===value.component);
    if(t.reinspection) guard(value.status==="RECORDED" && typeof value.typed_value==="number" && Number.isFinite(value.typed_value),
      "RESULT_INVALID","A reinspection requires a new reading using the original unit and method.",422);
    guard(check && componentAllowed && check.method===value.method,"RESULT_INVALID","Check, item, and method must match the template.",422);
    if(t.reinspection) guard(value.evidence_ids?.length,"EVIDENCE_REQUIRED","Attach the original photo for this reading.",422);
    if(value.status==="RECORDED") {
      const expectedJsType=check.type==="text"?"string":check.type;
      guard(typeof value.typed_value===expectedJsType && (check.unit??undefined)===(value.unit??undefined),"RESULT_INVALID","Enter the configured value type and unit.",422);
      if (weighing?.check.key === check.key) {
        guard(typeof value.typed_value === "number" && Number.isFinite(value.typed_value) && value.typed_value > 0,
          "RESULT_INVALID", "Enter a positive measured mass in the configured unit.", 422);
      }
      if (specialKeys.has(check.key)) {
        const entered = typeof value.typed_value === "number" ? Number.isFinite(value.typed_value)
          : typeof value.typed_value === "string" && Boolean(value.typed_value.trim());
        guard(entered,"RESULT_INVALID","Enter the actual observation or reading for this approved special check.",422);
      }
      if (visualCheck) {
        guard(typeof value.typed_value === "string" && value.typed_value.trim(), "RESULT_INVALID", "Describe the actual visual observation.", 422);
        const visual = visualResultDetails(visualCheck, value.details ?? {});
        guard(visual.success, "RESULT_INVALID", "Record every required detail for this checkpoint.", 422);
        if (visualCheck.visual_input !== "label_transcription" && visual.data) {
          assertAllowedWording(...Object.values(visual.data).filter((value): value is string => typeof value === "string"));
        }
      }
    }
    if(["NOT_TESTED","NOT_APPLICABLE","BLOCKED"].includes(value.status)) {
      guard(value.typed_value==null && Boolean(value.reason?.trim()),"RESULT_INVALID","Provide a reason when a check is not tested, not applicable, or blocked.",422);
    }
    assertAllowedWording(
      value.reason,
      typeof value.typed_value==="string"?value.typed_value:null,
      typeof value.details?.note==="string"?value.details.note:null,
      typeof value.details?.note_en==="string"?value.details.note_en:null,
    );
    if(value.status==="OBSERVED_ISSUE") {
      const note=value.reason?.trim() || (typeof value.details?.note==="string"?value.details.note.trim():"");
      guard(value.evidence_ids?.length && (note || value.details),"EVIDENCE_REQUIRED","Describe the issue and attach evidence.",422);
      if(value.details?.severity!==undefined) {
        guard(["attention","material_issue","uncertain"].includes(String(value.details.severity)),"RESULT_INVALID","Invalid issue severity.",422);
      }
      if(check.parts?.length && (value.details?.part_code!==undefined || value.details?.severity!==undefined)) {
        const partCode=typeof value.details?.part_code==="string"?value.details.part_code:"";
        const severity=typeof value.details?.severity==="string"?value.details.severity:"";
        guard(["attention","material_issue","uncertain"].includes(severity) && check.parts.includes(partCode),
          "RESULT_INVALID","Observed issue requires valid severity and part_code from template parts.",422);
      }
    }
    const detailsObj:Record<string,unknown>={...(value.details??{})};
    delete detailsObj.derived_circumference;
    const derived=circumference(value,check);
    if(derived!==undefined)detailsObj.derived_circumference=derived;
    const serializedDetails=Object.keys(detailsObj).length>0?detailsObj:null;
    const existingAuthor=(await db.query<{recorded_by:string|null}>(
      "select recorded_by from inspection_results where task_id=$1 and item_key=$2 and component=$3 and attempt=$4",
      [id,value.item_key,value.component,value.attempt],
    )).rows[0];
    guard(
      !existingAuthor?.recorded_by || (!t.reinspection && existingAuthor.recorded_by===actor.id),
      "HISTORICAL_AUTHOR_IMMUTABLE",
      "Cannot overwrite a historical inspection result authored by another inspector; record a new attempt instead.",
      409,
    );
    if(value.is_final) await db.query("update inspection_results set is_final=false where task_id=$1 and item_key=$2 and component=$3 and is_final",[id,value.item_key,value.component]);
    const r=await one<{id:string}>(db,`insert into inspection_results(task_id,item_key,component,attempt,status,typed_value,unit,method,reason,details,is_final,recorded_by)
      values($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)
      on conflict(task_id,item_key,component,attempt) do update set status=excluded.status,typed_value=excluded.typed_value,unit=excluded.unit,
      method=excluded.method,reason=excluded.reason,details=excluded.details,is_final=excluded.is_final,recorded_by=excluded.recorded_by,recorded_at=now()
      returning id`,[id,value.item_key,value.component,value.attempt,value.status,value.typed_value==null?null:JSON.stringify(value.typed_value),
      value.unit??null,value.method,value.reason??null,serializedDetails,value.is_final,actor.id]);
    if(value.evidence_ids?.length) {
      if(t.reinspection) guard((await db.query(`select id from media_assets where id=any($1::uuid[]) and task_id=$2
        and item_id=$3 and order_id=$4 and point_code=$5 and component=$6 and result_id is null for update`,
        [value.evidence_ids,id,t.task_item_id,t.order_id,value.item_key,value.component])).rowCount===value.evidence_ids.length,
        "EVIDENCE_MISMATCH","Use a new photo captured for the assigned reinspection point.",422);
      await attachEvidence(db,actor,value.evidence_ids,"shot",{org:t.org_id,task:id,package:t.carton_package_id??undefined});
      if (visualCheck || specialKeys.has(check.key) || t.reinspection) {
        const itemId = t.group_id ? value.component : t.task_item_id;
        const linked = await db.query(`UPDATE media_assets SET item_id=$2,point_code=$3
          WHERE id=ANY($1::uuid[]) AND (item_id IS NULL OR item_id=$2)
            AND ($4::uuid IS NULL OR package_id=$4)
            AND (point_code IS NULL OR point_code=$3) AND mime LIKE 'image/%' RETURNING id`,
        [value.evidence_ids,itemId,value.item_key,t.carton_package_id]);
        guard((itemId || t.carton_package_id) && linked.rows.length === value.evidence_ids.length, "EVIDENCE_MISMATCH",
          "Attach photos that belong to this item or carton and visual checkpoint.", 422);
      }
      const crossComp=(await db.query(
        `select 1 from media_assets where id=any($1::uuid[]) and component is not null and component<>$2`,
        [value.evidence_ids,value.component]
      )).rowCount;
      guard(!crossComp,"EVIDENCE_MISMATCH","A single photo cannot be reused across different components.");
      await db.query(
        `update media_assets
         set result_id=$2,
             component=$3,
             point_code=coalesce(point_code, case when $4='number' then $5 else null end)
         where id=any($1::uuid[])
           and (result_id is null or result_id=$2 or result_id in (
             select id from inspection_results where task_id=$6 and item_key=$5 and component=$3
           ))`,
        [value.evidence_ids,r.id,value.component,check.type,value.item_key,id]
      );
      const attached=await one<{n:number}>(db,"select count(*)::int n from media_assets where id=any($1::uuid[]) and result_id=$2",[value.evidence_ids,r.id]);
      guard(attached.n===value.evidence_ids.length,"EVIDENCE_MISMATCH","Evidence is already assigned to another result.");
    }
    if(check.type==="number") {
      touchedKeys.add(value.item_key+"::"+value.component);
    }
  }

  for(const keyPair of touchedKeys) {
    const [itemKey,comp]=keyPair.split("::");
    const check=template.checks.find(c=>c.key===itemKey);
    if(!check || check.type!=="number") continue;
    const threshold=checkThreshold(check,template.measurement_policy);
    if(threshold===undefined) continue;
    const attempts=(await db.query<{
      id:string;attempt:number;status:string;typed_value:unknown;reason:string|null;details:Record<string,unknown>|null;is_final:boolean;
    }>(`select id,attempt,status,typed_value,reason,details,is_final
      from inspection_results r
      where task_id=$1 and item_key=$2 and component=$3 and status='RECORDED'
        ${t.reinspection?"and "+reinspectionAttemptCurrent():""}
      order by attempt asc`,[id,itemKey,comp])).rows.filter(a=>typeof a.typed_value==="number");

    if(attempts.length===2) {
      const [a1,a2]=attempts;
      const diff=roundMetric(Math.abs(Number(a1.typed_value)-Number(a2.typed_value)));
      if(diff<=threshold) {
        await db.query("update inspection_results set is_final=false where task_id=$1 and item_key=$2 and component=$3 and is_final",[id,itemKey,comp]);
        await db.query("update inspection_results set is_final=true where id=$1",[a1.id]);
        if(!t.reinspection) await db.query(`update media_assets set result_id=$1 where result_id=$2 and not exists(select 1 from media_assets m2 where m2.result_id=$1)`,[a1.id,a2.id]);
      } else {
        const nextDetails={...(a2.details??{}),retry_required:true,diff,threshold};
        await db.query("update inspection_results set details=$2 where id=$1",[a2.id,nextDetails]);
      }
    } else if(attempts.length>=3) {
      const [a1,a2,a3]=attempts;
      const d12=roundMetric(Math.abs(Number(a1.typed_value)-Number(a2.typed_value)));
      const d13=roundMetric(Math.abs(Number(a1.typed_value)-Number(a3.typed_value)));
      const d23=roundMetric(Math.abs(Number(a2.typed_value)-Number(a3.typed_value)));
      const minDiff=Math.min(d12,d13,d23);
      let winner=a1;
      let uncertain=false;
      if(minDiff<=threshold) {
        if(d12===minDiff) winner=a1;
        else if(d13===minDiff) winner=a1;
        else winner=a2;
      } else {
        uncertain=true;
        const sorted=[a1,a2,a3].slice().sort((x,y)=>Number(x.typed_value)-Number(y.typed_value) || x.attempt-y.attempt);
        winner=sorted[1];
      }
      const fallbackReason=winner.reason?.trim() || a3.reason?.trim() || a2.reason?.trim() || a1.reason?.trim() || null;
      const mergedDetails:Record<string,unknown>={
        ...(winner.details??{}),
        ...(uncertain?{uncertain:true,median_selected:true,min_diff:minDiff,threshold}:{retry_required:false,min_diff:minDiff,threshold}),
      };
      await db.query("update inspection_results set is_final=false where task_id=$1 and item_key=$2 and component=$3",[id,itemKey,comp]);
      await db.query("update inspection_results set is_final=true,reason=$2,details=$3 where id=$1",[winner.id,fallbackReason,mergedDetails]);
      if(!t.reinspection) await db.query(
        `update media_assets set result_id=$1
         where result_id in ($2,$3,$4)
           and not exists(select 1 from media_assets m2 where m2.result_id=$1)`,
        [winner.id,a1.id,a2.id,a3.id]
      );
    }
  }

  await db.query("update inspection_tasks set revision=revision+1 where id=$1",[id]);
  await audit(db,actor,"record_results","inspection_tasks",id,{count:results.length});
  return dto({...t,revision:t.revision+1} as Parameters<typeof dto>[0]);
}

export async function recordTaskShot(
  db:DB,
  actor:Actor,
  id:string,
  input:{revision:number;component:string;shot_code:string;media_id:string}
) {
  role(actor,"inspector");
  const t=await lockedTask(db,actor,id);
  revision(t.revision,input.revision);
  guard(!t.paused_at,"TASK_PAUSED","This task is currently paused or undergoing handover.");
  await assertCartonTaskAccess(db,actor,t);
  guard(t.state==="IN_PROGRESS" && t.assignee_id===actor.id && taskOrderAllowsResults(t),"TASK_UNAVAILABLE","This task is not assigned to you.");
  const commercialSlot = assignedCommercialPhotos(t).find(slot => slot.code === input.shot_code);
  if (commercialSlot) {
    guard(input.component === "main" && t.task_item_id, "EVIDENCE_MISMATCH", "An actual product must be assigned to this photo slot.", 422);
    await attachEvidence(db,actor,[input.media_id],"commercial_photo",{org:t.org_id,task:id});
    const photo = await one(db,`SELECT id,item_id,shot_code,sha256 FROM media_assets WHERE id=$1 FOR UPDATE`, [input.media_id]);
    guard(photo.item_id === t.task_item_id && (!photo.shot_code || photo.shot_code === commercialSlot.code),
      "EVIDENCE_MISMATCH", "The original belongs to another item or photo slot.", 422);
    const duplicate = await db.query(`SELECT 1 FROM media_assets WHERE task_id=$1 AND id<>$2 AND sha256=$3 AND status='ready'
      AND (shot_code IS NOT NULL OR result_id IS NOT NULL OR kind IN ('shot','defect')) LIMIT 1`, [id, photo.id, photo.sha256]);
    guard(!duplicate.rowCount, "EVIDENCE_MISMATCH", "An original already used as evidence cannot fill a purchased slot.", 422);
    const replaced = await db.query(`UPDATE media_assets SET shot_code=NULL WHERE task_id=$1
      AND kind='commercial_photo' AND shot_code=$2 AND id<>$3 RETURNING id`, [id, commercialSlot.code, photo.id]);
    await db.query("UPDATE media_assets SET shot_code=$2 WHERE id=$1",[photo.id,commercialSlot.code]);
    await db.query("UPDATE inspection_tasks SET revision=revision+1 WHERE id=$1",[id]);
    await audit(db,actor,"record_commercial_photo","inspection_tasks",id,
      { slot:commercialSlot.code, media_id:photo.id, replaced_id:replaced.rows[0]?.id ?? null });
    return dto({...t,revision:t.revision+1} as Parameters<typeof dto>[0]);
  }

  const template=templateSchema.parse(t.content),members=await components(db,t);
  const isOrderShot=Boolean(t.group_id && template.order_shots?.includes(input.shot_code) && ["group","order","main"].includes(input.component));
  const shotDef=template.shots?.find(s=>s.code===input.shot_code);
  const validComponent=isOrderShot || (Boolean(shotDef) && members.some(m=>m.id===input.component) && (!shotDef?.component || Boolean(t.group_id) || shotDef.component===input.component));
  guard(validComponent,"RESULT_INVALID","Shot code and component must match the template.",422);
  const storedComponent=isOrderShot?"group":input.component;

  await attachEvidence(db,actor,[input.media_id],"shot",{org:t.org_id,task:id});
  const conflict=(await db.query(
    `select 1 from media_assets
     where id=$1 and (
       result_id is not null
       or (component is not null and component<>$2)
       or (shot_code is not null and shot_code<>$3)
     )`,
    [input.media_id,storedComponent,input.shot_code]
  )).rowCount;
  guard(!conflict,"EVIDENCE_MISMATCH","This photo is already bound to another component, shot, or result.");

  await db.query(
    `update media_assets set component=$2,shot_code=$3 where id=$1 and task_id=$4`,
    [input.media_id,storedComponent,input.shot_code,id]
  );
  await db.query("update inspection_tasks set revision=revision+1 where id=$1",[id]);
  await audit(db,actor,"record_task_shot","inspection_tasks",id,{component:input.component,shot_code:input.shot_code,media_id:input.media_id});
  return dto({...t,revision:t.revision+1} as Parameters<typeof dto>[0]);
}

export async function recordTaskStep(
  db:DB,
  actor:Actor,
  id:string,
  input:{step_code:"prep"|"measure"|"visual"|"compare"|"qa_review";action?:("start"|"stop"|"record");started_at?:string;ended_at?:string;seconds?:number}
) {
  role(actor,"inspector","reviewer","warehouse_admin");
  const t=await one<{id:string;order_id:string}>(db,
    `select t.id,l.order_id from inspection_tasks t join order_lines l on l.id=t.order_line_id where t.id=$1`,
    [id]
  );
  await inspectionTaskWarehouse(db,id,actor);
  const act=input.action ?? (input.seconds!==undefined || (input.started_at && input.ended_at) ? "record" : "start");
  const activityCode=STEP_TO_LABOR_ACTIVITY[input.step_code];
  if(act==="start") {
    await db.query(
      `update step_timings set ended_at=now() where order_id=$1 and operator_id=$2 and step_code=$3 and ended_at is null`,
      [t.order_id,actor.id,input.step_code]
    );
    const row=await one<{id:string;step_code:string;started_at:Date;ended_at:Date|null;seconds:number|null}>(db,
      `insert into step_timings(id,order_id,step_code,operator_id,started_at)
       values($1,$2,$3,$4,coalesce($5::timestamptz,now()))
       returning id,step_code,started_at,ended_at,seconds`,
      [uuid(),t.order_id,input.step_code,actor.id,input.started_at??null]
    );
    await startLaborEvent(db,actor,{
      order_id:t.order_id,
      inspection_task_id:t.id,
      activity_code:activityCode,
      time_bucket:"active_labor",
      source_kind:"operator_timer",
      started_at:input.started_at,
    });
    return row;
  }
  if(act==="stop") {
    const open=(await db.query<{id:string}>(
      `select id from step_timings where order_id=$1 and operator_id=$2 and step_code=$3 and ended_at is null order by started_at desc limit 1`,
      [t.order_id,actor.id,input.step_code]
    )).rows[0];
    guard(open,"NO_ACTIVE_TIMING",`No active timing session to stop for step '${input.step_code}'.`,409);
    const stopped=await one<{id:string;step_code:string;started_at:Date;ended_at:Date|null;seconds:number|null}>(db,
      `update step_timings set ended_at=coalesce($2::timestamptz,now()) where id=$1 returning id,step_code,started_at,ended_at,seconds`,
      [open.id,input.ended_at??null]
    );
    const openLabor=(await db.query<{id:string}>(
      `select id from labor_time_events
       where (inspection_task_id=$1 or order_id=$2)
         and operator_id=$3
         and activity_code=$4
         and status in ('active','paused')
       order by (case when inspection_task_id=$1 then 0 else 1 end), started_at desc limit 1`,
      [t.id,t.order_id,actor.id,activityCode]
    )).rows[0];
    if(openLabor) {
      await completeLaborEvent(db,actor,openLabor.id,{endedAt:input.ended_at});
    }
    return stopped;
  }
  let secs:number|null=null;
  let startedExpr="now()-($5::int * interval '1 second')";
  let endedExpr="now()";
  let rowParams:unknown[];
  if(input.seconds!==undefined) {
    guard(Number.isFinite(input.seconds)&&input.seconds>=1&&input.seconds<=86400,"INVALID_TIMING","Seconds must be between 1 and 86400.",422);
    secs=Math.round(input.seconds);
    rowParams=[uuid(),t.order_id,input.step_code,actor.id,secs];
  } else {
    guard(Boolean(input.started_at && input.ended_at),"TIMING_DURATION_REQUIRED",
      "Explicit seconds or started_at + ended_at timestamps are required (no hardcoded 60s fallback).",422);
    const startMs=Date.parse(input.started_at!);
    const endMs=Date.parse(input.ended_at!);
    guard(Number.isFinite(startMs)&&Number.isFinite(endMs)&&endMs>startMs,"INVALID_TIME_RANGE","ended_at must be strictly after started_at.",422);
    secs=Math.max(1,Math.min(86400,Math.round((endMs-startMs)/1000)));
    startedExpr="$5::timestamptz";
    endedExpr="$6::timestamptz";
    rowParams=[uuid(),t.order_id,input.step_code,actor.id,input.started_at,input.ended_at];
  }
  const row=await one<{id:string;step_code:string;started_at:Date;ended_at:Date|null;seconds:number|null}>(db,
    `insert into step_timings(id,order_id,step_code,operator_id,started_at,ended_at)
     values($1,$2,$3,$4,${startedExpr},${endedExpr})
     returning id,step_code,started_at,ended_at,seconds`,
    rowParams
  );
  await db.query(
    `insert into labor_time_events(
      order_id,inspection_task_id,activity_code,time_bucket,operator_id,
      source_kind,data_provenance,started_at,ended_at,effective_seconds,status
    ) values (
      $1,$2,$3,'active_labor',$4,'operator_timer','measured_system',
      coalesce($5::timestamptz, now() - ($7::int * interval '1 second')),
      coalesce($6::timestamptz, now()),
      $7::int,'completed'
    )`,
    [t.order_id,t.id,activityCode,actor.id,input.started_at??null,input.ended_at??null,secs]
  );
  return row;
}

export async function submitTask(db:DB,actor:Actor,id:string,rev:number) {
  role(actor,"inspector");
  const t=await lockedTask(db,actor,id);
  revision(t.revision,rev);
  guard(!t.paused_at,"TASK_PAUSED","This task is currently paused or undergoing handover.");
  await assertCartonTaskAccess(db,actor,t);
  guard(t.state==="IN_PROGRESS" && t.assignee_id===actor.id && taskOrderAllowsResults(t),"TASK_UNAVAILABLE","This task is not assigned to you.");
  await assertTaskItemsOutsideQuarantine(db,t);
  const comp=await evaluateCompleteness(db,t);
  guard(comp.ok,"INSPECTION_INCOMPLETE",comp.missing[0]?.hint ?? "Complete all required checks and photos before submitting.");
  if(t.reinspection) await checkReinspectionEvidence(db,id);
  await db.query("update inspection_tasks set state='SUBMITTED',revision=revision+1 where id=$1",[id]);
  if (!t.carton_package_id) await db.query(
    "update step_timings set ended_at=now() where order_id=$1 and operator_id=$2 and ended_at is null",
    [t.order_id,actor.id]
  );
  await completeOpenTaskLaborEvents(db,id,actor.id);
  await audit(db,actor,"submit_task","inspection_tasks",id);
  return dto({...t,state:"SUBMITTED",revision:t.revision+1} as Parameters<typeof dto>[0]);
}
export async function submitReport(db:DB,actor:Actor,id:string,rev:number,ids:string[]) {
  role(actor,"inspector");
  const initial=await one(db,"select org_id from orders where id=$1",[id]);
  await lock(db,"org:"+initial.org_id);
  const o=await one(db,"select * from orders where id=$1 for update",[id]);
  revision(o.revision,rev);
  guard(o.state==="inspecting","REPORT_UNAVAILABLE","The order is not ready for report submission.");
  const unlinkedExpected=(await db.query(
    `select 1 from order_lines l join expected_items e on e.order_line_id=l.id
     where l.order_id=$1 and e.in_scope
       and not exists(select 1 from order_line_item_links a where a.expected_item_id=e.id and a.unlinked_at is null)
     limit 1`,
    [id]
  )).rowCount;
  guard(!unlinkedExpected,"REPORT_INCOMPLETE","All in-scope items must be linked and inspected before report submission.");
  const tasks=(await db.query(`select t.*,st.code service,so.title,v.content,l.options line_options,l.attributes line_attributes,o.commerce_cart_id,o.commercial_snapshot,o.paid_at,carton.code carton_code,
    (select count(*)::int from expected_items e where e.order_line_id=l.id and e.in_scope) expected_count
    from inspection_tasks t join order_lines l on l.id=t.order_line_id join template_versions v on v.id=t.template_version_id join orders o on o.id=l.order_id
    left join packages carton on carton.id=t.carton_package_id
    join service_offers so on so.id=l.offer_id join service_types st on st.id=so.service_type_id where l.order_id=$1 and t.state<>'VOID' order by t.id`,[id])).rows;
  guard(tasks.length===new Set(ids).size && tasks.every(t=>t.state==="SUBMITTED" && ids.includes(t.id)) &&
    tasks.some(t=>t.assignee_id===actor.id),"REPORT_INCOMPLETE","All commissioned tasks must be submitted before review.");
  if (o.commerce_cart_id) {
    const reportLines = (await db.query("SELECT id,attributes FROM order_lines WHERE order_id=$1", [id])).rows;
    for (const line of reportLines) {
      if (o.paid_at) {
        line.attributes = await applyPaidScope(db,line.id,line.attributes,o.commercial_snapshot);
        guard(!line.attributes?.paid_scope_blocked?.length, "PAID_SCOPE_EVIDENCE_REQUIRED",
          "Recover the original paid scope before submitting this order.",409);
        for (const task of tasks) if (task.order_line_id === line.id) task.line_attributes=line.attributes;
      }
      const photoSlots = purchasedCommercialPhotos(line.attributes);
      if (photoSlots.length) {
        const photoTasks = tasks.filter(task => task.order_line_id === line.id && assignedCommercialPhotos(task).length);
        guard(photoTasks.length === 1, "REPORT_INCOMPLETE", "Assign and submit the purchased photography on its physical item task.", 422);
      }
      const videoSlots = purchasedCommercialVideos(line.attributes);
      if (videoSlots.length) {
        guard(tasks.filter(task => task.order_line_id === line.id && assignedCommercialVideos(task).length).length === 1,
          "REPORT_INCOMPLETE", "Assign and submit the purchased video clips on their physical item task.", 422);
      }
      const quantity = purchasedCartonInspection(line.attributes)?.purchased_quantity;
      if (quantity !== undefined) {
        guard(tasks.filter(task => task.order_line_id === line.id && task.carton_package_id).length === quantity,
          "REPORT_INCOMPLETE", "Register and inspect every purchased outer carton before submitting the report.", 422);
      }
    }
  }
  const sections=[];
  for(const t of tasks) {
    await loadInstructionChecks(db,t);
    if (t.instruction_checks?.length || t.carton_package_id || assignedCommercialPhotos(t).length || assignedCommercialVideos(t).length || (t.commerce_cart_id && specialInspectionChecks(t.line_attributes).length)) {
      if (t.instruction_checks?.length) await inspectionTaskWarehouse(db,t.id,actor);
      else await assertWarehouseAccess(db,actor,t.warehouse_id);
      const completion = await evaluateCompleteness(db,t);
      guard(completion.ok, "REPORT_INCOMPLETE", completion.missing[0]?.hint ?? "Complete the purchased carton inspection.", 422);
    }
    const template=executionTemplate(t);
    const tolerances=extractTolerances(t.line_options,t.line_attributes);
    const rows=(await db.query(`select r.item_key,r.component,r.attempt,r.status,r.typed_value,r.unit,r.method,r.reason,r.details,
      r.recorded_by,u.display_name recorded_by_name,r.recorded_at,
      array(select m.id from media_assets m where m.result_id=r.id and m.status='ready' order by m.id) evidence_ids
      from inspection_results r
      left join users u on u.id=r.recorded_by
      where r.task_id=$1 and r.is_final
      order by r.component,r.item_key`,[t.id])).rows;
    const allAttempts=(await db.query(`select r.item_key,r.component,r.attempt,r.status,r.typed_value,r.unit,r.method,
      r.recorded_by,u.display_name recorded_by_name,r.recorded_at
      from inspection_results r
      left join users u on u.id=r.recorded_by
      where r.task_id=$1
      order by r.component,r.item_key,r.attempt`,[t.id])).rows;
    const members=await components(db,t);
    const single=t.carton_code?{code:t.carton_code}:t.assignment_id?await one<{code:string}>(db,`select w.code from warehouse_items w join order_line_item_links a on a.item_id=w.id where a.id=$1`,[t.assignment_id]):null;
    const mappedResults=rows.map(r=>{
      const check=template.checks.find(c=>c.key===r.item_key);
      const derivedCircumference=check?circumference(r,check):undefined;
      const englishReason=(typeof r.details?.note_en==="string" && r.details.note_en.trim())?r.details.note_en.trim():r.reason;
      const reasonZh=typeof r.reason==="string" && hasUntranslatedChinese(r.reason)?r.reason:(typeof r.details?.note_zh==="string"?r.details.note_zh:undefined);
      const typedValueZh=typeof r.typed_value==="string" && hasUntranslatedChinese(r.typed_value)
        ?r.typed_value
        :(typeof r.details?.typed_value_zh==="string"?r.details.typed_value_zh:undefined);
      const effectiveTypedValue=(typeof r.details?.typed_value_en==="string" && r.details.typed_value_en.trim())
        ?r.details.typed_value_en.trim()
        :r.typed_value;
      assertAllowedWording(englishReason,typeof effectiveTypedValue==="string"?effectiveTypedValue:null);
      const annotations=Array.isArray(r.details?.annotations)
        ?r.details.annotations
            .filter((a:unknown)=>a && typeof a==="object" && typeof (a as {x?:unknown}).x==="number" && typeof (a as {y?:unknown}).y==="number")
            .map((a:{x:number;y:number;w?:number;h?:number;label?:string;label_zh?:string})=>({
              ...a,
              ...(typeof a.label==="string" && hasUntranslatedChinese(a.label) && !a.label_zh?{label_zh:a.label}:{}),
            }))
        :undefined;
      const resultAttempts=allAttempts
        .filter(a=>a.component===r.component && a.item_key===r.item_key)
        .map(a=>({
          attempt:a.attempt,
          status:a.status,
          typed_value:a.typed_value,
          unit:a.unit,
          method:a.method,
          recorded_by:a.recorded_by,
          recorded_by_name:a.recorded_by_name??null,
          recorded_at:a.recorded_at?new Date(a.recorded_at).toISOString():null,
        }));
      return {
        item_key:r.item_key,
        component:r.component,
        status:r.status,
        typed_value:effectiveTypedValue,
        ...(typedValueZh?{typed_value_zh:typedValueZh}:{}),
        unit:r.unit,
        method:r.method,
        reason:englishReason,
        ...(reasonZh?{reason_zh:reasonZh}:{}),
        recorded_by:r.recorded_by??null,
        recorded_by_name:r.recorded_by_name??null,
        recorded_at:r.recorded_at?new Date(r.recorded_at).toISOString():null,
        ...(resultAttempts.length?{attempts:resultAttempts}:{}),
        evidence_ids:r.evidence_ids,
        ...(r.item_key === "CHK_M08_MASTER_CARTON_CHECK" ? { carton_observation:r.details?.carton_observation } : {}),
        ...(r.item_key === "CHK_M08_PIECE_PACKAGING" ? { piece_packaging:r.details?.piece_packaging } : {}),
        label:check?.label??r.item_key,
        item:single?.code??members.find(m=>m.id===r.component)?.code??r.component,
        ...(derivedCircumference!==undefined?{derived_circumference:derivedCircumference}:{}),
        ...reportTolerance(r,tolerances.find(rule=>rule.point_code===r.item_key)),
        ...(r.details?.severity?{severity:r.details.severity}:{}),
        ...(r.details?.part_code?{part_code:r.details.part_code}:{}),
        ...(r.details?.uncertain?{uncertain:true}:{}),
        ...(annotations && annotations.length?{annotations}:{}),
      };
    });

    const orderShotCodes=t.group_id?(template.order_shots??[]):[];
    const sectionShots=(await db.query<{code:string;component:string|null;media_id:string}>(
      `select shot_code code,component,id media_id from media_assets
       where task_id=$1 and kind<>'commercial_photo' and status='ready' and shot_code is not null
         and coalesce(component,'main') not in ('group','order')
         and not (shot_code = any($2::text[]))
       order by component nulls first,shot_code,id`,
      [t.id,orderShotCodes]
    )).rows.map(s=>({
      code:s.code,
      component:s.component??"main",
      item:single?.code??members.find(m=>m.id===s.component)?.code??s.component??"main",
      media_id:s.media_id,
    }));

    let comparison:{
      diffs:{point_code:string;label:string;unit:string|null;max_minus_min:number|null;display_diff:string}[];
      order_shots:{code:string;media_id:string}[];
    }|undefined;
    if(t.group_id) {
      const diffs=template.checks.filter(c=>c.type==="number").map(c=>{
        const memberRows=members.map(m=>mappedResults.find(r=>r.component===m.id && r.item_key===c.key));
        return {point_code:c.key,label:c.label,unit:c.unit??null,...comparisonDifference(memberRows)};
      });
      const orderShots=(await db.query<{code:string;media_id:string}>(
        `select shot_code code,id media_id from media_assets
         where task_id=$1 and status='ready' and shot_code is not null
           and (coalesce(component,'group') in ('group','order') or shot_code = any($2::text[]))
         order by shot_code,id`,
        [t.id,orderShotCodes]
      )).rows;
      comparison={diffs,order_shots:orderShots};
    }

    const commercialPhotos = commercialPhotoEvidence(
      await loadCommercialPhotos(db,assignedCommercialPhotos(t).length ? [t.id] : []), assignedCommercialPhotos(t),
    );
    const issueCount=mappedResults.filter(r=>r.status==="OBSERVED_ISSUE").length;
    sections.push({
      task_id:t.id,
      order_line_id:t.order_line_id,
      template_version_id:t.template_version_id,
      title:t.carton_package_id ? "Received Outer Carton Inspection" : t.title.en,
      service:t.service,
      inspector_id:t.assignee_id,
      ...(!t.carton_package_id ? { measure_conditions: template.measure_conditions ?? "Garment laid flat on standard inspection table without stretching; steel tape calibrated to 0.1 cm." } : {}),
      ...(template.measurement_policy?{measurement_policy:template.measurement_policy}:{}),
      summary:{
        expected_count:t.group_id?members.length:1,
        checked_count:t.group_id?members.length:1,
        issue_count:issueCount,
      },
      ...(sectionShots.length?{shots:sectionShots}:{}),
      ...(assignedCommercialVideos(t).length ? { commercial_videos:commercialVideoDeliveries(
        assignedCommercialVideos(t), await loadCommercialVideoEvidence(db,[t.id])) } : {}),
      ...(commercialPhotos.length ? { commercial_photos:commercialPhotos } : {}),
      ...(comparison?{comparison}:{}),
      results:mappedResults,
    });
  }
  let report=(await db.query("select * from reports where order_id=$1 for update",[id])).rows[0];
  if(!report) {
    for(let attempt=0; attempt<10; attempt++) {
      const candidateNo=attempt===0?reportCode(o.public_no):reportCode(undefined,attempt>=5?1:0);
      const inserted=await db.query(
        "insert into reports(id,order_id,public_no) values($1,$2,$3) on conflict (public_no) do nothing returning *",
        [uuid(),id,candidateNo]
      );
      if(inserted.rows[0]) {
        report=inserted.rows[0];
        break;
      }
    }
    guard(report,"REPORT_CODE_EXHAUSTED","Could not allocate a unique report code. Try again.",503);
  }
  const version=await one<{n:number}>(db,"select coalesce(max(version),0)::int+1 n from report_versions where report_id=$1",[report.id]);
  const snapshot={
    order_no:o.public_no,
    report_no:report.public_no,
    quote_id:o.submission_snapshot.quote_id,
    not_inspected:DEFAULT_NOT_INSPECTED,
    scope_notice:"Findings apply only to the physical samples received and the checks listed in this report.",
    sections,
  };
  const v=await one(db,`insert into report_versions(id,report_id,version,state,snapshot,created_by)
    values($1,$2,$3,'submitted',$4,$5) returning id,version,state`,
    [uuid(),report.id,version.n,snapshot,actor.id]);
  await db.query("update orders set state='qa_review',revision=revision+1 where id=$1",[id]);
  await audit(db,actor,"submit_report","report_versions",v.id);
  return v;
}
async function reviewTarget(db:DB,actor:Actor,id:string,rev:number) {
  role(actor,"reviewer","super_admin");
  const first=await one(db,`select o.org_id from report_versions v join reports r on r.id=v.report_id join orders o on o.id=r.order_id where v.id=$1`,[id]);
  await lock(db,"org:"+first.org_id);
  const v=await one(db,`select v.*,o.org_id,o.id order_id,o.state order_state,r.published_version from report_versions v join reports r on r.id=v.report_id
    join orders o on o.id=r.order_id where v.id=$1 for update of v,r,o`,[id]);
  revision(v.revision,rev);
  guard(v.state==="submitted"&&(v.snapshot.amends_version?v.snapshot.amends_version===v.published_version:v.order_state==="qa_review"),
    "REPORT_UNAVAILABLE","This report is not waiting for review.");
  guard(v.created_by!==actor.id && v.snapshot.sections.every((s:{inspector_id:string})=>s.inspector_id!==actor.id),
    "SELF_REVIEW_FORBIDDEN","The reviewer must be independent.");
  return v;
}
function legacySnapshotDigest(v:Record<string,any>) {
  return hash(JSON.stringify([v.report_id,v.version,v.amend_reason,v.snapshot]));
}
export const LEGACY_REPORT_RENDERER = "pdf-lib-v4-reviewed";
type LegacyCandidate = {
  id:string; revision:number; pdf_sha256:string; snapshot_sha256:string;
  page_count:number; renderer_version:string; pdf_bytes:Buffer; evidence_manifest: Record<string,string>;
};
function candidateInfo(c:LegacyCandidate) {
  return {id:c.id,revision:c.revision,pdf_sha256:c.pdf_sha256,page_count:c.page_count};
}
async function legacyCandidate(db:DB,v:Record<string,any>,revision:number) {
  const c=(await db.query<LegacyCandidate>(
    "select * from legacy_report_candidates where version_id=$1 and revision=$2",[v.id,revision])).rows[0];
  if(c)guard(c.snapshot_sha256===legacySnapshotDigest(v)&&hash(c.pdf_bytes)===c.pdf_sha256,
    "REPORT_QA_DRIFT_DETECTED","Frozen report or candidate bytes changed. Do not publish.",409);
  if(c) {
    const ids=Object.keys(c.evidence_manifest);
    if(ids.length) {
      const verified=await db.query(`select m.id from media_assets m join private_files f on f.key=m.object_key
        where m.id=any($1::uuid[]) and m.org_id=$2 and m.status='ready'
          and encode(sha256(f.data),'hex')=($3::jsonb ->> m.id::text) for share of m,f`,
        [ids,v.org_id,JSON.stringify(c.evidence_manifest)]);
      guard(verified.rowCount===ids.length,"REPORT_QA_DRIFT_DETECTED","A reviewed original changed or became unavailable.",409);
    }
  }
  return c;
}
export async function prepareReportCandidate(actor:Actor,id:string,rev:number) {
  const prep=await transaction(async db=>{
    const v=await reviewTarget(db,actor,id,rev);
    const c=await legacyCandidate(db,v,rev);
    return {v,c};
  });
  if(prep.c)return candidateInfo(prep.c);
  // No transaction or order locks while decoding photos and building pages.
  const v=prep.v;
  const evidence:Record<string,string>={};
  const bytes=await renderPDF(pool,v.org_id,v.snapshot,v.version,evidence,v.amend_reason);
  const pageCount=(await PDFDocument.load(bytes)).getPageCount();
  return transaction(async db=>{
    const current=await reviewTarget(db,actor,id,rev);
    guard(legacySnapshotDigest(v)===legacySnapshotDigest(current),
      "REPORT_QA_DRIFT_DETECTED","The submission changed during rendering.",409);
    const existing=await legacyCandidate(db,current,rev);
    if(existing)return candidateInfo(existing);
    const candidate=await one<LegacyCandidate>(db,`insert into legacy_report_candidates
      (id,version_id,revision,snapshot_sha256,pdf_sha256,pdf_bytes,page_count,renderer_version,prepared_by,evidence_manifest)
      values($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) returning *`,
      [uuid(),id,rev,legacySnapshotDigest(current),hash(bytes),bytes,pageCount,LEGACY_REPORT_RENDERER,actor.id,JSON.stringify(evidence)]);
    await audit(db,actor,"prepare_report_candidate","report_versions",id,candidateInfo(candidate));
    return candidateInfo(candidate);
  });
}
export async function readReportCandidate(db:DB,actor:Actor,id:string,rev:number) {
  const v=await reviewTarget(db,actor,id,rev);
  const c=await legacyCandidate(db,v,rev);
  guard(c,"REPORT_UNAVAILABLE","Prepare the candidate before opening it.",409);
  await db.query(`insert into legacy_report_candidate_reads(candidate_id,reviewer_id)
    values($1,$2) on conflict do nothing`,[c.id,actor.id]);
  await audit(db,actor,"open_report_candidate","report_versions",id,candidateInfo(c));
  return {data:c.pdf_bytes,mime:"application/pdf"};
}
export async function approveReport(db:DB,actor:Actor,id:string,rev:number,checklist:string[]) {
  const v=await reviewTarget(db,actor,id,rev);
  guard(checklist.includes("reviewed_en")&&checklist.includes("evidence_checked"),
    "REPORT_UNAVAILABLE","Confirm the English text and inspect the evidence before approval.");
  guard(!hasUntranslatedChinese(v.amend_reason),
    "ENGLISH_TRANSLATION_REQUIRED",
    "Amendment reason must be in English before approval.",422);
  for(const section of v.snapshot.sections??[]) {
    for(const res of section.results??[]) {
      assertAllowedWording(res.reason,typeof res.typed_value==="string"?res.typed_value:null);
      const hasChineseAnnotation=Array.isArray(res.annotations) && res.annotations.some((a:{label?:string})=>hasUntranslatedChinese(a?.label));
      guard(!hasUntranslatedChinese(res.reason) && (typeof res.typed_value!=="string" || !hasUntranslatedChinese(res.typed_value)) && !hasChineseAnnotation,
        "ENGLISH_TRANSLATION_REQUIRED",
        "Customer-facing report observations, annotations, and reasons must be reviewed in English before approval.",422);
    }
  }
  const c=await legacyCandidate(db,v,rev);
  guard(c && checklist.includes("pdf_sha256:"+c.pdf_sha256) && checklist.includes("pages_reviewed:"+c.page_count)
    && (await db.query("select 1 from legacy_report_candidate_reads where candidate_id=$1 and reviewer_id=$2",[c.id,actor.id])).rowCount,
    "REPORT_UNAVAILABLE","Open the current candidate PDF and confirm every page before approval.",409);
  await db.query(`update report_versions set state='qa_approved',reviewed_by=$2,reviewed_at=now(),revision=revision+1,
    pdf_sha256=$3,renderer_version=$4 where id=$1`,[id,actor.id,c.pdf_sha256,c.renderer_version]);
  await event(db,"report.render",{version_id:id});
  await audit(db,actor,"approve_report","report_versions",id,candidateInfo(c));
  return {id,version:v.version,state:"qa_approved"};
}

export async function translateReportCandidate(
  db:DB,
  actor:Actor,
  id:string,
  input:{revision:number;translations:{section:number;result:number;typed_value_en?:string;reason_en?:string;annotations_en?:string[]}[]}
) {
  const v=await reviewTarget(db,actor,id,input.revision);
  for(const item of input.translations) {
    const section=v.snapshot.sections?.[item.section];
    const result=section?.results?.[item.result];
    guard(result,"RESULT_INVALID","Select a valid checkpoint in this report candidate.",422);
    const hasTyped=typeof item.typed_value_en==="string" && item.typed_value_en.trim().length>0;
    const hasReason=typeof item.reason_en==="string" && item.reason_en.trim().length>0;
    const hasAnn=Array.isArray(item.annotations_en) && item.annotations_en.some(a=>typeof a==="string" && a.trim().length>0);
    guard(hasTyped || hasReason || hasAnn,"ENGLISH_TRANSLATION_REQUIRED","Provide at least one English translation field.",422);
    if(hasTyped) {
      const cleanTyped=item.typed_value_en!.trim();
      guard(!hasUntranslatedChinese(cleanTyped),"ENGLISH_TRANSLATION_REQUIRED","Translated observation value must be in English.",422);
      assertAllowedWording(null,cleanTyped);
      if(typeof result.typed_value==="string" && !result.typed_value_zh) {
        result.typed_value_zh=result.typed_value;
      }
      result.typed_value=cleanTyped;
    }
    if(hasReason) {
      const cleanEn=item.reason_en!.trim();
      guard(cleanEn.length>=2 && !hasUntranslatedChinese(cleanEn),"ENGLISH_TRANSLATION_REQUIRED","Provide a complete English translation.",422);
      assertAllowedWording(cleanEn);
      if(result.reason && !result.reason_zh) {
        result.reason_zh=result.reason;
      }
      result.reason=cleanEn;
    }
    if(Array.isArray(item.annotations_en) && Array.isArray(result.annotations)) {
      result.annotations=result.annotations.map((ann:{label?:string;label_zh?:string;x:number;y:number;w?:number;h?:number},idx:number)=>{
        const nextLabel=item.annotations_en?.[idx]?.trim();
        if(nextLabel) {
          guard(!hasUntranslatedChinese(nextLabel),"ENGLISH_TRANSLATION_REQUIRED","Annotation labels must be in English.",422);
          return {...ann,label_zh:ann.label_zh??ann.label,label:nextLabel};
        }
        return ann;
      });
    }
  }
  await db.query("update report_versions set snapshot=$2,revision=revision+1 where id=$1",[id,v.snapshot]);
  await audit(db,actor,"translate_report_candidate","report_versions",id,{count:input.translations.length});
  return {id,version:v.version,revision:v.revision+1,state:v.state};
}
export async function returnReport(db:DB,actor:Actor,id:string,rev:number,reason:string) {
  const v=await reviewTarget(db,actor,id,rev);
  const message=reason.trim();
  guard(message.length>=4,"RETURN_REASON_REQUIRED","Describe the corrections the inspector needs to make.",422);
  if(v.snapshot.amends_version) {
    await db.query("update report_versions set state='draft',reviewed_by=null,reviewed_at=null,revision=revision+1 where id=$1",[id]);
    await audit(db,actor,"return_report","report_versions",id,{reason:message});
    return {id,version:v.version,state:"draft"};
  }
  guard(v.published_version===null,"REPORT_REVISION_REQUIRED","Use the revision workflow for a published report.");
  const taskIds=v.snapshot.sections.map((section:{task_id:string})=>section.task_id);
  const reopened=await reopenQaInspections(db,actor,{orderId:v.order_id,ids:taskIds});
  guard(taskIds.length>0&&reopened.length===taskIds.length,"REPORT_UNAVAILABLE","The submitted tasks have changed. Reload the review.");
  await db.query("update report_versions set state='draft',reviewed_by=$2,reviewed_at=now(),revision=revision+1 where id=$1",[id,actor.id]);
  await db.query("update orders set state='inspecting',revision=revision+1 where id=$1",[v.order_id]);
  await audit(db,actor,"return_report","report_versions",id,{reason:message,task_count:taskIds.length});
  return {id,version:v.version,state:"draft"};
}
export const amendReportInput=z.object({base_version:z.number().int().positive(),reason:z.string().trim().min(4).max(1000)}).strict();
export const revisionChanges=z.object({
  revision:z.number().int().positive(),
  changes:z.array(z.object({
    section:z.number().int().nonnegative(),result:z.number().int().nonnegative(),
    status:z.enum(["RECORDED","OBSERVED_ISSUE","NOT_OBSERVED","NOT_TESTED","NOT_APPLICABLE"]),
    typed_value:z.union([z.number().finite(),z.boolean(),z.string().max(2000),z.null()]),
    reason:z.string().trim().max(2000),
  }).strict()).min(1).max(300),
}).strict();
async function revisionTarget(db:DB,actor:Actor,id:string) {
  role(actor,...staffAccess.reportEditing);
  const first=await one(db,`select o.org_id from report_versions v join reports r on r.id=v.report_id
    join orders o on o.id=r.order_id where v.id=$1`,[id]);
  await lock(db,"org:"+first.org_id);
  return one(db,`select v.*,r.order_id,r.published_version,o.state order_state from report_versions v
    join reports r on r.id=v.report_id join orders o on o.id=r.order_id where v.id=$1 for update of v,r,o`,[id]);
}
export async function reportDesk(db:DB,actor:Actor,order:string|null) {
  role(actor,...staffAccess.reportEditing);
  const {rows}=await db.query(`select v.id,v.report_id,v.version,v.state,v.revision,v.amend_reason,v.created_by,
    v.created_at,o.public_no,r.published_version,v.snapshot->>'amends_version' amends_version,
    cu.display_name created_by_name,
    (select crp.receiving_code from customer_receiving_profiles crp where crp.org_id=o.org_id limit 1) receiving_code,
    (select so.title->>'zh-CN' from order_lines l join service_offers so on so.id=l.offer_id where l.order_id=o.id order by l.id limit 1) service_title
    from report_versions v join reports r on r.id=v.report_id join orders o on o.id=r.order_id
    left join users cu on cu.id=v.created_by
    where ($1::text is null or strpos(upper(o.public_no),upper($1))>0) and (v.state in ('submitted','qa_approved','published')
      or v.state='draft' and v.snapshot ? 'amends_version')
    order by v.created_at desc,v.id limit 100`,[order]);
  return {rows};
}
export async function staffReport(db:DB,actor:Actor,id:string) {
  role(actor,...staffAccess.reportEditing,"support","inspector");
  const version=await one(db,`select v.id,v.report_id,v.version,v.state,v.revision,v.snapshot,v.amend_reason,v.created_by,v.published_at,
    r.published_version,o.id order_id,o.public_no,o.customer_notes,crp.receiving_code,
    (select ae.after->>'reason' from audit_events ae where ae.entity_id=v.id and ae.entity_type='report_versions'
      and ae.action='return_report' order by ae.at desc,ae.id desc limit 1) review_feedback,
    (select jsonb_build_object('id',c.id,'pdf_sha256',c.pdf_sha256,'page_count',c.page_count,
      'opened',exists(select 1 from legacy_report_candidate_reads cr where cr.candidate_id=c.id and cr.reviewer_id=$2))
      from legacy_report_candidates c where c.version_id=v.id and c.revision=v.revision and v.state='submitted') candidate,
    base.snapshot base_snapshot
    from report_versions v join reports r on r.id=v.report_id join orders o on o.id=r.order_id
    left join customer_receiving_profiles crp on crp.org_id=o.org_id
    left join report_versions base on base.report_id=r.id and base.version=(v.snapshot->>'amends_version')::int
    where v.id=$1`,[id,actor.id]);
  const templates=(await db.query("select id,content from template_versions where id=any($1::uuid[])",
    [version.snapshot.sections.map((section:{template_version_id:string})=>section.template_version_id)])).rows;
  const orderLines=(await db.query(`select l.id,l.options,l.attributes,so.title,
    (select coalesce(jsonb_agg(jsonb_build_object('position',e.position,'declared_fields',e.declared_fields,'item_code',w.code) order by e.position),'[]'::jsonb)
     from expected_items e left join order_line_item_links a on a.expected_item_id=e.id and a.unlinked_at is null
     left join warehouse_items w on w.id=a.item_id
     where e.order_line_id=l.id and e.in_scope) expected_items
    from order_lines l join service_offers so on so.id=l.offer_id where l.order_id=$1 order by l.id`,[version.order_id])).rows;
  const requiredShots:Record<string,{code:string;name?:string;zh?:string;component?:string}[]>={};
  for(const t of templates) {
    const parsed=templateSchema.safeParse(t.content);
    if(parsed.success) requiredShots[t.id]=parsed.data.shots??[];
  }
  return {...version,order_lines:orderLines,required_shots:requiredShots,field_types:Object.fromEntries(templates.map(t=>[t.id,
    Object.fromEntries(templateSchema.parse(t.content).checks.map(c=>[c.key,c.type]))]))};
}
export async function amendReport(db:DB,actor:Actor,id:string,input:z.infer<typeof amendReportInput>) {
  role(actor,...staffAccess.reportEditing);
  assertAllowedWording(input.reason);
  const initial=await one(db,"select org_id from orders where id=(select order_id from reports where id=$1)",[id]);
  await lock(db,"org:"+initial.org_id);
  const current=await one(db,`select v.* from reports r join report_versions v on v.report_id=r.id
    and v.version=r.published_version where r.id=$1 and v.state='published' for update of r,v`,[id]);
  guard(current.version===input.base_version,"VERSION_CONFLICT","Review the latest published report.");
  guard(!(await db.query(`select 1 from report_versions where report_id=$1 and state in ('draft','submitted','qa_approved')
    and snapshot ? 'amends_version'`,[id])).rowCount,"AMENDMENT_PENDING","This report already has a pending amendment.");
  const next=await one<{n:number}>(db,"select max(version)::int+1 n from report_versions where report_id=$1",[id]);
  const draft=await one(db,`insert into report_versions(id,report_id,version,state,snapshot,created_by,amend_reason)
    values($1,$2,$3,'draft',$4,$5,$6) returning id,version,state,revision`,
    [uuid(),id,next.n,{...current.snapshot,amends_version:current.version},actor.id,input.reason]);
  await audit(db,actor,"amend_report","report_versions",draft.id,{base_version:current.version});
  return draft;
}
export async function editReportRevision(db:DB,actor:Actor,id:string,input:z.infer<typeof revisionChanges>) {
  const v=await revisionTarget(db,actor,id);
  revision(v.revision,input.revision);
  guard(v.state==="draft"&&v.snapshot.amends_version&&v.created_by===actor.id,"REPORT_UNAVAILABLE","Only the amendment author can edit this draft.");
  guard(v.published_version===v.snapshot.amends_version,"VERSION_CONFLICT","The published report has changed.");
  const changed=new Set<string>();
  const touchedSections=new Set<number>();
  for(const edit of input.changes) {
    const key=edit.section+":"+edit.result;
    guard(!changed.has(key),"RESULT_INVALID","Save each result once per request.",422);changed.add(key);
    const section=v.snapshot.sections[edit.section],result=section?.results[edit.result];
    guard(result,"RESULT_INVALID","Select a result in this report.",422);
    const template=await one(db,`select t.content,l.options,l.attributes from template_versions t
      join order_lines l on l.id=$2 and l.order_id=$3 where t.id=$1`,[section.template_version_id,section.order_line_id,v.order_id]);
    const check=templateSchema.parse(template.content).checks.find(c=>c.key===result.item_key);
    guard(check,"RESULT_INVALID","The checkpoint is missing from its original template.",422);
    const expectedJsType=check.type==="text"?"string":check.type;
    guard(edit.status!=="RECORDED"||typeof edit.typed_value===expectedJsType,"RESULT_INVALID","Use the checkpoint's configured value type.",422);
    guard(!["NOT_TESTED","NOT_APPLICABLE","OBSERVED_ISSUE"].includes(edit.status)||edit.reason.length>=2,
      "RESULT_INVALID","Explain the observed issue or missing result.",422);
    guard(edit.status!=="OBSERVED_ISSUE"||result.evidence_ids.length>0,"EVIDENCE_REQUIRED","An observed issue requires supporting evidence.",422);
    assertAllowedWording(edit.reason,typeof edit.typed_value==="string"?edit.typed_value:null);
    const rule=extractTolerances(template.options,template.attributes).find(rule=>rule.point_code===result.item_key)??{
      point_code:result.item_key,min:result.tolerance_min,max:result.tolerance_max,target:result.target,
    };
    Object.assign(result,{
      status:edit.status,typed_value:edit.status==="RECORDED"?edit.typed_value:null,reason:edit.reason||null,
      typed_value_zh:result.typed_value===edit.typed_value?result.typed_value_zh:undefined,
      reason_zh:result.reason===edit.reason?result.reason_zh:undefined,
      within_tolerance:undefined,target:undefined,tolerance_min:undefined,tolerance_max:undefined,deviation:undefined,
      ...(edit.status!=="OBSERVED_ISSUE"?{severity:undefined,part_code:undefined,uncertain:undefined}:{}),
    });
    Object.assign(result,reportTolerance(result,rule),{derived_circumference:circumference(result,check)});
    touchedSections.add(edit.section);
  }
  for(const index of touchedSections) {
    const section=v.snapshot.sections[index];
    section.summary.issue_count=section.results.filter((result:ReportMeasurement)=>result.status==="OBSERVED_ISSUE").length;
    for(const diff of section.comparison?.diffs??[]) {
      const results=section.results.filter((result:{item_key:string})=>result.item_key===diff.point_code);
      if(results.length===section.summary.expected_count)Object.assign(diff,comparisonDifference(results));
      else Object.assign(diff,comparisonDifference([]));
    }
  }
  await db.query("update report_versions set snapshot=$2,revision=revision+1 where id=$1",[id,v.snapshot]);
  await audit(db,actor,"edit_report_revision","report_versions",id,{count:input.changes.length});
  return {id,revision:v.revision+1};
}
export async function submitReportRevision(db:DB,actor:Actor,id:string,rev:number) {
  const v=await revisionTarget(db,actor,id);
  revision(v.revision,rev);
  guard(v.state==="draft"&&v.snapshot.amends_version&&v.created_by===actor.id,"REPORT_UNAVAILABLE","Only the amendment author can submit this draft.");
  guard(v.published_version===v.snapshot.amends_version,"VERSION_CONFLICT","The published report has changed.");
  const base=await one(db,"select snapshot from report_versions where report_id=$1 and version=$2",[v.report_id,v.snapshot.amends_version]);
  guard(JSON.stringify(base.snapshot.sections)!==JSON.stringify(v.snapshot.sections),"AMENDMENT_UNCHANGED","Save the report corrections before submitting.");
  await db.query("update report_versions set state='submitted',revision=revision+1 where id=$1",[id]);
  await audit(db,actor,"submit_revision","report_versions",id);
  return {id,revision:v.revision+1,state:"submitted"};
}

export async function createReportDispute(
  db:DB,
  actor:Actor,
  orderId:string,
  input:{version?:number;item_code?:string;item_key:string;subject?:string;message:string}
) {
  const org=organization(actor);
  await lock(db,"org:"+org);
  const v=await one<{id:string;version:number;report_no:string;order_no:string;snapshot:{sections:{results:{item:string;item_key:string;label:string}[]}[]}}>(
    db,
    `select v.id,v.version,r.public_no report_no,o.public_no order_no,v.snapshot
     from orders o join reports r on r.order_id=o.id join report_versions v on v.report_id=r.id
     where o.id=$1 and o.org_id=$2 and v.version=coalesce($3,r.published_version) and v.state in ('published','superseded')`,
    [orderId,org,input.version??null]
  );
  const matched=v.snapshot.sections.flatMap(s=>s.results).find(r=>
    r.item_key===input.item_key && (!input.item_code || r.item===input.item_code)
  );
  guard(matched,"RESULT_INVALID","Select a valid checkpoint in this report version.",422);
  const ticketId=uuid(),publicNo=code("CASE-");
  const subject=(input.subject?.trim() || `Report ${v.report_no} v${v.version} dispute: ${matched.label} (${matched.item})`).slice(0,150);
  const details={
    dispute_type:"report_dispute",
    report_version_id:v.id,
    report_version:v.version,
    report_no:v.report_no,
    item_code:matched.item,
    item_key:matched.item_key,
    checkpoint_label:matched.label,
  };
  await db.query(
    `insert into tickets(id,public_no,org_id,order_id,category,subject,state,details,next_action_at)
     values($1,$2,$3,$4,'measurement_dispute',$5,'waiting_internal',$6,now() + interval '24 hours')`,
    [ticketId,publicNo,org,orderId,subject,details]
  );
  await db.query(
    `insert into ticket_events(id,ticket_id,actor_type,actor_id,kind,body,media_ids)
     values($1,$2,'customer',$3,'message',$4,'{}'::uuid[])`,
    [uuid(),ticketId,actor.id,input.message.trim()]
  );
  await audit(db,actor,"create_report_dispute","tickets",ticketId,details);
  return {ticket_id:ticketId,public_no:publicNo,state:"waiting_internal",category:"measurement_dispute",details};
}

type ReportResult={
  item:string;label:string;status:string;typed_value:unknown;typed_value_zh?:string;unit:string|null;reason:string|null;reason_zh?:string;method:string;
  recorded_by?:string|null;recorded_by_name?:string|null;recorded_at?:string|null;
  attempts?:{attempt:number;status:string;typed_value:unknown;unit:string|null;method:string;recorded_by?:string|null;recorded_by_name?:string|null;recorded_at?:string|null}[];
  evidence_ids:string[];derived_circumference?:number;within_tolerance?:boolean;
  carton_observation?:{shipping_mark:string;packed_quantity:number;condition:string};
  piece_packaging?:{folding:string;protection:string;polybag:string;label:string;accessories:string};
  target?:number;tolerance_min?:number;tolerance_max?:number;deviation?:number;
  severity?:string;part_code?:string;uncertain?:boolean;
  annotations?:{x:number;y:number;w?:number;h?:number;label?:string;label_zh?:string}[];
};
type Snapshot={
  order_no:string;report_no:string;quote_id:string;
  not_inspected?:string[];
  scope_notice?:string;
  sections:{
    title:string;service:string;
    measure_conditions?:string;
    shots?:{code:string;component?:string;item?:string;media_id:string}[];
    commercial_photos?:{item_code:string;en:string;detail?:string;evidence_id:string}[];
    comparison?:{
      diffs:{point_code:string;label:string;unit:string|null;max_minus_min:number|null;display_diff:string}[];
      order_shots?:{code:string;media_id:string}[];
    };
    results:ReportResult[];
  }[];
};
// Display-only: require a lossless conversion to the measurement contract's
// six-decimal precision. Never round an asymmetric range into a ± claim.
export function legacySymmetricTolerance(r: Pick<ReportResult,"target"|"tolerance_min"|"tolerance_max"|"unit">): string {
  const { target, tolerance_min: min, tolerance_max: max, unit } = r;
  if (!unit || typeof target!=="number" || typeof min!=="number" || typeof max!=="number") return "";
  const scale = 1_000_000;
  const values = [min, target, max];
  const scaled = values.map(n => Math.round(n * scale));
  if (!scaled.every((n,i) => Number.isSafeInteger(n) && n / scale === values[i])) return "";
  const [lower, center, upper] = scaled;
  const delta = center - lower;
  return Number.isSafeInteger(delta) && delta > 0 && delta === upper - center ? ` ±${delta / scale} ${unit}` : "";
}

async function renderPDF(db:Pick<DB,"query">,org:string,snapshot:Snapshot,version:number,manifest:Record<string,string>,amendReason?:string) {
  const doc = await PDFDocument.create();
  doc.setTitle(`${BRAND_NAME} ${snapshot.report_no}`);
  doc.setProducer(LEGACY_REPORT_RENDERER);
  doc.registerFontkit(fontkit);
  // The archived order contract is independent of the language-variant
  // renderer. Both use the same bundled OFL faces and TrueType alignment.
  const font = await doc.embedFont(readReportFont("regular"), { subset: true });
  const bold = await doc.embedFont(readReportFont("bold"), { subset: true });
  const normalSet = new Set(font.getCharacterSet()), boldSet = new Set(bold.getCharacterSet());
  const needsLatin = /[\u0080-\u024f\u2000-\u214f]/u.test(JSON.stringify([snapshot,amendReason]));
  const latin = needsLatin ? await doc.embedFont(readReportFont("latin"), { subset: true }) : null;
  const latinSet = new Set(latin?.getCharacterSet());
  const face = (ch: string, strong: boolean) => {
    const cp = ch.codePointAt(0)!;
    if (strong && boldSet.has(cp)) return bold;
    if (normalSet.has(cp)) return font;
    if (latin && latinSet.has(cp)) return latin;
    guard(false, "REPORT_FACTS_INCOMPLETE", "An embedded report font is missing a required character. Check the candidate text before review.", 409);
  };
  const left = 45, width = 505;
  const ink = rgb(.06,.13,.16), navy = rgb(.06,.16,.26), teal = rgb(.05,.45,.50);
  const pages: PDFPage[] = [];
  function paint(target:PDFPage, text:string, x:number, at:number, size:number, strong=false, color=ink) {
    let current: PDFFont | undefined;
    let run = "";
    const flush = () => {
      if (!current || !run) return;
      target.drawText(run,{x,y:at,size,font:current,color});
      x += current.widthOfTextAtSize(run,size);
      run = "";
    };
    for (const ch of text) {
      const next = face(ch,strong);
      if (current !== next) { flush(); current = next; }
      run += ch;
    }
    flush();
  }
  const linesFor = (text:string, size:number, strong=false, maxWidth=width) => {
    const lines: string[] = [];
    let line = "", used = 0;
    const end = () => { if (line.trim()) lines.push(line.trimEnd()); line = ""; used = 0; };
    for (const word of text.replace(/\s+/gu," ").split(/( )/)) {
      if (!word) continue;
      const glyphs = Array.from(word,ch => ({ ch, w: face(ch,strong).widthOfTextAtSize(ch,size) }));
      if (used + glyphs.reduce((n,g) => n+g.w,0) > maxWidth) end();
      for (const {ch,w} of glyphs) {
        if (used+w > maxWidth) end();
        if (!line && ch === " ") continue;
        line += ch;
        used += w;
      }
    }
    end();
    return lines;
  };
  const newPage = () => {
    const p = doc.addPage([595,842]);
    if (pages.length) paint(p, `${BRAND_NAME}   |   ${snapshot.report_no}   v${version}`, left,809,9,true,navy);
    pages.push(p);
    return p;
  };
  let page=newPage(),y=790;
  function room(height:number) {
    if (y-height < 48 && y < 790) { page = newPage(); y = 790; }
  }
  function print(text:string,size=10,strong=false) {
    for (const line of linesFor(text,size,strong)) {
      room(size+6);
      paint(page,line,left,y,size,strong,strong ? navy : ink);
      y -= size+6;
    }
  }
  const wordmarkPath=path.join(process.cwd(),"public",BRAND_ASSETS.wordmark.replace(/^\//,""));
  const embedWordmark=async()=>{
    try{
      if(!fs.existsSync(wordmarkPath))return false;
      const logoImg=await doc.embedPng(fs.readFileSync(wordmarkPath));
      const drawHeight=17;
      const drawWidth=(logoImg.width/logoImg.height)*drawHeight;
      page.drawImage(logoImg,{x:45,y:y-2,width:drawWidth,height:drawHeight});
      page.drawText("| INSPECTION REPORT",{x:45+drawWidth+10,y:y+2,size:14,font:bold,color:rgb(0.01,0.07,0.16)});
      y-=26;
      return true;
    }catch{
      return false;
    }
  };
  const images=new Map<string,Awaited<ReturnType<typeof doc.embedJpg>>>();
  async function evidence(
    id:string,
    caption?:string,
    annotations?:{x:number;y:number;w?:number;h?:number;label?:string}[]
  ) {
    const cacheKey=annotations?.length?`${id}:${JSON.stringify(annotations)}`:id;
    let image=images.get(cacheKey);
    if(!image) {
      const file=(await db.query<{data:Buffer}>(`select f.data from media_assets m join private_files f on f.key=m.object_key
        where m.id=$1 and m.org_id=$2 and m.kind in ('shot','commercial_photo') and m.status='ready'
          and (m.result_id is not null or m.shot_code is not null or m.point_code is not null)`,[id,org])).rows[0];
      guard(file,"REPORT_FACTS_INCOMPLETE","A required photograph is unavailable. Recover the original before rendering.",409);
      manifest[id]=hash(file.data);
      const resized=await sharp(file.data).resize({width:640,height:480,fit:"inside",withoutEnlargement:true}).jpeg({quality:80}).toBuffer({resolveWithObject:true});
      let preview=resized.data;
      if(annotations?.length) {
        const iw=Math.max(64,resized.info.width||320);
        const ih=Math.max(64,resized.info.height||240);
        const rects=annotations.map((ann,idx)=>{
          const xPct=Math.max(0,Math.min(95,Number(ann.x)||0));
          const yPct=Math.max(0,Math.min(95,Number(ann.y)||0));
          const wPct=Math.max(6,Math.min(100-xPct,Number(ann.w)||16));
          const hPct=Math.max(6,Math.min(100-yPct,Number(ann.h)||16));
          const rx=Math.round((xPct/100)*iw);
          const ry=Math.round((yPct/100)*ih);
          const rw=Math.max(16,Math.round((wPct/100)*iw));
          const rh=Math.max(16,Math.round((hPct/100)*ih));
          const lbl=(ann.label||`Defect #${idx+1}`).replace(/&/g,"&amp;").replace(/</g,"&lt;").replace(/>/g,"&gt;");
          const ty=ry>16?ry-4:Math.min(ih-4,ry+rh+12);
          return `<rect x="${rx}" y="${ry}" width="${rw}" height="${rh}" fill="rgba(220,38,38,0.16)" stroke="#dc2626" stroke-width="3" rx="2"/>`+
                 `<text x="${rx}" y="${ty}" font-family="Arial, sans-serif" font-size="11" font-weight="bold" fill="#dc2626">${lbl}</text>`;
        }).join("");
        const overlaySvg=Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="${iw}" height="${ih}" viewBox="0 0 ${iw} ${ih}">${rects}</svg>`);
        preview=await sharp(preview).composite([{input:overlaySvg,top:0,left:0}]).jpeg({quality:82}).toBuffer();
      }
      image=await doc.embedJpg(preview);
      images.set(cacheKey,image);
    }
    const scale=Math.min(220/image.width,144/image.height,1);
    const {width,height}=image.scale(scale);
    if (caption) {
      const lines = linesFor("Photo: " + caption,9);
      const blockHeight = height+10+lines.length*15;
      if (blockHeight <= 742) room(blockHeight);
      for (const [i,line] of lines.entries()) {
        room(i===lines.length-1 ? height+25 : 15);
        paint(page,line,left,y,9);
        y -= 15;
      }
    }
    room(height+10);
    const imgX=45,imgY=y-height;
    page.drawImage(image,{x:imgX,y:imgY,width,height});
    if(annotations?.length) {
      for(const ann of annotations) {
        const xPct=Math.max(0,Math.min(95,Number(ann.x)||0));
        const yPct=Math.max(0,Math.min(95,Number(ann.y)||0));
        const wPct=Math.max(6,Math.min(100-xPct,Number(ann.w)||16));
        const hPct=Math.max(6,Math.min(100-yPct,Number(ann.h)||16));
        const boxW=(wPct/100)*width;
        const boxH=(hPct/100)*height;
        const boxX=imgX+(xPct/100)*width;
        const boxY=imgY+height-((yPct+hPct)/100)*height;
        page.drawRectangle({
          x:boxX,
          y:boxY,
          width:boxW,
          height:boxH,
          borderColor:rgb(0.86,0.15,0.15),
          borderWidth:1.5,
        });
      }
    }
    y-=height+10;
  }
  if(!(await embedWordmark())) {
    print(`${BRAND_UPPERCASE} | INSPECTION REPORT`,19,true);
  }
  print(`${snapshot.report_no}   Version ${version}   Order ${snapshot.order_no}`,12);
  if(amendReason)print("Amendment: "+amendReason);
  print(snapshot.scope_notice||"Results relate to the inspected items and scope shown below.");y-=12;
  // Contents and bookmarks target the actual heading coordinates, including
  // when photographs or an amendment moved the next section to a new page.
  const titles = [...snapshot.sections.map((s,i) => {
    const item = [...new Set(s.results.map(r=>r.item).filter(Boolean))].join(" / ");
    return `${String(i+1).padStart(2,"0")}  ${s.title}${item ? " · " + item : ""}`;
  }), "Scope & Exclusions (Not Inspected):"];
  const contents = titles.map((title,i) => {
    const lines = linesFor(title,9,false,width-32);
    room(lines.length*14 + (i ? 0 : 17));
    if (!i) print("Contents",11,true);
    const top = y+10;
    for (const line of lines) {
      paint(page,line,left,y,9,false,teal);
      y -= 14;
    }
    return { page, top, bottom: y+10, title, ref: doc.context.nextRef() };
  });
  y -= 10;
  const outline = doc.context.nextRef();
  doc.catalog.set(PDFName.of("Outlines"),outline);
  doc.context.assign(outline,doc.context.obj({
    Type:"Outlines", Count:contents.length, First:contents[0].ref, Last:contents[contents.length-1].ref,
  }));
  function section(index:number) {
    const entry = contents[index];
    room(linesFor(entry.title,12,true).length*18+40);
    const dest = doc.context.obj([page.ref,PDFName.of("XYZ"),null,y+14,null]);
    const label = String(pages.length);
    paint(entry.page,label,left+width-bold.widthOfTextAtSize(label,9),entry.top-10,9,true,navy);
    entry.page.node.addAnnot(doc.context.register(doc.context.obj({
      Type:"Annot", Subtype:"Link", Rect:[left,entry.bottom,left+width,entry.top], Border:[0,0,0], Dest:dest,
    })));
    doc.context.assign(entry.ref,doc.context.obj({
      Title:PDFHexString.fromText(entry.title), Parent:outline, Dest:dest,
      ...(index ? {Prev:contents[index-1].ref} : {}),
      ...(index+1 < contents.length ? {Next:contents[index+1].ref} : {}),
    }));
    print(entry.title,12,true);
  }
  for(const [index,s] of snapshot.sections.entries()) {
    section(index);
    if(s.measure_conditions) {
      print(`Measurement Conditions: ${s.measure_conditions}`,9,false);
    }
    if(s.shots?.length) {
      print("Standard Camera Angle Shots:",11,true);
      for(const shot of s.shots) {
        await evidence(shot.media_id,`${shot.item??shot.component??"Sample"} - ${shot.code}`);
      }
    }
    if (s.commercial_photos?.length) {
      print("Purchased photography",11,true);
      for (const photo of s.commercial_photos) {
        await evidence(photo.evidence_id, `${photo.item_code} | ${photo.en}${photo.detail ? ` | ${photo.detail}` : ""}`);
      }
    }
    for(const r of s.results) {
      const circ=typeof r.derived_circumference==="number"?` (Circumference: ${r.derived_circumference} cm)`:"";
      const symmetric=legacySymmetricTolerance(r);
      const tolRange=(typeof r.tolerance_min==="number" || typeof r.tolerance_max==="number")
        ?` [Target ${r.target??"-"}${symmetric} | Range ${r.tolerance_min??"-"}-${r.tolerance_max??"-"} ${r.unit??""}${typeof r.deviation==="number"?` | Dev ${r.deviation>0?"+":""}${r.deviation}`:""}]`
        :"";
      const tol=typeof r.within_tolerance==="boolean"?`${tolRange} [${r.within_tolerance?"Within stated tolerance":"Outside stated tolerance"}]`:"";
      const sev=r.severity?` [Severity: ${r.severity}]`:"";
      const part=r.part_code?` [Part: ${r.part_code}]`:"";
      const unc=r.uncertain?" [Uncertain - requires verification]":"";
      const mth=r.method?` [Method: ${r.method}]`:"";
      print(`${r.item} | ${r.label} | ${r.status} ${r.typed_value??""} ${r.unit??""}${circ}${tol}${sev}${part}${unc}${mth} ${r.reason??""}`);
      if (r.carton_observation) {
        const { shipping_mark, packed_quantity, condition } = r.carton_observation;
        print(`Shipping marks: ${shipping_mark} | Packed units: ${packed_quantity} | Carton condition: ${condition}`);
      }
      if (r.piece_packaging) {
        const { folding, protection, polybag, label, accessories } = r.piece_packaging;
        print(`Folding: ${folding} | Protection: ${protection} | Polybag: ${polybag} | Label: ${label} | Accessories: ${accessories}`);
      }
      const traceParts=[
        r.method?`Method: ${r.method}`:"",
        (r.recorded_by_name||r.recorded_by)?`Inspector: ${r.recorded_by_name??r.recorded_by}`:"",
        r.recorded_at?`Recorded: ${String(r.recorded_at).slice(0,19).replace("T"," ")} UTC`:"",
      ].filter(Boolean);
      if(traceParts.length) {
        print(`  Traceability: ${traceParts.join(" | ")}`,8.5,false);
      }
      if(r.attempts && r.attempts.length>0 && (r.attempts.length>1 || typeof r.typed_value==="number")) {
        const readings=r.attempts.map(a=>`Attempt #${a.attempt}: ${a.typed_value??"-"} ${a.unit??""}`.trim()).join(" ; ");
        print(`  Measurement Readings: ${readings} -> Final: ${r.typed_value??"-"} ${r.unit??""}`.trim(),8.5,false);
      }
      if(r.annotations?.length) {
        for(const ann of r.annotations) {
          print(`  Defect Marker: (${Math.round(ann.x)}%, ${Math.round(ann.y)}%)${ann.label?` - ${ann.label}`:""}`,9,false);
        }
      }
      for(const id of r.evidence_ids) await evidence(id,`${r.item} - ${r.label}`,r.annotations);
    }
    if(s.comparison?.diffs?.length) {
      print("Comparison differences (max - min):",11,true);
      for(const d of s.comparison.diffs) {
        print(`  ${d.label}: ${d.display_diff}${d.max_minus_min!==null && d.unit?" "+d.unit:""}`);
      }
    }
    if(s.comparison?.order_shots?.length) {
      print("Side-by-Side Comparison Photos:",11,true);
      for(const shot of s.comparison.order_shots) {
        await evidence(shot.media_id,`Comparison - ${shot.code}`);
      }
    }
    y-=10;
  }
  const notInspected=snapshot.not_inspected?.length?snapshot.not_inspected:DEFAULT_NOT_INSPECTED;
  section(snapshot.sections.length);
  for(const line of notInspected) {
    print(`  - ${line}`,9,false);
  }
  const totalPages=pages.length;
  pages.forEach((p,idx)=>{
    paint(p,`QC Warehouse | ${snapshot.report_no} v${version} | Page ${idx+1} of ${totalPages} | Findings apply only to the samples received.`,
      left,28,8,false,rgb(.35,.42,.46));
  });
  return Buffer.from(await doc.save());
}

export const APPAREL_SUBCATEGORY_TEMPLATES = {
  tops: {
    code: "apparel-tops-inspection",
    subcategory: "tops",
    title: { en: "Tops & Knitwear Inspection", zh: "上衣/针织衫专项质检" },
    content: {
      measurement_policy: { attempts: 2, extra_attempt_on_difference: true, threshold_by_unit: { cm: 0.5, g: 1 } },
      measure_conditions: "Garment laid flat on standard inspection table without stretching; relaxed for 15 minutes; steel tape calibrated to 0.1 cm.",
      diagram: "/diagrams/tops.svg",
      parts: [
        { code: "collar", label: "Collar / Neckband (领口)" },
        { code: "shoulder_left", label: "Left Shoulder Seam (左肩缝)" },
        { code: "shoulder_right", label: "Right Shoulder Seam (右肩缝)" },
        { code: "chest_front", label: "Front Chest Panel (前胸幅)" },
        { code: "back_panel", label: "Back Panel (后背幅)" },
        { code: "sleeve_left", label: "Left Sleeve & Cuff (左袖/袖口)" },
        { code: "sleeve_right", label: "Right Sleeve & Cuff (右袖/袖口)" },
        { code: "side_seam", label: "Side Seam (侧缝)" },
        { code: "hem", label: "Bottom Hem (下摆)" },
        { code: "care_label", label: "Main / Care Label (主唛/洗水唛)" },
      ],
      shots: [
        { code: "front_full", name: "Front Full Flat Lay", zh: "正面平铺全景", required: true },
        { code: "back_full", name: "Back Full Flat Lay", zh: "背面平铺全景", required: true },
        { code: "collar_label", name: "Collar & Size/Brand Label", zh: "领口与主唛微距", required: true },
        { code: "care_label_shot", name: "Care & Composition Label", zh: "洗水唛与成分标", required: true },
        { code: "inside_seams", name: "Interior Seam & Overlock", zh: "内里缝线与包边", required: true },
        { code: "chest_tape_shot", name: "Chest Width Tape Photo", zh: "胸宽拉尺实拍", required: true },
      ],
      checks: [
        { key: "body_length_cm", label: "Front Body Length HPS", zh: "前衣长 (肩顶至下摆)", kind: "measurement", type: "number", unit: "cm", precision: 0.1, retry_threshold: 0.5, diagram: "/diagrams/tops.svg", required: true, evidence: false, method: "Measure from High Point Shoulder (HPS) vertically down to bottom hem." },
        { key: "chest_flat_cm", label: "1/2 Chest Width Flat", zh: "平铺半胸围", kind: "measurement", type: "number", unit: "cm", precision: 0.1, retry_threshold: 0.5, derived: { circumference_cm: "2x" }, diagram: "/diagrams/tops.svg", required: true, evidence: false, method: "Measure straight across chest 2.5cm below armhole seam." },
        { key: "shoulder_width_cm", label: "Shoulder Width", zh: "肩宽", kind: "measurement", type: "number", unit: "cm", precision: 0.1, retry_threshold: 0.5, diagram: "/diagrams/tops.svg", required: true, evidence: false, method: "Measure straight from left shoulder point to right shoulder point." },
        { key: "sleeve_length_cm", label: "Sleeve Length", zh: "袖长", kind: "measurement", type: "number", unit: "cm", precision: 0.1, retry_threshold: 0.5, diagram: "/diagrams/tops.svg", required: true, evidence: false, method: "Measure from shoulder seam apex along outer sleeve fold to cuff edge." },
        { key: "hem_flat_cm", label: "1/2 Bottom Hem Width", zh: "平铺下摆宽", kind: "measurement", type: "number", unit: "cm", precision: 0.1, retry_threshold: 0.5, derived: { circumference_cm: "2x" }, diagram: "/diagrams/tops.svg", required: true, evidence: false, method: "Measure straight across bottom sweep from left edge to right edge." },
        { key: "neck_opening_cm", label: "Neck Opening Width", zh: "领口宽", kind: "measurement", type: "number", unit: "cm", precision: 0.1, retry_threshold: 0.5, diagram: "/diagrams/tops.svg", required: true, evidence: false, method: "Measure inside seam-to-seam across collar opening." },
        { key: "unit_weight_g", label: "Garment Unit Weight", zh: "单件克重", kind: "measurement", type: "number", unit: "g", precision: 0.1, retry_threshold: 1.0, required: true, evidence: false, method: "Weigh single garment unpacked on calibrated digital scale." },
        { key: "workmanship_seams", label: "Seam & Stitching Workmanship", zh: "车缝与线头外观", kind: "observation", type: "text", required: true, evidence: false, parts: ["collar", "shoulder_left", "shoulder_right", "sleeve_left", "sleeve_right", "side_seam", "hem"], method: "Inspect collar, cuffs, armholes, side seams, and hem for skipped stitches, puckering, or loose threads." },
        { key: "fabric_surface", label: "Fabric Surface & Stains", zh: "面料外观与污渍", kind: "observation", type: "text", required: true, evidence: false, parts: ["chest_front", "back_panel", "sleeve_left", "sleeve_right"], method: "Check front/back panels under D65 light for oil stains, holes, snags, or shading." },
        { key: "label_marking_check", label: "Label & Size Marking Accuracy", zh: "唛头与尺码核对", kind: "observation", type: "text", required: true, evidence: false, parts: ["collar", "care_label"], method: "Verify main label, size tag, and care label match order declaration." },
      ],
    },
  },
  bottoms: {
    code: "apparel-bottoms-inspection",
    subcategory: "bottoms",
    title: { en: "Bottoms, Pants & Leggings Inspection", zh: "裤装/紧身裤专项质检" },
    content: {
      measurement_policy: { attempts: 2, extra_attempt_on_difference: true, threshold_by_unit: { cm: 0.5, g: 1 } },
      measure_conditions: "Garment laid flat on standard inspection table without stretching; relaxed for 15 minutes; steel tape calibrated to 0.1 cm.",
      diagram: "/diagrams/bottoms.svg",
      parts: [
        { code: "waistband", label: "Waistband (腰头)" },
        { code: "crotch_gusset", label: "Crotch / Gusset Seam (裆部/三角裤裆)" },
        { code: "hip_panel", label: "Hip / Seat Panel (臀围区)" },
        { code: "thigh_left", label: "Left Thigh & Inseam (左大腿/内长缝)" },
        { code: "thigh_right", label: "Right Thigh & Inseam (右大腿/内长缝)" },
        { code: "outseam", label: "Outer Side Seam (外侧缝)" },
        { code: "leg_opening", label: "Leg Opening / Ankle Cuff (脚口)" },
        { code: "care_label", label: "Size / Care Label (尺码/洗水唛)" },
      ],
      shots: [
        { code: "front_full", name: "Front Full Flat Lay", zh: "裤装正面平铺全景", required: true },
        { code: "back_full", name: "Back Full Flat Lay", zh: "裤装背面平铺全景", required: true },
        { code: "waistband_label", name: "Waistband & Inner Print/Label", zh: "腰头与尺码唛微距", required: true },
        { code: "crotch_gusset_shot", name: "Crotch Gusset Flatlock Seam", zh: "裆部四针六线缝合微距", required: true },
        { code: "waist_inseam_tape", name: "Waist & Inseam Tape Photo", zh: "腰围与内长拉尺实拍", required: true },
      ],
      checks: [
        { key: "waist_flat_cm", label: "1/2 Waist Width Relaxed", zh: "平铺半腰围", kind: "measurement", type: "number", unit: "cm", precision: 0.1, retry_threshold: 0.5, derived: { circumference_cm: "2x" }, diagram: "/diagrams/bottoms.svg", required: true, evidence: false, method: "Align front and back top edges of waistband; measure straight across." },
        { key: "hip_flat_cm", label: "1/2 Hip Width Flat", zh: "平铺半臀围", kind: "measurement", type: "number", unit: "cm", precision: 0.1, retry_threshold: 0.5, derived: { circumference_cm: "2x" }, diagram: "/diagrams/bottoms.svg", required: true, evidence: false, method: "Measure straight across hip at 18cm below top of waistband (or 5cm above crotch)." },
        { key: "front_rise_cm", label: "Front Rise incl. Waistband", zh: "前浪长", kind: "measurement", type: "number", unit: "cm", precision: 0.1, retry_threshold: 0.5, diagram: "/diagrams/bottoms.svg", required: true, evidence: false, method: "Measure from top center of front waistband along seam to crotch intersection." },
        { key: "back_rise_cm", label: "Back Rise incl. Waistband", zh: "后浪长", kind: "measurement", type: "number", unit: "cm", precision: 0.1, retry_threshold: 0.5, diagram: "/diagrams/bottoms.svg", required: true, evidence: false, method: "Measure from top center of back waistband along seam to crotch intersection." },
        { key: "inseam_cm", label: "Inseam Length", zh: "内长/裤内长", kind: "measurement", type: "number", unit: "cm", precision: 0.1, retry_threshold: 0.5, diagram: "/diagrams/bottoms.svg", required: true, evidence: false, method: "Measure from crotch seam intersection along inner leg seam to bottom ankle opening." },
        { key: "outseam_cm", label: "Outseam Total Length", zh: "外裤长", kind: "measurement", type: "number", unit: "cm", precision: 0.1, retry_threshold: 0.5, diagram: "/diagrams/bottoms.svg", required: true, evidence: false, method: "Measure from top outer edge of waistband along side to leg opening." },
        { key: "leg_opening_flat_cm", label: "1/2 Leg Opening Width", zh: "平铺半脚口宽", kind: "measurement", type: "number", unit: "cm", precision: 0.1, retry_threshold: 0.5, derived: { circumference_cm: "2x" }, diagram: "/diagrams/bottoms.svg", required: true, evidence: false, method: "Measure straight across bottom ankle/leg opening." },
        { key: "unit_weight_g", label: "Garment Unit Weight", zh: "单件克重", kind: "measurement", type: "number", unit: "g", precision: 0.1, retry_threshold: 1.0, required: true, evidence: false, method: "Weigh single pants/leggings unpacked on calibrated digital scale." },
        { key: "crotch_flatlock_check", label: "Crotch Gusset & Flatlock Seam", zh: "裆部拼缝与四针六线", kind: "observation", type: "text", required: true, evidence: false, parts: ["waistband", "crotch_gusset", "thigh_left", "thigh_right", "outseam", "leg_opening"], method: "Inspect crotch gusset and flatlock seams under gentle hand tension for grinning or skipped stitches." },
        { key: "fabric_surface", label: "Fabric Surface & Elasticity Feel", zh: "面料外观与对称度", kind: "observation", type: "text", required: true, evidence: false, parts: ["hip_panel", "thigh_left", "thigh_right", "leg_opening"], method: "Inspect for snags, dye streaks, oil marks, or uneven leg symmetry." },
      ],
    },
  },
  sports_bra: {
    code: "apparel-sports-bra-inspection",
    subcategory: "sports_bra",
    title: { en: "Sports Bra & Intimate Activewear Inspection", zh: "运动内衣专项质检" },
    content: {
      measurement_policy: { attempts: 2, extra_attempt_on_difference: true, threshold_by_unit: { cm: 0.5, g: 1 } },
      measure_conditions: "Garment laid flat on standard inspection table with removable cups flat inside; steel tape calibrated to 0.1 cm.",
      diagram: "/diagrams/sports_bra.svg",
      parts: [
        { code: "strap_left", label: "Left Shoulder Strap (左肩带)" },
        { code: "strap_right", label: "Right Shoulder Strap (右肩带)" },
        { code: "neckline_binding", label: "Neckline / Armhole Binding (领圈/袖笼包边)" },
        { code: "cup_lining", label: "Inner Cup Lining & Pad Opening (胸垫内胆与插口)" },
        { code: "removable_pads", label: "Removable Bra Pads Pair (可拆卸胸垫对)" },
        { code: "underbust_band", label: "Underbust Elastic Band (下扒松紧带)" },
        { code: "back_strap_cross", label: "Back Cross / Clasp Area (后背交叉带/背扣)" },
      ],
      shots: [
        { code: "front_full", name: "Front Full Flat Lay", zh: "运动内衣正面平铺", required: true },
        { code: "back_full", name: "Back Full Flat Lay", zh: "运动内衣背面平铺", required: true },
        { code: "inner_lining_pads", name: "Inner Cup Lining & Pads Removed", zh: "内胆及胸垫取出同框照", required: true },
        { code: "underbust_tape", name: "Underbust Band Tape Photo", zh: "下扒宽拉尺实拍", required: true },
      ],
      checks: [
        { key: "bust_flat_cm", label: "1/2 Bust Width Flat", zh: "平铺半胸围", kind: "measurement", type: "number", unit: "cm", precision: 0.1, retry_threshold: 0.5, derived: { circumference_cm: "2x" }, diagram: "/diagrams/sports_bra.svg", required: true, evidence: false, method: "Measure straight across fullest part of chest 2cm below armhole." },
        { key: "underbust_flat_cm", label: "1/2 Underbust Band Relaxed", zh: "平铺半下扒宽", kind: "measurement", type: "number", unit: "cm", precision: 0.1, retry_threshold: 0.5, derived: { circumference_cm: "2x" }, diagram: "/diagrams/sports_bra.svg", required: true, evidence: false, method: "Measure straight across bottom edge of elastic underbust band relaxed." },
        { key: "strap_to_hem_cm", label: "Total Length HPS to Underbust", zh: "肩带顶点至下扒总长", kind: "measurement", type: "number", unit: "cm", precision: 0.1, retry_threshold: 0.5, diagram: "/diagrams/sports_bra.svg", required: true, evidence: false, method: "Measure vertically from top of shoulder strap to bottom edge of underbust band." },
        { key: "center_front_height_cm", label: "Center Front Height", zh: "前中高度", kind: "measurement", type: "number", unit: "cm", precision: 0.1, retry_threshold: 0.5, diagram: "/diagrams/sports_bra.svg", required: true, evidence: false, method: "Measure vertically from center front neckline down to bottom edge of band." },
        { key: "band_height_cm", label: "Underbust Elastic Band Height", zh: "下扒松紧带高度", kind: "measurement", type: "number", unit: "cm", precision: 0.1, retry_threshold: 0.3, diagram: "/diagrams/sports_bra.svg", required: true, evidence: false, method: "Measure vertical height of bottom elastic band." },
        { key: "unit_weight_g", label: "Garment Unit Weight incl. Pads", zh: "含胸垫单件克重", kind: "measurement", type: "number", unit: "g", precision: 0.1, retry_threshold: 1.0, required: true, evidence: false, method: "Weigh sports bra with both pads inserted on digital scale." },
        { key: "pad_symmetry_check", label: "Removable Pads Symmetry & Smoothness", zh: "胸垫对称度与平整度", kind: "observation", type: "text", required: true, evidence: false, parts: ["cup_lining", "removable_pads"], method: "Remove pads to inspect for creases, delamination, size mismatch, or rough pocket openings." },
        { key: "strap_bar_tack_check", label: "Strap Reinforcement & Binding Seams", zh: "肩带打枣加固与包边车缝", kind: "observation", type: "text", required: true, evidence: false, parts: ["strap_left", "strap_right", "neckline_binding", "underbust_band", "back_strap_cross"], method: "Check strap joints, elastic band recovery, and binding seams for skipped stitches." },
      ],
    },
  },
} as const;

export async function publishReport(db:DB,id:string) {
  const first=await one(db,`select o.org_id from report_versions v join reports r on r.id=v.report_id join orders o on o.id=r.order_id where v.id=$1`,[id]);
  await lock(db,"org:"+first.org_id);
  const v=await one(db,`select v.*,o.org_id,o.id order_id,o.state order_state,o.submission_snapshot, r.published_version
    from report_versions v join reports r on r.id=v.report_id join orders o on o.id=r.order_id where v.id=$1 for update of v,r,o`,[id]);
  if(v.state!=="qa_approved")return;
  const amendment=v.snapshot.amends_version!==undefined;
  if(amendment)guard(v.snapshot.amends_version===v.published_version,"VERSION_CONFLICT","The published report has changed.");
  else if(v.order_state==="cancelled"||v.snapshot.quote_id!==v.submission_snapshot?.quote_id)return;
  guard((amendment||v.order_state==="qa_review") && !(await db.query("select 1 from order_blocks where order_id=$1 and resolved_at is null",[v.order_id])).rowCount,
    "REPORT_BLOCKED","Report is temporarily blocked.");
  await assertOriginalPaidScopeValid(db,v.order_id,{version_id:id});
  const c=await legacyCandidate(db,v,v.revision-1);
  if(!c && !v.pdf_sha256) {
    // Pre-migration approvals had no reviewable PDF. Return only an affected
    // pending version to review; never regenerate or mutate historical bytes.
    await db.query("update report_versions set state='submitted',revision=revision+1,reviewed_by=null,reviewed_at=null where id=$1",[id]);
    await audit(db,null,"report_candidate_review_required","report_versions",id,{previous_reviewer:v.reviewed_by});
    return;
  }
  guard(c && c.pdf_sha256===v.pdf_sha256 && c.renderer_version===v.renderer_version
    && (await db.query("select 1 from legacy_report_candidate_reads where candidate_id=$1 and reviewer_id=$2",[c.id,v.reviewed_by])).rowCount,
    "REPORT_QA_DRIFT_DETECTED","Only independently reviewed candidate bytes can be published.",409);
  const key="reports/"+id+".pdf";
  await db.query("insert into private_files(key,data,mime) values($1,$2,'application/pdf')",[key,c.pdf_bytes]);
  if(v.published_version) await db.query("update report_versions set state='superseded' where report_id=$1 and version=$2 and state='published'",[v.report_id,v.published_version]);
  await db.query(`update report_versions set state='published',pdf_key=$2,pdf_sha256=$3,published_at=now(),revision=revision+1 where id=$1`,[id,key,c.pdf_sha256]);
  await db.query("update reports set published_version=$2,current_version=$2 where id=$1",[v.report_id,v.version]);
  if(!amendment) {
    await db.query(`update inspection_tasks t set state='QA_APPROVED',revision=t.revision+1 from order_lines l
      where t.order_line_id=l.id and l.order_id=$1 and t.state='SUBMITTED'`,[v.order_id]);
    await db.query(`update reference_reservations r set released_at=now() from inspection_groups g,order_lines l
      where r.group_id=g.id and g.order_line_id=l.id and l.order_id=$1 and r.released_at is null`,[v.order_id]);
    await db.query("update orders set state='report_ready',report_published_at=now(),revision=revision+1 where id=$1",[v.order_id]);
    const {startLegacyReportStorage}=await import("./ordinary-storage");
    await startLegacyReportStorage(db,{orgId:v.org_id,orderId:v.order_id,versionId:v.id,actorId:v.reviewed_by});
  }
  await audit(db,null,"publish_report","report_versions",id,candidateInfo(c));
  await event(db,amendment?"report.amended":"report.published",{order_id:v.order_id,version:v.version});
}
export async function readReport(db:DB,actor:Actor,orderId:string,version?:number) {
  const org=organization(actor);
  return one(db,`select v.id,v.version,v.state,v.snapshot,v.published_at,v.pdf_key,v.pdf_sha256,v.amend_reason,
    (select jsonb_agg(jsonb_build_object('version',h.version,'state',h.state,'published_at',h.published_at,'amend_reason',h.amend_reason)
      order by h.version desc) from report_versions h where h.report_id=r.id and h.state in ('published','superseded')) versions
    from orders o join reports r on r.order_id=o.id join report_versions v on v.report_id=r.id
    where o.id=$1 and o.org_id=$2 and v.version=coalesce($3,r.published_version) and v.state in ('published','superseded')`,[orderId,org,version??null]);
}
