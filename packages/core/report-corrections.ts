import { z } from "zod";
import type { DB } from "../db";
import { requireCustomerActive, requireStaffMfa } from "./auth";
import { audit, guard, organization, Problem, uuid, type Actor } from "./common";
import { assertWarehouseAccess, resolveScopedWarehouses } from "./label-templates";
import { canRequestOrderReinspection } from "./operations";
import { pauseOrResumeOrderStorageForPlatformRework } from "./ordinary-storage";
import { computeEffectiveStaffPermissions, requireStaffPermission } from "./rbac-admin";
import { canonicalJson } from "./report-facts";
import { authorizeReinspection, closeReinspectionJobs, reinspectionSummarySql, requireIndependentReinspectionQa } from "./report-reinspection";
import { recordPostClosureEventInternal } from "./post-closure-events";
import { createPlatformReworkZeroObligation } from "./unified-receivables";

export const CORRECTION_KINDS = [
  "editorial_errata",
  "major_factual_error",
  "wrong_identity_binding",
  "wrong_media_or_leak",
  "reinspection_required",
] as const;
export type CorrectionKind = (typeof CORRECTION_KINDS)[number];

export const CORRECTION_SEVERITIES = ["minor", "major", "critical"] as const;
export type CorrectionSeverity = (typeof CORRECTION_SEVERITIES)[number];

export const CORRECTION_RESPONSIBILITIES = [
  "platform_error",
  "customer_requested",
  "external_change",
] as const;
export type CorrectionResponsibility = (typeof CORRECTION_RESPONSIBILITIES)[number];

export const CORRECTION_STATUSES = [
  "open",
  "investigating",
  "reinspection_in_progress",
  "awaiting_qa_revision",
  "revoked",
  "superseded",
  "closed_with_limitations",
] as const;
export type CorrectionStatus = (typeof CORRECTION_STATUSES)[number];

export const EXTERNAL_RECALL_DISCLAIMER_EN =
  "Notice: Online report share links have been invalidated immediately and public QR verification reflects the current report status. Previously downloaded PDF files or third-party copies outside the platform cannot be recalled remotely.";

export const EXTERNAL_RECALL_DISCLAIMER_ZH =
  "重要提示：本报告线上分享链接已即时失效，公开扫码核验页亦已同步展示最新状态；此前已下载的离线 PDF 文件及站外第三方转发副本无法由平台强制撤回。";

export const openReportCorrectionSchema = z.object({
  business_report_id: z.string().uuid(),
  affected_release_id: z.string().uuid().optional(),
  correction_kind: z.enum(CORRECTION_KINDS),
  severity: z.enum(CORRECTION_SEVERITIES),
  responsibility: z.enum(CORRECTION_RESPONSIBILITIES),
  reason: z.string().trim().min(3).max(1000),
  scope_summary: z.string().trim().max(1000).optional().default(""),
  assigned_to: z.string().uuid().optional(),
});

export const approveRevocationSchema = z.object({
  reason: z.string().trim().min(3).max(600).optional(),
});

export const initiateReinspectionSchema = z.object({
  authorize: z.boolean().optional(),
  note: z.string().trim().max(600).optional(),
});

export const resolveBenchmarkImpactSchema = z.object({
  decision: z.enum(["restore", "retire"]),
  resolution_note: z.string().trim().min(3).max(600),
});

export const completeCorrectionRevisionSchema = z.object({
  new_release_id: z.string().uuid(),
  resolution_note: z.string().trim().min(2).max(1000).optional(),
});

export const closeOutboundLimitationSchema = z.object({
  limitation_reason: z.string().trim().min(3).max(600),
  resolution_note: z.string().trim().min(3).max(1000),
});

export const listCorrectionCasesSchema = z.object({
  business_report_id: z.string().uuid().optional(),
  status: z.enum(CORRECTION_STATUSES).optional(),
});

type CorrectionCaseRow = {
  id: string;
  case_code: string;
  org_id: string;
  business_report_id: string;
  order_id: string;
  affected_release_id: string;
  affected_fact_version_id: string;
  correction_kind: CorrectionKind;
  severity: CorrectionSeverity;
  responsibility: CorrectionResponsibility;
  status: CorrectionStatus;
  reason: string;
  scope_summary: string;
  physical_custody_at_open: "in_warehouse" | "partially_outbound" | "fully_outbound";
  reinspection_blocked_reason: string | null;
  rework_obligation_id: string | null;
  paused_clock_ids: string[];
  frozen_item_ids: string[];
  frozen_benchmark_ids: string[];
  revoked_share_ids: string[];
  new_release_id: string | null;
  resolution_note: string | null;
  opened_by: string;
  assigned_to: string | null;
  revoked_at: string | null;
  revoked_by: string | null;
  revoked_approved_by: string | null;
  closed_by: string | null;
  closed_at: string | null;
  created_at: string;
  updated_at: string;
};

async function requireCorrectionStaffOpen(db: DB, actor: Actor) {
  guard(actor.kind === "staff", "FORBIDDEN", "Staff account required.", 403);
  if (actor.roles.includes("super_admin")) return;
  const effective = await computeEffectiveStaffPermissions(db, actor);
  const allowed = ["qc.qa_approve", "qc.qa_reject", "report.facts_read"];
  guard(
    allowed.some((perm) => effective.permissions.includes(perm as never)),
    "FORBIDDEN",
    "Permission to manage report corrections is required.",
    403,
  );
}

async function requireCorrectionStaffRead(db: DB, actor: Actor) {
  guard(actor.kind === "staff", "FORBIDDEN", "Staff account required.", 403);
  if (actor.roles.includes("super_admin")) return;
  const effective = await computeEffectiveStaffPermissions(db, actor);
  const allowed = [
    "qc.qa_approve",
    "qc.qa_reject",
    "report.facts_read",
    "report.locale_supplement",
    "storage.clock_manage",
  ];
  guard(
    allowed.some((perm) => effective.permissions.includes(perm as never)),
    "FORBIDDEN",
    "Permission to inspect report corrections is required.",
    403,
  );
}

// A Golden Matching task belongs to a group. Unlike a comparison it freezes
// the locked benchmark and each measured component, not comparison.members.
// Follow only this release's task, group, plan and result. The source benchmark,
// a different batch and custody-only items are never commissioned units.
const goldenMeasurementsSql = `
  select distinct t.id task_id, gm.assignment_id, unit.id item_id
    from inspection_tasks t
    join inspection_groups g on g.id=t.group_id and g.order_line_id=br.order_line_id and g.purpose='reference_match'
    join group_members gm on gm.group_id=g.id and gm.order_line_id=g.order_line_id
    join compiled_task_batches b on b.id=t.compiled_batch_id and b.plan_version_id=t.sampling_plan_version_id
      and b.org_id=br.org_id and b.order_id=br.order_id and b.order_line_id=br.order_line_id and b.service_type='reference_match'
    join sampling_plan_items spi on spi.plan_version_id=b.plan_version_id and spi.org_id=b.org_id and spi.order_line_id=b.order_line_id
      and spi.assignment_id=gm.assignment_id and spi.selection_role in ('selected_for_inspection','replacement_in')
    join order_line_item_links link on link.id=gm.assignment_id and link.org_id=b.org_id and link.order_line_id=b.order_line_id
      and link.item_id=spi.warehouse_item_id and link.unlinked_at is null
    join warehouse_items unit on unit.id=link.item_id and unit.org_id=link.org_id
   where br.report_kind='golden_sample_matching' and f.facts->>'report_kind'=br.report_kind
     and t.order_line_id=br.order_line_id and (br.compiled_batch_id is null or b.id=br.compiled_batch_id)
     and f.facts->'tasks' @> jsonb_build_array(jsonb_build_object('id',t.id,'group_id',g.id,'warehouse_item_id',null))
     and f.facts#>>'{sampling_disclosure,plan_version_id}'=b.plan_version_id::text
     and (f.facts#>'{sampling_disclosure,inspected_item_codes}') ? unit.code
     and not (f.facts#>'{sampling_disclosure,uninspected_custody_items}' @> jsonb_build_array(jsonb_build_object('warehouse_item_id',unit.id)))
     and (f.facts#>'{golden_benchmark,reference_ids}') ? g.reference_id::text
     and exists (
       select 1 from jsonb_array_elements(case when jsonb_typeof(f.facts#>'{golden_benchmark,benchmarks}')='array'
         then f.facts#>'{golden_benchmark,benchmarks}' else '[]'::jsonb end) bench
       where bench->>'reference_sample_id'=g.reference_id::text and bench->>'item_id'<>unit.id::text
         and bench->>'id' is not null and bench->>'version' is not null and length(bench->>'archived_measurement_spec_hash')>0
         and f.facts#>'{golden_benchmark,locked_benchmarks}' @> jsonb_build_array(jsonb_build_object(
           'benchmark_id',bench->>'id','version',bench->'version','archived_measurement_spec_hash',bench->>'archived_measurement_spec_hash'))
     )
     and exists (
       select 1 from inspection_results ir where ir.component in (unit.id::text,unit.code)
         and (ir.task_id=t.id or exists (
           select 1 from report_reinspection_tasks rt join report_correction_cases prior on prior.id=rt.correction_case_id
           where rt.task_id=ir.task_id and rt.source_task_id=t.id and rt.source_assignment_id=gm.assignment_id
             and rt.warehouse_item_id=unit.id and prior.business_report_id=br.id and prior.org_id=br.org_id
         ))
         and ir.status='RECORDED' and ir.typed_value is not null and ir.typed_value<>'null'::jsonb
         and f.facts->'inspection_results' @> jsonb_build_array(jsonb_build_object(
           'id',ir.id,'task_id',ir.task_id,'component',ir.component,'status',ir.status,'typed_value',ir.typed_value))
     )`;

export const frozenReportItemSql = `(case when br.report_kind='golden_sample_matching' then
    exists (select 1 from (${goldenMeasurementsSql}) measured where measured.assignment_id=a.id)
  else f.facts='{}'::jsonb or f.facts->'tasks' @> jsonb_build_array(jsonb_build_object('warehouse_item_id',a.item_id))
    or f.facts#>'{comparison,members}' @> jsonb_build_array(jsonb_build_object('item_id',a.item_id))
  end)`;

// The published fact, not another line of the same order, defines the warehouse.
// Scoped roles must not inherit unrestricted access from a missing/conflicting warehouse.
export const reportWarehouseSql = `(
  select case when count(distinct wh)=1 then min(wh) end from (
    select f.facts#>>'{scope,warehouse_id}' wh
    union all select b.warehouse_id::text from compiled_task_batches b
      where b.id=br.compiled_batch_id and b.order_line_id=br.order_line_id and b.org_id=br.org_id
    union all select t.warehouse_id::text from inspection_tasks t
      where t.order_line_id=br.order_line_id and (br.compiled_batch_id is null or t.compiled_batch_id=br.compiled_batch_id)
        and (f.facts='{}'::jsonb or f.facts->'tasks' @> jsonb_build_array(jsonb_build_object('id',t.id)))
    union all select coalesce(loc.warehouse_id,p.warehouse_id)::text
      from order_line_item_links a join warehouse_items w on w.id=a.item_id and w.org_id=a.org_id
      left join storage_locations loc on loc.id=w.location_id
      left join packages p on p.id=w.package_id and p.org_id=a.org_id
      where a.order_line_id=br.order_line_id and a.org_id=br.org_id and a.unlinked_at is null
        and ${frozenReportItemSql}
  ) sources
)`;

async function requireCaseWarehouse(db:DB, actor:Actor, c:CorrectionCaseRow) {
  const warehouse=(await db.query<{wh:string|null}>(
    `select ${reportWarehouseSql} wh from report_business_reports br
      join report_fact_versions f on f.business_report_id=br.id and f.org_id=br.org_id
      where br.id=$1 and f.id=$2 and br.order_id=$3 and br.org_id=$4`,
    [c.business_report_id,c.affected_fact_version_id,c.order_id,c.org_id],
  )).rows[0];
  await requireWarehouse(db,actor,warehouse?.wh);
}

async function requireWarehouse(db:DB,actor:Actor,wh:string|null|undefined) {
  if (wh) return assertWarehouseAccess(db,actor,wh);
  guard(await resolveScopedWarehouses(db,actor)===null,"WAREHOUSE_SCOPE_DENIED","Cannot verify this report's warehouse.",403);
}

function requireSource(condition:unknown): asserts condition {
  guard(condition,"INVALID_CORRECTION_TARGET","Confirm the original report version, linked samples and current custody before proceeding.",409);
}

type ReportTarget = {id:string;org_id:string;order_id:string;order_line_id:string;compiled_batch_id:string|null};
type RequestedItems = {itemIds: string[]; ticketId: string};
type TicketSource = RequestedItems | {ticketId:string; itemIds?:never; reviewOnly?:true};

// Following up on a closed case does not grant new physical work. Only the
// original one-sample request or the bounded order-level request can carry it.
export function followUpNeedsReinspectionApproval(details:Record<string,unknown>) {
  if (!details.follow_up_of_ticket_id) return false;
  if (details.after_sales_kind==="re_inspect")
    return !z.array(z.uuid()).min(1).safeParse(details.reinspection_item_ids).success;
  return !(details.report_review_intent==="reinspection_request" && details.affected_release_id
    && details.business_report_id && details.warehouse_item_id);
}
const assignmentFacts = z.object({
  scope:z.object({org_id:z.uuid(),order_id:z.uuid(),order_line_id:z.uuid(),compiled_batch_id:z.uuid().nullable()}),
  tasks:z.array(z.object({id:z.uuid(),warehouse_item_id:z.uuid().nullable(),group_id:z.uuid().nullable()})).min(1),
  comparison:z.object({members:z.array(z.object({assignment_id:z.uuid(),item_id:z.uuid()}))}).nullish(),
});

async function collectReportCustody(db:DB,reportId:string,releaseId:string,requested?:RequestedItems,existing?:CorrectionCaseRow) {
  const source=(await db.query<ReportTarget & {
    quantity:number;facts:unknown;fact_version_id:string;scope_ids:string[]|null;
    report_kind:string;measured:{task_id:string;assignment_id:string;item_id:string}[]|null;
  }>(
    `select br.id,br.org_id,br.order_id,br.order_line_id,br.compiled_batch_id,l.quantity,r.fact_version_id,br.report_kind,
       case when br.report_kind='golden_sample_matching' then
         (select jsonb_agg(m) from (${goldenMeasurementsSql}) m) end measured,
       case when f.facts='{}'::jsonb then f.facts else jsonb_build_object(
         'scope',f.facts->'scope','tasks',f.facts->'tasks','comparison',f.facts->'comparison') end facts,
       (select a.after->'scoped_item_ids' from audit_events a where a.action='report_correction_opened'
          and a.entity_type='report_correction_case' and a.entity_id=$3 and a.actor_type='staff'
          and a.after->>'affected_release_id'=r.id::text and a.after->>'business_report_id'=br.id::text) scope_ids
     from report_business_reports br
     join order_lines l on l.id=br.order_line_id and l.org_id=br.org_id and l.order_id=br.order_id
     join report_publish_releases r on r.business_report_id=br.id and r.org_id=br.org_id and r.order_id=l.order_id
     join report_fact_versions f on f.id=r.fact_version_id and f.business_report_id=br.id
       and f.org_id=br.org_id and f.fact_hash=r.fact_hash
     where br.id=$1 and r.id=$2 for share of l`,[reportId,releaseId,existing?.id??null],
  )).rows[0];
  requireSource(source && (!existing || (source.org_id===existing.org_id && source.order_id===existing.order_id &&
    source.fact_version_id===existing.affected_fact_version_id)));

  const legacy=source.facts && typeof source.facts==="object" && !Object.keys(source.facts).length;
  const golden=source.report_kind==="golden_sample_matching";
  if(golden) requireSource(!legacy && source.measured?.length);
  const ids=new Set<string>();
  if (!legacy) {
    const parsed=assignmentFacts.safeParse(source.facts);
    requireSource(parsed.success);
    const {scope,tasks,comparison}=parsed.data;
    requireSource(scope.org_id===source.org_id && scope.order_id===source.order_id &&
      scope.order_line_id===source.order_line_id && scope.compiled_batch_id===source.compiled_batch_id);
    // Match every frozen task to its own assignment or comparison group; a
    // carton-only task and uninspected custody rows do not grant sample rights.
    const linked=(await db.query<{id:string;group_id:string|null;assignment_id:string|null;item_id:string|null;origin_id:string|null}>(
      `select t.id,t.group_id,a.id assignment_id,a.item_id,rt.source_task_id origin_id from inspection_tasks t
        left join report_reinspection_tasks rt on rt.task_id=t.id
        left join group_members gm on gm.group_id=t.group_id
        left join order_line_item_links a on a.id=coalesce(gm.assignment_id,t.assignment_id)
          and a.order_line_id=t.order_line_id and a.org_id=$3 and a.unlinked_at is null
        where t.id=any($1::uuid[]) and t.order_line_id=$2 and ($4::uuid is null or t.compiled_batch_id=$4)
        for share of t`,[tasks.map(t=>t.id),source.order_line_id,source.org_id,source.compiled_batch_id],
    )).rows;
    for(const task of tasks) {
      const items=linked.filter(x=>x.id===task.id && x.group_id===task.group_id);
      requireSource(items.length);
      // A prior recheck job is not a new commissioned member. Follow the
      // original group below and verify this association after resolving it.
      if(items[0]!.origin_id) continue;
      if(golden) requireSource(task.group_id && !task.warehouse_item_id);
      if(task.warehouse_item_id) {
        requireSource(items.some(x=>x.item_id===task.warehouse_item_id));
        ids.add(task.warehouse_item_id);
      }
      if(task.group_id) {
        for(const member of items) {
          // Group membership alone does not grant reinspection. A missing
          // measurement must not prevent another measured unit's correction.
          if(golden && !source.measured?.some(m=>m.task_id===task.id &&
            m.assignment_id===member.assignment_id && m.item_id===member.item_id)) continue;
          requireSource(member.item_id && (golden || comparison?.members.some(
            m=>m.assignment_id===member.assignment_id && m.item_id===member.item_id,
          )));
          ids.add(member.item_id);
        }
      }
    }
    for(const visit of linked.filter(row=>row.origin_id)) {
      requireSource(visit.item_id && ids.has(visit.item_id) &&
        tasks.some(t=>t.id===visit.id && t.warehouse_item_id===visit.item_id && !t.group_id) &&
        linked.some(t=>t.id===visit.origin_id && !t.origin_id && t.assignment_id===visit.assignment_id && t.item_id===visit.item_id));
    }
    requireSource(ids.size && (!comparison || comparison.members.every(m=>ids.has(m.item_id))));
  } else {
    // Pre-task snapshots: accept only a single unambiguous whole-line original,
    // assigned at publication. Never infer the members of a batch or sample set.
    requireSource(source.quantity===1 && !source.compiled_batch_id);
  }

  const authorized=requested?.itemIds??source.scope_ids;
  if(authorized) requireSource(authorized.length>0);
  const items=(await db.query<{item_id:string;custody_state:string}>(
    `select w.id item_id,w.custody_state from order_line_item_links a
      join warehouse_items w on w.id=a.item_id and w.org_id=a.org_id
      join report_publish_releases r on r.id=$3
      where a.order_line_id=$1 and a.org_id=$2 and a.unlinked_at is null and a.linked_at<=r.published_at
        and ($4::uuid[] is null or w.id=any($4))
      order by w.id for share of a,w`,[source.order_line_id,source.org_id,releaseId,legacy?null:[...ids]],
  )).rows;
  requireSource(items.length===(legacy?1:ids.size));
  const selected=items.filter(i=>!authorized||authorized.includes(i.item_id));
  requireSource(selected.length && selected.every(i=>["received","stored","outbound"].includes(i.custody_state)));
  if(source.scope_ids) requireSource(selected.length===source.scope_ids.length);
  const inWarehouseItemIds=selected.filter(i=>i.custody_state!=="outbound").map(i=>i.item_id);
  const allItemIds=selected.map(i=>i.item_id);
  const physicalCustody = !inWarehouseItemIds.length ? "fully_outbound" : inWarehouseItemIds.length===selected.length
    ? "in_warehouse" : "partially_outbound";
  return {allItemIds,inWarehouseItemIds,physicalCustody};
}

function caseCustody(db:DB,c:CorrectionCaseRow) {
  return collectReportCustody(db,c.business_report_id,c.affected_release_id,undefined,c);
}

// Older order-wide holds retain their original effect. Only a verified opening
// audit and its immutable report/release may narrow a correction block.
const certifiedCorrection = `select 1 from report_correction_cases rc
  join report_business_reports src on src.id=rc.business_report_id and src.org_id=rc.org_id and src.order_id=rc.order_id
  join report_publish_releases rel on rel.id=rc.affected_release_id and rel.business_report_id=src.id
    and rel.org_id=src.org_id and rel.order_id=src.order_id and rel.fact_version_id=rc.affected_fact_version_id
  join audit_events ae on ae.entity_id=rc.id and ae.entity_type='report_correction_case'
    and ae.action='report_correction_opened' and ae.actor_type='staff' and ae.actor_id=rc.opened_by
    and ae.after->>'affected_release_id'=rel.id::text and ae.after->>'business_report_id'=src.id::text
    and ae.after->'frozen_item_ids'=to_jsonb(rc.frozen_item_ids)
    and ae.after->>'scope_contract'='published_samples_v1' and jsonb_typeof(ae.after->'scoped_item_ids')='array'
  where rc.id::text=ob.object_key and rc.order_id=ob.order_id and cardinality(rc.frozen_item_ids)>0
    and (ae.after->'scoped_item_ids') @> to_jsonb(rc.frozen_item_ids)`;

export function activeDispatchBlockSql(item:"a.item_id"|"l.item_id") {
  return `(ob.reason<>'report_correction_freeze' or not exists(
    ${certifiedCorrection} and not ((ae.after->'scoped_item_ids') ? ${item}::text)
  ))`;
}

export function activePublishBlockSql() {
  return `(ob.reason<>'report_correction_freeze' or ($2::text<>'amendment' and not exists(
    ${certifiedCorrection} and exists(select 1 from report_business_reports target
      where target.id=$3 and target.org_id=src.org_id and target.order_id=src.order_id
      and (target.order_line_id<>src.order_line_id or target.compiled_batch_id<>src.compiled_batch_id))
  )))`;
}

async function revokeActiveSharesForReport(
  db: DB,
  businessReportId: string,
  factVersionId: string,
  actorId: string,
  revokeReason: string,
): Promise<Array<{ id: string; recipient_label: string | null }>> {
  const revoked = (
    await db.query<{ id: string; recipient_label: string | null }>(
      `UPDATE business_report_shares
       SET revoked_at = now(),
           revoked_by = $2,
           revoke_reason = $3
       WHERE business_report_id = $1
         AND revoked_at IS NULL
         AND release_id in (select id from report_publish_releases where business_report_id=$1 and fact_version_id=$4)
       RETURNING id, recipient_label`,
      [businessReportId, actorId, revokeReason, factVersionId],
    )
  ).rows;
  return revoked;
}

async function freezeLinkedBenchmarksForCase(
  db: DB,
  args: {
    caseId: string;
    caseCode: string;
    orgId: string;
    orderId: string;
    allItemIds: string[];
  },
): Promise<{
  frozenBenchmarkIds: string[];
  impacts: Array<Record<string, unknown>>;
}> {
  const benchmarks = (
    await db.query<{ id: string; state: string; frozen_reason: string | null; reference_sample_id: string | null }>(
      `SELECT id, state, frozen_reason, reference_sample_id
       FROM golden_sample_benchmarks
       WHERE org_id = $1
         AND state NOT IN ('retired', 'retrieved')
         AND item_id = ANY($2::uuid[])
       FOR UPDATE`,
      [args.orgId, args.allItemIds],
    )
  ).rows;

  const frozenBenchmarkIds: string[] = [];
  const impacts: Array<Record<string, unknown>> = [];

  for (const bench of benchmarks) {
    const existing = (
      await db.query<{ id: string }>(
        `SELECT id FROM report_correction_benchmark_impacts
         WHERE correction_case_id = $1 AND benchmark_id = $2`,
        [args.caseId, bench.id],
      )
    ).rows[0];
    if (existing) {
      frozenBenchmarkIds.push(bench.id);
      continue;
    }

    const refOrdersRows = (
      await db.query<{ ref_order_id: string }>(
        `SELECT DISTINCT src.ref_order_id
         FROM (
           SELECT ol.order_id AS ref_order_id
           FROM golden_sample_callout_events gce
           JOIN inspection_tasks t ON t.id = gce.task_id
           JOIN order_lines ol ON ol.id = t.order_line_id
           WHERE gce.benchmark_id = $1
           UNION ALL
           SELECT ol.order_id AS ref_order_id
           FROM inspection_groups ig
           JOIN order_lines ol ON ol.id = ig.order_line_id
           WHERE ig.purpose = 'reference_match' AND $2::uuid IS NOT NULL AND ig.reference_id = $2
           UNION ALL
           SELECT csg.converted_order_id AS ref_order_id
           FROM commerce_service_groups csg
           WHERE csg.converted_order_id IS NOT NULL AND $2::uuid IS NOT NULL AND csg.reference_sample_id = $2
         ) src
         WHERE src.ref_order_id IS NOT NULL AND src.ref_order_id <> $3`,
        [bench.id, bench.reference_sample_id, args.orderId],
      )
    ).rows;
    const referencingOrderIds = refOrdersRows.map((r) => r.ref_order_id);

    const refReportsRows = referencingOrderIds.length
      ? (
          await db.query<{ id: string }>(
            `SELECT id FROM report_business_reports WHERE order_id = ANY($1::uuid[])`,
            [referencingOrderIds],
          )
        ).rows
      : [];
    const referencingReportIds = refReportsRows.map((r) => r.id);

    let previousState = bench.state;
    if (bench.state === "frozen") {
      const priorImpact = (
        await db.query<{ previous_benchmark_state: string }>(
          `SELECT previous_benchmark_state
           FROM report_correction_benchmark_impacts
           WHERE benchmark_id = $1 AND action_taken = 'frozen'
           ORDER BY created_at ASC
           LIMIT 1`,
          [bench.id],
        )
      ).rows[0];
      previousState = priorImpact?.previous_benchmark_state ?? "frozen";
    }

    if (bench.state !== "frozen") {
      await db.query(
        `UPDATE golden_sample_benchmarks
         SET state = 'frozen',
             frozen_reason = $2,
             updated_at = now()
         WHERE id = $1`,
        [bench.id, `report_correction:${args.caseCode}`],
      );
      const { syncReferenceSampleFromBenchmark } = await import("./golden-custody");
      await syncReferenceSampleFromBenchmark(db, bench.id);
    }

    const impactRow = (
      await db.query<Record<string, unknown>>(
        `INSERT INTO report_correction_benchmark_impacts (
           correction_case_id, org_id, benchmark_id, previous_benchmark_state,
           action_taken, referencing_order_ids, referencing_report_ids
         ) VALUES ($1,$2,$3,$4,'frozen',$5::uuid[],$6::uuid[])
         RETURNING *`,
        [
          args.caseId,
          args.orgId,
          bench.id,
          previousState,
          referencingOrderIds,
          referencingReportIds,
        ],
      )
    ).rows[0];

    frozenBenchmarkIds.push(bench.id);
    if (impactRow) impacts.push(impactRow);
  }

  return { frozenBenchmarkIds, impacts };
}

async function appendOverrideForFactVersion(
  db: DB,
  args: {
    orgId: string;
    businessReportId: string;
    factVersionId: string;
    correctionCaseId: string;
    status: "under_revision" | "revoked" | "superseded_by_revision";
    replacementReleaseId?: string | null;
    reason: string;
    approvedBy: string;
  },
) {
  // Serialize concurrent dispositions of the same released facts. A second
  // case may still require review even after one issue has been corrected.
  await db.query("select id from report_business_reports where id=$1 for update",[args.businessReportId]);
  if (args.status==="superseded_by_revision" && (await db.query(
    `select id from report_correction_cases where business_report_id=$1 and affected_fact_version_id=$2
       and id<>$3 and status not in ('superseded','closed_with_limitations') limit 1`,
    [args.businessReportId,args.factVersionId,args.correctionCaseId],
  )).rowCount) return;
  const siblingReleases = (
    await db.query<{ id: string }>(
      `SELECT id
       FROM report_publish_releases
       WHERE business_report_id = $1 AND fact_version_id = $2`,
      [args.businessReportId, args.factVersionId],
    )
  ).rows;
  for (const rel of siblingReleases) {
    if (args.status === "superseded_by_revision") {
      const alreadyRevoked = (
        await db.query<{ id: string }>(
          `SELECT id
           FROM report_release_status_overrides
           WHERE release_id = $1 AND status = 'revoked'
           LIMIT 1`,
          [rel.id],
        )
      ).rows[0];
      if (alreadyRevoked) continue;
    }
    await db.query(
      `INSERT INTO report_release_status_overrides (
         org_id, business_report_id, release_id, correction_case_id,
         status, replacement_release_id, reason, approved_by
       ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
      [
        args.orgId,
        args.businessReportId,
        rel.id,
        args.correctionCaseId,
        args.status,
        args.replacementReleaseId ?? null,
        args.reason,
        args.approvedBy,
      ],
    );
  }
}

async function enqueueCorrectionOutboxAndLog(
  db: DB,
  args: {
    caseId: string;
    orgId: string;
    eventType: "report.correction_opened" | "report.revoked" | "report.correction_closed_limitation";
    payload: Record<string, unknown>;
    revokedShares?: Array<{ id: string; recipient_label: string | null }>;
    deliveryChannel?: "in_app_and_email" | "manual_customer_notice";
  },
) {
  const outboxRow = (
    await db.query<{ id: string }>(
      `INSERT INTO outbox_events (type, payload) VALUES ($1, $2::jsonb) RETURNING id::text AS id`,
      [args.eventType, canonicalJson(args.payload)],
    )
  ).rows[0];
  const outboxId = outboxRow ? Number(outboxRow.id) : null;
  const combinedDisclaimer = `${EXTERNAL_RECALL_DISCLAIMER_EN} ${EXTERNAL_RECALL_DISCLAIMER_ZH}`;

  await db.query(
    `INSERT INTO report_correction_notifications (
       correction_case_id, org_id, recipient_kind, recipient_label,
       delivery_channel, outbox_event_id, external_recall_disclaimer
     ) VALUES ($1,$2,'customer_account','customer_primary',$3,$4,$5)`,
    [
      args.caseId,
      args.orgId,
      args.deliveryChannel ?? "in_app_and_email",
      outboxId,
      combinedDisclaimer,
    ],
  );

  for (const share of args.revokedShares ?? []) {
    const label = (share.recipient_label ?? "").trim() || `share:${share.id.slice(0, 8)}`;
    await db.query(
      `INSERT INTO report_correction_notifications (
         correction_case_id, org_id, recipient_kind, recipient_label,
         delivery_channel, outbox_event_id, external_recall_disclaimer
       ) VALUES ($1,$2,'known_share_recipient',$3,'manual_customer_notice',$4,$5)`,
      [args.caseId, args.orgId, label, outboxId, combinedDisclaimer],
    );
  }
}

async function loadCaseChildren(db: DB, caseRow: CorrectionCaseRow) {
  const overrides = await db.query<Record<string, unknown>>(
    `SELECT id, org_id, business_report_id, release_id, correction_case_id,
            status, replacement_release_id, reason, approved_by, created_at::text
     FROM report_release_status_overrides
     WHERE correction_case_id = $1
     ORDER BY created_at DESC, id DESC`,
    [caseRow.id],
  );
  const benchmarkImpacts = await db.query<Record<string, unknown>>(
    `SELECT bi.id, bi.correction_case_id, bi.org_id, bi.benchmark_id,
            gb.benchmark_code, gb.state AS current_benchmark_state, gb.frozen_reason,
            bi.previous_benchmark_state, bi.action_taken,
            bi.referencing_order_ids, bi.referencing_report_ids,
            bi.resolved_at::text, bi.resolved_by, bi.resolution_note, bi.created_at::text
     FROM report_correction_benchmark_impacts bi
     JOIN golden_sample_benchmarks gb ON gb.id = bi.benchmark_id
     WHERE bi.correction_case_id = $1
     ORDER BY bi.created_at ASC`,
    [caseRow.id],
  );
  const notifications = await db.query<Record<string, unknown>>(
    `SELECT id, correction_case_id, org_id, recipient_kind, recipient_label,
            delivery_channel, outbox_event_id::text, external_recall_disclaimer,
            notified_at::text, created_at::text
     FROM report_correction_notifications
     WHERE correction_case_id = $1
     ORDER BY created_at ASC`,
    [caseRow.id],
  );

  const work=(await db.query(`select ${reinspectionSummarySql("c")} work from report_correction_cases c where c.id=$1`,[caseRow.id])).rows[0]?.work;
  return {
    case: caseRow,
    reinspection: work,
    overrides: overrides.rows,
    benchmark_impacts: benchmarkImpacts.rows,
    notifications: notifications.rows,
  };
}

// Historical editorial corrections remain valid. A new physical visit may
// only start from the selected, currently authoritative publication. Never
// substitute another issue after the customer has chosen a specific one.
async function requireCurrentVisitSource(db:DB,reportId:string,releaseId:string) {
  const current=await db.query(`
    select 1 from report_publish_releases r
    join report_fact_versions src on src.id=r.fact_version_id and src.business_report_id=r.business_report_id and src.fact_hash=r.fact_hash
    where r.id=$1 and r.business_report_id=$2 and not exists (
      select 1 from report_publish_releases newer join report_fact_versions f on newer.fact_version_id=f.id
      where newer.business_report_id=r.business_report_id and newer.release_kind='amendment' and f.fact_version>src.fact_version
    ) and not exists (
      select 1 from report_release_status_overrides invalid where invalid.release_id=r.id
       and invalid.status in ('revoked','superseded_by_revision')
    )`,[releaseId,reportId]);
  requireSource(current.rowCount===1);
}

// Read-only: customer requests are not a correction decision or a warehouse
// authorization. Use the same frozen task/group membership as the later case.
// On submission, retain the report, order, membership and item locks until the
// support case is inserted. A legacy unversioned link must be unambiguous.
export async function customerReportReviewScope(
  db:DB, actor:Actor, orderId:string, reportId:string, releaseId?:string,
) {
  const orgId=organization(actor)!;
  const source=(await db.query<{id:string;state:string}>(
    `select r.id,o.state from report_business_reports br
      join orders o on o.id=br.order_id and o.org_id=br.org_id
      join report_publish_releases r on r.business_report_id=br.id and r.order_id=br.order_id and r.org_id=br.org_id
      where br.org_id=$1 and br.order_id=$2 and br.id=$3
        and r.release_kind in ('initial_delivery','amendment') and ($4::uuid is null or r.id=$4)
      limit 2 for share of br,o`,[orgId,orderId,reportId,releaseId??null],
  )).rows;
  if(source.length!==1)return null;
  const release=source[0]!;
  let custody;
  try {
    custody=await collectReportCustody(db,reportId,release.id);
  } catch(error) {
    if(error instanceof Problem && error.code==="INVALID_CORRECTION_TARGET")return null;
    throw error;
  }
  const units=(await db.query<{item_id:string;code:string}>(
    `select id item_id,code from warehouse_items
     where org_id=$1 and parent_item_id is null and id=any($2::uuid[]) order by code,id`,
    [orgId,custody.allItemIds],
  )).rows;
  let reviewable=canRequestOrderReinspection(release.state);
  if(reviewable) {
    try {
      await requireCurrentVisitSource(db,reportId,release.id);
      // A pending review is not approval to queue another re-test.
      const holds=await db.query(
        `select 1 from report_publish_releases primary_release
         join report_publish_releases related on related.business_report_id=primary_release.business_report_id
           and related.org_id=primary_release.org_id and related.order_id=primary_release.order_id
           and related.fact_version_id=primary_release.fact_version_id
         join report_release_status_overrides ov on ov.release_id=related.id
         where primary_release.id=$1 limit 1`,[release.id],
      );
      reviewable=!holds.rowCount;
    } catch(error) {
      if(!(error instanceof Problem && error.code==="INVALID_CORRECTION_TARGET"))throw error;
      reviewable=false;
    }
  }
  const stored=new Set(custody.inWarehouseItemIds);
  return {
    release_id:release.id,
    items:units.map(unit=>({
      ...unit,
      custody:stored.has(unit.item_id)?"in_warehouse":"outbound",
      can_request_reinspection:reviewable&&stored.has(unit.item_id),
    })),
  };
}

export async function openReportCorrectionCase(db: DB, actor: Actor, rawInput: unknown, requested?: TicketSource, physicalVisit=false) {
  await requireCorrectionStaffOpen(db, actor);
  const input = openReportCorrectionSchema.parse(rawInput ?? {});
  if(requested&&"reviewOnly" in requested)
    guard(!physicalVisit&&input.correction_kind!=="reinspection_required",
      "SUPPORT_CONTEXT_MISMATCH","This inquiry requires a verified physical request.",409);

  const reportRow = (
    await db.query<{
      id: string;
      org_id: string;
      order_id: string;
      order_line_id: string;
      report_code: string;
      current_fact_version: number | null;
    }>(
      `SELECT id, org_id, order_id, order_line_id, report_code, current_fact_version
       FROM report_business_reports
       WHERE id = $1
       FOR UPDATE`,
      [input.business_report_id],
    )
  ).rows[0];
  guard(reportRow, "NOT_FOUND", `Business report '${input.business_report_id}' not found.`, 404);

  const releases = (await db.query<{id:string;fact_version_id:string;release_code:string;warehouse_id:string|null}>(
    `select r.id,r.fact_version_id,r.release_code,${reportWarehouseSql} warehouse_id
     from report_business_reports br join report_publish_releases r
       on r.business_report_id=br.id and r.order_id=br.order_id and r.org_id=br.org_id
     join report_fact_versions f on f.id=r.fact_version_id and f.business_report_id=br.id and f.org_id=br.org_id
     where br.id=$1 and (case when $2::uuid is null then r.release_kind<>'supplemental_locale' else r.id=$2 end)
     limit 2`,[reportRow.id,input.affected_release_id??null],
  )).rows;
  // A customer-selected report is not consent to substitute its newest revision.
  requireSource(releases.length===1);
  const releaseRow=releases[0]!;
  await requireWarehouse(db,actor,releaseRow.warehouse_id);

  const latestOverride = (
    await db.query<{ status: string }>(
      `SELECT status
       FROM report_release_status_overrides
       WHERE release_id = $1
       ORDER BY created_at DESC, id DESC
       LIMIT 1`,
      [releaseRow.id],
    )
  ).rows[0];
  guard(
    latestOverride?.status !== "revoked",
    "REPORT_ALREADY_REVOKED",
    `Release '${releaseRow.release_code}' has already been revoked.`,
    409,
  );

  if (input.assigned_to) {
    const assignee = (
      await db.query<{ id: string }>(
        `SELECT u.id
         FROM users u
         JOIN staff_roles sr ON sr.user_id = u.id
         WHERE u.id = $1 AND u.status = 'active'
         LIMIT 1`,
        [input.assigned_to],
      )
    ).rows[0];
    guard(assignee, "NOT_FOUND", `Assigned staff user '${input.assigned_to}' not found.`, 404);
  }

  const caseId = uuid();
  const caseCode = `RCOR-${uuid().slice(0, 10).toUpperCase()}`;
  const custody = await collectReportCustody(db,reportRow.id,releaseRow.id,requested?.itemIds ? requested : undefined);
  const frozenItemIds = custody.physicalCustody === "fully_outbound" ? [] : custody.inWarehouseItemIds;
  if ((physicalVisit || input.correction_kind==="reinspection_required") && frozenItemIds.length) {
    await requireCurrentVisitSource(db,reportRow.id,releaseRow.id);
  }
  const revokedShares = await revokeActiveSharesForReport(
    db,
    reportRow.id,
    releaseRow.fact_version_id,
    actor.id,
    `report_correction:${caseCode}`,
  );
  const revokedShareIds = revokedShares.map((s) => s.id);

  let reworkObligationId: string | null = null;
  let pausedClockIds: string[] = [];

  if (input.responsibility === "platform_error") {
    const reworkObl = await createPlatformReworkZeroObligation(db, actor, {
      org_id: reportRow.org_id,
      order_id: reportRow.order_id,
      source_ref_type: "report_correction",
      source_ref_id: caseId,
      currency: "USD",
      description_en: `Platform-responsibility $0 report rework (${caseCode})`,
      description_zh: `平台责任免费复检重出报告工单 (${caseCode})`,
    });
    reworkObligationId = reworkObl.id;
    pausedClockIds = await pauseOrResumeOrderStorageForPlatformRework(
      db,
      actor,
      reportRow.order_id,
      "pause",
      `Report correction platform rework (${caseCode}): ${input.reason}`,
      undefined, {caseId,itemIds:frozenItemIds},
    );
  }

  const inserted = (
    await db.query<CorrectionCaseRow>(
      `INSERT INTO report_correction_cases (
         id, case_code, org_id, business_report_id, order_id,
         affected_release_id, affected_fact_version_id,
         correction_kind, severity, responsibility, status,
         reason, scope_summary, physical_custody_at_open,
         rework_obligation_id, paused_clock_ids, frozen_item_ids,
         frozen_benchmark_ids, revoked_share_ids, opened_by, assigned_to
       ) VALUES (
         $1,$2,$3,$4,$5,
         $6,$7,
         $8,$9,$10,'open',
         $11,$12,$13,
         $14,$15::uuid[],$16::uuid[],
         '{}'::uuid[],$17::uuid[],$18,$19
       )
       RETURNING *`,
      [
        caseId,
        caseCode,
        reportRow.org_id,
        reportRow.id,
        reportRow.order_id,
        releaseRow.id,
        releaseRow.fact_version_id,
        input.correction_kind,
        input.severity,
        input.responsibility,
        input.reason,
        input.scope_summary ?? "",
        custody.physicalCustody,
        reworkObligationId,
        pausedClockIds,
        frozenItemIds,
        revokedShareIds,
        actor.id,
        input.assigned_to ?? null,
      ],
    )
  ).rows[0]!;

  await appendOverrideForFactVersion(db, {
    orgId: reportRow.org_id,
    businessReportId: reportRow.id,
    factVersionId: releaseRow.fact_version_id,
    correctionCaseId: caseId,
    status: "under_revision",
    reason: input.reason.slice(0, 600),
    approvedBy: actor.id,
  });

  if (custody.physicalCustody !== "fully_outbound") {
    await db.query(
      `INSERT INTO order_blocks (id, order_id, reason, object_key, opened_at)
       VALUES ($1,$2,'report_correction_freeze',$3,now())
       ON CONFLICT (order_id, reason, object_key) WHERE resolved_at IS NULL DO NOTHING`,
      [uuid(), reportRow.order_id, caseId],
    );
  }

  const benchmarkResult = await freezeLinkedBenchmarksForCase(db, {
    caseId,
    caseCode,
    orgId: reportRow.org_id,
    orderId: reportRow.order_id,
    allItemIds: custody.allItemIds,
  });

  const finalCase = (
    await db.query<CorrectionCaseRow>(
      `UPDATE report_correction_cases
       SET frozen_benchmark_ids = $2::uuid[],
           updated_at = now()
       WHERE id = $1
       RETURNING *`,
      [caseId, benchmarkResult.frozenBenchmarkIds],
    )
  ).rows[0] ?? inserted;

  await enqueueCorrectionOutboxAndLog(db, {
    caseId,
    orgId: reportRow.org_id,
    eventType: "report.correction_opened",
    payload: {
      org_id: reportRow.org_id,
      order_id: reportRow.order_id,
      business_report_id: reportRow.id,
      report_code: reportRow.report_code,
      release_id: releaseRow.id,
      case_id: caseId,
      case_code: caseCode,
      responsibility: input.responsibility,
      severity: input.severity,
      physical_custody_at_open: custody.physicalCustody,
      frozen_benchmark_ids: benchmarkResult.frozenBenchmarkIds,
      external_recall_disclaimer: `${EXTERNAL_RECALL_DISCLAIMER_EN} ${EXTERNAL_RECALL_DISCLAIMER_ZH}`,
      dedupe_key: `report.correction_opened:${caseId}`,
    },
    revokedShares,
  });

  await audit(db, actor, "report_correction_opened", "report_correction_case", caseId, {
    case_code: caseCode,
    business_report_id: reportRow.id,
    affected_release_id: releaseRow.id,
    scope_contract: "published_samples_v1",
    scoped_item_ids: custody.allItemIds,
    ...(requested ? {source_ticket_id:requested.ticketId} : {}),
    responsibility: input.responsibility,
    physical_custody_at_open: custody.physicalCustody,
    frozen_item_ids: frozenItemIds,
    frozen_benchmark_ids: benchmarkResult.frozenBenchmarkIds,
    paused_clock_ids: pausedClockIds,
    revoked_share_ids: revokedShareIds,
  });

  const orderStateRow = (
    await db.query<{ state: string }>(`SELECT state FROM orders WHERE id = $1`, [reportRow.order_id])
  ).rows[0];
  if (orderStateRow && orderStateRow.state === "closed") {
    await recordPostClosureEventInternal(db, {
      orderId: reportRow.order_id,
      orgId: reportRow.org_id,
      eventKind: "report_correction",
      affectedDimensions: ["inspection", "after_sales"],
      sourceEntityType: "report_correction_case",
      sourceEntityId: caseId,
      reopenedScope: "report_revision_only",
      summary: `Post-closure report correction '${caseCode}' opened: ${input.reason}`,
      actorId: actor.id,
    });
  }

  return loadCaseChildren(db, finalCase);
}

export async function approveReportReleaseRevocation(
  db: DB,
  actor: Actor,
  sessionHash: string,
  caseId: string,
  rawInput: unknown,
) {
  await requireStaffPermission(db, actor, "qc.qa_approve");
  await requireStaffMfa(db, actor, sessionHash, 15);
  const input = approveRevocationSchema.parse(rawInput ?? {});

  const caseRow = (
    await db.query<CorrectionCaseRow>(
      `SELECT * FROM report_correction_cases WHERE id = $1 FOR UPDATE`,
      [caseId],
    )
  ).rows[0];
  guard(caseRow, "NOT_FOUND", `Report correction case '${caseId}' not found.`, 404);

  await requireCaseWarehouse(db,actor,caseRow);

  guard(
    caseRow.status !== "revoked",
    "REPORT_ALREADY_REVOKED",
    `Report correction case '${caseRow.case_code}' is already revoked.`,
    409,
  );
  guard(
    caseRow.status !== "superseded" && caseRow.status !== "closed_with_limitations",
    "INVALID_CORRECTION_STATE",
    `Cannot revoke a terminal correction case (${caseRow.status}).`,
    409,
  );

  const priorRevokedOverride = (
    await db.query<{ id: string }>(
      `SELECT id FROM report_release_status_overrides
       WHERE release_id = $1 AND status = 'revoked' LIMIT 1`,
      [caseRow.affected_release_id],
    )
  ).rows[0];
  guard(
    !priorRevokedOverride,
    "REPORT_ALREADY_REVOKED",
    "Affected report release has already been revoked.",
    409,
  );

  guard(
    actor.id !== caseRow.opened_by,
    "REPORT_CORRECTION_SOD_VIOLATION",
    "Separation of duties: QA revocation approver must differ from the staff member who opened the correction case.",
    403,
  );

  const extraShares = await revokeActiveSharesForReport(
    db,
    caseRow.business_report_id,
    caseRow.affected_fact_version_id,
    actor.id,
    `report_revoked:${caseRow.case_code}`,
  );
  const combinedRevokedShareIds = Array.from(
    new Set([...caseRow.revoked_share_ids, ...extraShares.map((s) => s.id)]),
  );

  const custody = await caseCustody(db,caseRow);
  const extraBench = await freezeLinkedBenchmarksForCase(db, {
    caseId: caseRow.id,
    caseCode: caseRow.case_code,
    orgId: caseRow.org_id,
    orderId: caseRow.order_id,
    allItemIds: custody.allItemIds,
  });
  const combinedBenchIds = Array.from(
    new Set([...caseRow.frozen_benchmark_ids, ...extraBench.frozenBenchmarkIds]),
  );

  const revokeReason = (input.reason ?? caseRow.reason).slice(0, 600);
  await appendOverrideForFactVersion(db, {
    orgId: caseRow.org_id,
    businessReportId: caseRow.business_report_id,
    factVersionId: caseRow.affected_fact_version_id,
    correctionCaseId: caseRow.id,
    status: "revoked",
    reason: revokeReason,
    approvedBy: actor.id,
  });

  const updated = (
    await db.query<CorrectionCaseRow>(
      `UPDATE report_correction_cases
       SET status = 'revoked',
           revoked_at = now(),
           revoked_by = $2,
           revoked_approved_by = $2,
           revoked_share_ids = $3::uuid[],
           frozen_benchmark_ids = $4::uuid[],
           updated_at = now()
       WHERE id = $1
       RETURNING *`,
      [caseRow.id, actor.id, combinedRevokedShareIds, combinedBenchIds],
    )
  ).rows[0]!;

  await enqueueCorrectionOutboxAndLog(db, {
    caseId: caseRow.id,
    orgId: caseRow.org_id,
    eventType: "report.revoked",
    payload: {
      org_id: caseRow.org_id,
      order_id: caseRow.order_id,
      business_report_id: caseRow.business_report_id,
      release_id: caseRow.affected_release_id,
      case_id: caseRow.id,
      case_code: caseRow.case_code,
      reason: revokeReason,
      external_recall_disclaimer: `${EXTERNAL_RECALL_DISCLAIMER_EN} ${EXTERNAL_RECALL_DISCLAIMER_ZH}`,
      dedupe_key: `report.revoked:${caseRow.id}`,
    },
    revokedShares: extraShares,
  });

  await audit(db, actor, "report_release_revoked", "report_correction_case", caseRow.id, {
    case_code: caseRow.case_code,
    affected_release_id: caseRow.affected_release_id,
    opened_by: caseRow.opened_by,
    revoked_approved_by: actor.id,
    frozen_benchmark_ids: combinedBenchIds,
  });

  await closeReinspectionJobs(db,caseId);
  return loadCaseChildren(db, updated);
}

export async function initiateReportReinspection(
  db: DB,
  actor: Actor,
  caseId: string,
  rawInput: unknown,
) {
  await requireCorrectionStaffOpen(db, actor);
  const input = initiateReinspectionSchema.parse(rawInput ?? {});

  const candidate = (await db.query<CorrectionCaseRow>(
    `SELECT * FROM report_correction_cases WHERE id=$1`, [caseId],
  )).rows[0];
  guard(candidate, "NOT_FOUND", `Report correction case '${caseId}' not found.`, 404);
  await requireCaseWarehouse(db, actor, candidate);

  // Support decisions already lock tickets. Acquire the same rows before
  // locking the correction so closure and starting a visit cannot cross.
  const relatedTickets = await db.query<{state:string;details:Record<string,unknown>}>(
    `SELECT t.state,t.details FROM tickets t
     WHERE t.org_id=$2 AND (t.order_id=$3 OR t.order_id IS NULL) AND (
       EXISTS (SELECT 1 FROM ticket_collaborations tc WHERE tc.ticket_id=t.id AND tc.org_id=t.org_id
         AND tc.linked_entity_type='report_correction_cases' AND tc.linked_entity_id=$1::uuid::text)
       OR EXISTS (SELECT 1 FROM audit_events a WHERE a.entity_type='report_correction_case'
         AND a.entity_id=$1::uuid AND a.action='report_correction_opened' AND a.actor_type='staff' AND a.actor_id=$4
         AND a.after->>'source_ticket_id'=t.id::text AND a.after->>'business_report_id'=$5 AND a.after->>'affected_release_id'=$6)
     ) ORDER BY t.id FOR UPDATE OF t`,
    [caseId,candidate.org_id,candidate.order_id,candidate.opened_by,candidate.business_report_id,candidate.affected_release_id],
  );

  const caseRow = (
    await db.query<CorrectionCaseRow>(
      `SELECT * FROM report_correction_cases WHERE id = $1 FOR UPDATE`,
      [caseId],
    )
  ).rows[0];
  guard(caseRow, "NOT_FOUND", `Report correction case '${caseId}' not found.`, 404);

  await requireCaseWarehouse(db,actor,caseRow);

  guard(
    ["open","investigating","reinspection_in_progress"].includes(caseRow.status),
    "INVALID_CORRECTION_STATE",
    `Cannot initiate re-inspection for terminal correction case (${caseRow.status}).`,
    409,
  );

  guard(!relatedTickets.rows.some(({state})=>state==="resolved"||state==="closed"),
    "CASE_CLOSED","Reopen the linked support case before starting or authorizing physical re-inspection.",409);

  // A general correction can be opened for an evidence-only request. A later
  // return to stock cannot upgrade that same request to a physical visit.
  guard(!relatedTickets.rows.some(({details})=>details.report_review_intent==="evidence_only" || followUpNeedsReinspectionApproval(details)),
    "SUPPORT_CONTEXT_MISMATCH","Physical work requires a separate, verified customer request.",409);

  const custody = await caseCustody(db,caseRow);
  if (caseRow.physical_custody_at_open === "fully_outbound" || custody.inWarehouseItemIds.length === 0) {
    throw new Problem(
      "REINSPECTION_BLOCKED_OUTBOUND",
      "Cannot initiate warehouse re-inspection because all commissioned items have already left warehouse custody.",
      409,
    );
  }

  await requireCurrentVisitSource(db,caseRow.business_report_id,caseRow.affected_release_id);
  requireSource(custody.inWarehouseItemIds.every(id=>caseRow.frozen_item_ids.includes(id)));
  if(input.authorize) {
    requireSource(caseRow.status==="reinspection_in_progress" && caseRow.responsibility==="platform_error");
    await authorizeReinspection(db,actor,caseRow,custody.inWarehouseItemIds);
    return loadCaseChildren(db,caseRow);
  }
  if(caseRow.status==="reinspection_in_progress") return loadCaseChildren(db,caseRow);
  const updated = (
    await db.query<CorrectionCaseRow>(
      `UPDATE report_correction_cases
       SET status = 'reinspection_in_progress',
           resolution_note = COALESCE($2, resolution_note),
           updated_at = now()
       WHERE id = $1
       RETURNING *`,
      [caseRow.id, input.note ?? null],
    )
  ).rows[0]!;

  await audit(db, actor, "report_correction_reinspection_started", "report_correction_case", caseRow.id, {
    case_code: caseRow.case_code,
    in_warehouse_item_ids: custody.inWarehouseItemIds,
  });

  return loadCaseChildren(db, updated);
}

export async function resolveCorrectionBenchmarkImpact(
  db: DB,
  actor: Actor,
  sessionHash: string,
  caseId: string,
  impactId: string,
  rawInput: unknown,
) {
  await requireStaffPermission(db, actor, "qc.qa_approve");
  await requireStaffMfa(db, actor, sessionHash, 15);
  const input = resolveBenchmarkImpactSchema.parse(rawInput ?? {});

  const caseRow = (
    await db.query<CorrectionCaseRow>(
      `SELECT * FROM report_correction_cases WHERE id = $1 FOR UPDATE`,
      [caseId],
    )
  ).rows[0];
  guard(caseRow, "NOT_FOUND", `Report correction case '${caseId}' not found.`, 404);

  await requireCaseWarehouse(db,actor,caseRow);

  const impact = (
    await db.query<{
      id: string;
      correction_case_id: string;
      benchmark_id: string;
      previous_benchmark_state: string;
      action_taken: string;
    }>(
      `SELECT id, correction_case_id, benchmark_id, previous_benchmark_state, action_taken
       FROM report_correction_benchmark_impacts
       WHERE id = $1 AND correction_case_id = $2
       FOR UPDATE`,
      [impactId, caseId],
    )
  ).rows[0];
  guard(impact, "NOT_FOUND", `Benchmark impact '${impactId}' not found for case '${caseId}'.`, 404);
  guard(
    impact.action_taken === "frozen",
    "INVALID_CORRECTION_STATE",
    `Benchmark impact has already been resolved (${impact.action_taken}).`,
    409,
  );

  const bench = (
    await db.query<{
      id: string;
      benchmark_code: string;
      state: string;
      frozen_reason: string | null;
      custody_receivable_settled: boolean;
      custody_contract_id: string | null;
    }>(
      `SELECT id, benchmark_code, state, frozen_reason, custody_receivable_settled, custody_contract_id
       FROM golden_sample_benchmarks
       WHERE id = $1
       FOR UPDATE`,
      [impact.benchmark_id],
    )
  ).rows[0];
  guard(bench, "NOT_FOUND", "Referenced golden sample benchmark not found.", 404);

  const nextAction = input.decision === "restore" ? "restored" : "retired";
  await db.query(
    `UPDATE report_correction_benchmark_impacts
     SET action_taken = $2,
         resolved_at = now(),
         resolved_by = $3,
         resolution_note = $4
     WHERE id = $1`,
    [impact.id, nextAction, actor.id, input.resolution_note],
  );

  if (input.decision === "retire") {
    await db.query(
      `UPDATE golden_sample_benchmarks
       SET state = 'retired',
           frozen_reason = $2,
           updated_at = now()
       WHERE id = $1`,
      [bench.id, `retired_by_correction:${caseRow.case_code}`],
    );
  } else {
    const otherOpenFreeze = (
      await db.query<{ id: string }>(
        `SELECT id FROM report_correction_benchmark_impacts
         WHERE benchmark_id = $1 AND id <> $2 AND action_taken = 'frozen'
         LIMIT 1`,
        [bench.id, impact.id],
      )
    ).rows[0];
    if (!otherOpenFreeze) {
      let targetState = impact.previous_benchmark_state || "sealed";
      if (
        targetState === "active" &&
        (!bench.custody_receivable_settled || !String(bench.custody_contract_id ?? "").trim())
      ) {
        targetState = "sealed";
      }
      if (targetState === "frozen") {
        // Was already frozen by a non-correction reason before this correction case opened; keep frozen & preserve original reason
        await db.query(
          `UPDATE golden_sample_benchmarks
           SET updated_at = now()
           WHERE id = $1`,
          [bench.id],
        );
      } else {
        await db.query(
          `UPDATE golden_sample_benchmarks
           SET state = $2,
               frozen_reason = CASE
                 WHEN frozen_reason LIKE 'report_correction:%' THEN NULL
                 ELSE frozen_reason
               END,
               updated_at = now()
           WHERE id = $1`,
          [bench.id, targetState],
        );
      }
    }
  }
  const { syncReferenceSampleFromBenchmark } = await import("./golden-custody");
  await syncReferenceSampleFromBenchmark(db, bench.id);

  await audit(db, actor, `report_correction_benchmark_${nextAction}`, "report_correction_benchmark_impact", impact.id, {
    case_code: caseRow.case_code,
    benchmark_id: bench.id,
    benchmark_code: bench.benchmark_code,
    decision: input.decision,
    resolution_note: input.resolution_note,
  });

  const refreshedCase = (
    await db.query<CorrectionCaseRow>(`SELECT * FROM report_correction_cases WHERE id = $1`, [caseId])
  ).rows[0]!;
  return loadCaseChildren(db, refreshedCase);
}

export async function completeReportCorrectionWithRevision(
  db: DB,
  actor: Actor,
  caseId: string,
  rawInput: unknown,
) {
  await requireStaffPermission(db, actor, "qc.qa_approve");
  const input = completeCorrectionRevisionSchema.parse(rawInput ?? {});

  const caseRow = (
    await db.query<CorrectionCaseRow>(
      `SELECT * FROM report_correction_cases WHERE id = $1 FOR UPDATE`,
      [caseId],
    )
  ).rows[0];
  guard(caseRow, "NOT_FOUND", `Report correction case '${caseId}' not found.`, 404);

  await requireCaseWarehouse(db,actor,caseRow);

  guard(
    caseRow.status !== "superseded" && caseRow.status !== "closed_with_limitations",
    "INVALID_CORRECTION_STATE",
    `Correction case '${caseRow.case_code}' is already in terminal state (${caseRow.status}).`,
    409,
  );

  const newRelease = (
    await db.query<{
      id: string;
      business_report_id: string;
      fact_version_id: string;
      fact_version: number;
      release_kind: string;
      release_code: string;
      published_at: string;
    }>(
      `SELECT r.id, r.business_report_id, r.fact_version_id, fv.fact_version,
              r.release_kind, r.release_code, r.published_at::text
       FROM report_publish_releases r
       JOIN report_fact_versions fv ON fv.id = r.fact_version_id
       WHERE r.id = $1`,
      [input.new_release_id],
    )
  ).rows[0];
  guard(newRelease, "NOT_FOUND", `Replacement release '${input.new_release_id}' not found.`, 404);

  const affectedRel = (
    await db.query<{ fact_version: number; published_at: string }>(
      `SELECT fv.fact_version, r.published_at::text
       FROM report_publish_releases r
       JOIN report_fact_versions fv ON fv.id = r.fact_version_id
       WHERE r.id = $1`,
      [caseRow.affected_release_id],
    )
  ).rows[0]!;

  guard(
    newRelease.business_report_id === caseRow.business_report_id &&
      newRelease.id !== caseRow.affected_release_id,
    "INVALID_CORRECTION_TARGET",
    "Replacement release must belong to the same business report and differ from the affected release.",
    409,
  );
  const newIsStrictlyNewer =
    newRelease.fact_version > affectedRel.fact_version ||
    (newRelease.fact_version === affectedRel.fact_version &&
      newRelease.release_kind === "amendment" &&
      new Date(newRelease.published_at).getTime() > new Date(affectedRel.published_at).getTime());
  guard(
    newIsStrictlyNewer,
    "INVALID_CORRECTION_TARGET",
    "Replacement release must be a newer amendment/fact version published after the affected release.",
    409,
  );

  const newReleaseRevoked = (
    await db.query<{ id: string }>(
      `SELECT id FROM report_release_status_overrides WHERE release_id = $1 AND status = 'revoked' LIMIT 1`,
      [newRelease.id],
    )
  ).rows[0];
  guard(!newReleaseRevoked, "REPORT_RELEASE_REVOKED", "Replacement release itself has been revoked.", 409);

  if(["reinspection_in_progress","awaiting_qa_revision"].includes(caseRow.status) ||
      caseRow.correction_kind==="reinspection_required" ||
      (await db.query("select 1 from report_reinspection_tasks where correction_case_id=$1",[caseId])).rowCount) {
    const verified=(await db.query(`select f.facts from report_fact_versions f
       join report_correction_cases c on c.business_report_id=f.business_report_id and c.org_id=f.org_id
       where f.id=$1 and c.id=$2 and f.facts#>>'{reinspection,case_id}'=c.id::text
       and f.facts#>>'{reinspection,source_release_id}'=c.affected_release_id::text
       and exists (select 1 from report_reinspection_tasks rt where rt.correction_case_id=c.id)
       and not exists (select 1 from report_reinspection_tasks rt join inspection_tasks t on t.id=rt.task_id
         where rt.correction_case_id=c.id and (t.state<>'QA_APPROVED' or not (f.facts#>'{reinspection,tasks}'
           @> jsonb_build_array(jsonb_build_object('id',t.id)))))`,[newRelease.fact_version_id,caseId])).rows[0];
    requireSource(verified && newRelease.release_kind==="amendment" && newRelease.fact_version>affectedRel.fact_version);
    await requireIndependentReinspectionQa(db,actor,verified.facts);
  }

  const reason = (input.resolution_note ?? `Superseded by revision release ${newRelease.release_code}`).slice(0, 600);
  await appendOverrideForFactVersion(db, {
    orgId: caseRow.org_id,
    businessReportId: caseRow.business_report_id,
    factVersionId: caseRow.affected_fact_version_id,
    correctionCaseId: caseRow.id,
    status: "superseded_by_revision",
    replacementReleaseId: newRelease.id,
    reason,
    approvedBy: actor.id,
  });

  await db.query(
    `UPDATE order_blocks
     SET resolved_at = now()
     WHERE order_id = $1
       AND reason = 'report_correction_freeze'
       AND object_key = $2
       AND resolved_at IS NULL`,
    [caseRow.order_id, caseRow.id],
  );

  if (caseRow.paused_clock_ids.length > 0) {
    await pauseOrResumeOrderStorageForPlatformRework(
      db,
      actor,
      caseRow.order_id,
      "resume",
      `Resumed after correction revision release (${newRelease.release_code})`,
      caseRow.paused_clock_ids, {caseId:caseRow.id,itemIds:caseRow.frozen_item_ids},
    );
  }

  const updated = (
    await db.query<CorrectionCaseRow>(
      `UPDATE report_correction_cases
       SET status = 'superseded',
           new_release_id = $2,
           resolution_note = $3,
           closed_by = $4,
           closed_at = now(),
           updated_at = now()
       WHERE id = $1
       RETURNING *`,
      [caseRow.id, newRelease.id, input.resolution_note ?? reason, actor.id],
    )
  ).rows[0]!;

  await audit(db, actor, "report_correction_completed_revision", "report_correction_case", caseRow.id, {
    case_code: caseRow.case_code,
    affected_release_id: caseRow.affected_release_id,
    new_release_id: newRelease.id,
    resumed_clock_ids: caseRow.paused_clock_ids,
  });

  return loadCaseChildren(db, updated);
}

export async function closeCorrectionWithOutboundLimitation(
  db: DB,
  actor: Actor,
  caseId: string,
  rawInput: unknown,
) {
  await requireStaffPermission(db, actor, "qc.qa_approve");
  const input = closeOutboundLimitationSchema.parse(rawInput ?? {});

  const caseRow = (
    await db.query<CorrectionCaseRow>(
      `SELECT * FROM report_correction_cases WHERE id = $1 FOR UPDATE`,
      [caseId],
    )
  ).rows[0];
  guard(caseRow, "NOT_FOUND", `Report correction case '${caseId}' not found.`, 404);

  await requireCaseWarehouse(db,actor,caseRow);

  guard(
    caseRow.status !== "superseded" && caseRow.status !== "closed_with_limitations",
    "INVALID_CORRECTION_STATE",
    `Correction case '${caseRow.case_code}' is already in terminal state (${caseRow.status}).`,
    409,
  );

  const custody = await caseCustody(db,caseRow);
  guard(
    custody.inWarehouseItemIds.length === 0,
    "INVALID_CORRECTION_STATE",
    "Items remain in warehouse custody; complete physical re-inspection instead of closing with outbound limitations.",
    409,
  );

  await db.query(
    `UPDATE order_blocks
     SET resolved_at = now()
     WHERE order_id = $1
       AND reason = 'report_correction_freeze'
       AND object_key = $2
       AND resolved_at IS NULL`,
    [caseRow.order_id, caseRow.id],
  );

  if (caseRow.paused_clock_ids.length > 0) {
    await pauseOrResumeOrderStorageForPlatformRework(
      db,
      actor,
      caseRow.order_id,
      "resume",
      `Resumed on outbound-limitation closure (${caseRow.case_code})`,
      caseRow.paused_clock_ids, {caseId:caseRow.id,itemIds:caseRow.frozen_item_ids},
    );
  }

  const updated = (
    await db.query<CorrectionCaseRow>(
      `UPDATE report_correction_cases
       SET status = 'closed_with_limitations',
           reinspection_blocked_reason = $2,
           resolution_note = $3,
           closed_by = $4,
           closed_at = now(),
           updated_at = now()
       WHERE id = $1
       RETURNING *`,
      [caseRow.id, input.limitation_reason, input.resolution_note, actor.id],
    )
  ).rows[0]!;

  await enqueueCorrectionOutboxAndLog(db, {
    caseId: caseRow.id,
    orgId: caseRow.org_id,
    eventType: "report.correction_closed_limitation",
    payload: {
      org_id: caseRow.org_id,
      order_id: caseRow.order_id,
      business_report_id: caseRow.business_report_id,
      release_id: caseRow.affected_release_id,
      case_id: caseRow.id,
      case_code: caseRow.case_code,
      limitation_reason: input.limitation_reason,
      resolution_note: input.resolution_note,
      external_recall_disclaimer: `${EXTERNAL_RECALL_DISCLAIMER_EN} ${EXTERNAL_RECALL_DISCLAIMER_ZH}`,
      dedupe_key: `report.correction_closed_limitation:${caseRow.id}`,
    },
  });

  await closeReinspectionJobs(db,caseId);
  await audit(db, actor, "report_correction_closed_outbound_limitation", "report_correction_case", caseRow.id, {
    case_code: caseRow.case_code,
    limitation_reason: input.limitation_reason,
  });

  return loadCaseChildren(db, updated);
}

export async function listReportCorrectionCases(db: DB, actor: Actor, rawQuery: unknown = {}) {
  await requireCorrectionStaffRead(db, actor);
  const query = listCorrectionCasesSchema.parse(rawQuery ?? {});

  const params: unknown[] = [];
  const clauses: string[] = [];
  if (query.business_report_id) {
    params.push(query.business_report_id);
    clauses.push(`c.business_report_id = $${params.length}`);
  }
  if (query.status) {
    params.push(query.status);
    clauses.push(`c.status = $${params.length}`);
  }
  const where = clauses.length ? `WHERE ${clauses.join(" AND ")}` : "";

  const rows = (
    await db.query<CorrectionCaseRow & { report_code: string; warehouse_id: string | null }>(
      `SELECT c.*, br.report_code, f.fact_version as affected_version,
        array(select i.code from warehouse_items i where i.org_id=c.org_id and i.id=any(c.frozen_item_ids) order by i.code) item_codes,
        ${reportWarehouseSql} AS warehouse_id,${reinspectionSummarySql("c")} reinspection
       FROM report_correction_cases c
       JOIN report_business_reports br ON br.id=c.business_report_id and br.org_id=c.org_id and br.order_id=c.order_id
       JOIN report_fact_versions f on f.id=c.affected_fact_version_id and f.business_report_id=br.id and f.org_id=br.org_id
       ${where}
       ORDER BY c.created_at DESC
       LIMIT 100`,
      params,
    )
  ).rows;

  const whScope = await resolveScopedWarehouses(db, actor);
  const filtered =
    whScope === null
      ? rows
      : rows.filter((r) => typeof r.warehouse_id === "string" && whScope.includes(r.warehouse_id));

  return { items: filtered };
}

export async function getReportCorrectionCaseDetail(db: DB, actor: Actor, caseId: string) {
  await requireCorrectionStaffRead(db, actor);
  const caseRow = (
    await db.query<CorrectionCaseRow>(
      `SELECT * FROM report_correction_cases WHERE id = $1`,
      [caseId],
    )
  ).rows[0];
  guard(caseRow, "NOT_FOUND", `Report correction case '${caseId}' not found.`, 404);

  await requireCaseWarehouse(db,actor,caseRow);
  return loadCaseChildren(db, caseRow);
}

// Staff reasons, revocation decisions and reinspection notes are not approved
// customer copy. Project the same factual status for the list and detail views;
// staff retain the original evidence through the warehouse-scoped case endpoint.
export function customerCorrectionNotice(status: string) {
  switch (status) {
    case "revoked":
      return { en: "This report release has been revoked. Do not use this version.",
        zh: "该版报告已撤销，请勿继续使用。" };
    case "closed_with_limitations":
      return { en: "The affected samples are out of warehouse custody. The review closed without a physical reinspection.",
        zh: "相关样品已不在仓内，无法进行实物复检。本次纠偏已受限结案。" };
    case "superseded":
      return { en: "A revised report has replaced this version. Use the latest approved release.",
        zh: "修订版已替代此版本，请使用最新批准的报告。" };
    default:
      return { en: "A post-publication correction review is in progress.",
        zh: "报告发布后进入纠偏复核，尚未结案。" };
  }
}

export async function getCustomerReportCorrections(
  db: DB,
  actor: Actor,
  businessReportId: string,
) {
  await requireCustomerActive(db, actor);
  const orgId = organization(actor);

  const reportRow = (
    await db.query<{ id: string; org_id: string; report_code: string }>(
      `SELECT id, org_id, report_code
       FROM report_business_reports
       WHERE id = $1`,
      [businessReportId],
    )
  ).rows[0];
  guard(reportRow, "NOT_FOUND", `Business report '${businessReportId}' not found.`, 404);
  guard(reportRow.org_id === orgId, "FORBIDDEN", "Cannot inspect another organization's report corrections.", 403);

  const cases = (
    await db.query<{
      id: string;
      case_code: string;
      correction_kind: CorrectionKind;
      severity: CorrectionSeverity;
      responsibility: CorrectionResponsibility;
      status: CorrectionStatus;
      physical_custody_at_open: string;
      affected_release_id: string;
      new_release_id: string | null;
      revoked_at: string | null;
      closed_at: string | null;
      created_at: string;
    }>(
      `SELECT id, case_code, correction_kind, severity, responsibility, status,
              physical_custody_at_open, affected_release_id, new_release_id,
              revoked_at::text, closed_at::text, created_at::text
       FROM report_correction_cases
       WHERE business_report_id = $1 AND org_id = $2
       ORDER BY created_at DESC`,
      [businessReportId, orgId],
    )
  ).rows;

  return {
    business_report_id: reportRow.id,
    report_code: reportRow.report_code,
    external_recall_disclaimer_en: EXTERNAL_RECALL_DISCLAIMER_EN,
    external_recall_disclaimer_zh: EXTERNAL_RECALL_DISCLAIMER_ZH,
    items: cases.map(row => {
      const notice = customerCorrectionNotice(row.status);
      return {
        ...row, reason: notice.en, reason_zh: notice.zh,
        scope_summary: row.correction_kind,
        reinspection_blocked_reason: row.status === "closed_with_limitations" ? notice.en : null,
        resolution_note: row.closed_at ? notice.en : null,
      };
    }),
  };
}
