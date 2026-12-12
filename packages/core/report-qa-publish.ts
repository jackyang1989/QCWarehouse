import { assertOriginalPaidScopeValid } from "./paid-scope-recovery";
import { reportMediaSource } from "./report-evidence";
import { createHash } from "node:crypto";
import { z } from "zod";
import { activePublishBlockSql } from "./report-corrections";
import { applyReinspectionRelease, pendingQaReturnSql } from "./report-reinspection";
import { pool, transaction, type DB } from "../db";
import { audit, guard, lock, one, Problem, role, uuid, type Actor } from "./common";
import { staffAccess } from "./staff-access";
import { assertWarehouseAccess, resolveScopedWarehouses } from "./label-templates";
import { qaReturnPhotoEditVersion } from "./photo-editor";
import { computeEffectiveStaffPermissions, requireStaffPermission } from "./rbac-admin";
import {
  prepareReportStorage,
  startPostReportStorageClockForRelease,
} from "./ordinary-storage";
import {
  assertGoldenMatchingPublishable,
  assertReportQaSod,
  assertSampleComparisonPublishable,
  canonicalJson,
  enqueueReportRenderJob,
  extractTranslatableItemsFromFacts,
  freezeReportFacts,
  REPORT_LOCALES,
  resolveBusinessReportScope,
  resolveOrderWarehouseScope,
  resolveVariantWithScope,
  sha256Canonical,
  type ReportArtifactKind,
  type ReportLocale,
} from "./report-facts";
import {
  computeExpectedSourceDocumentHashForVariant,
  fetchAndVerifyStorageObjectBytesOutOfTx,
  prepareStorageObjectReadPlan,
} from "./report-renderer";

export const QA_ISSUE_CATEGORIES = [
  "SIZE_OUT_OF_TOLERANCE",
  "DEFECTS",
  "INCOMPLETE",
  "MISSING_PHOTO",
  "BLURRY_PHOTO",
  "TRANSLATION_ISSUE",
  "DATA_PHOTO_MISMATCH",
  "CUSTOMER_INSTRUCTION_UNMET",
  "RETEST_PENDING",
] as const;
export type QaIssueCategory = (typeof QA_ISSUE_CATEGORIES)[number];

export const QA_RETURN_TARGET_TYPES = [
  "checkpoint_result",
  "measurement_point",
  "defect_record",
  "photo_evidence",
  "photo_edit_version",
  "translation_item",
  "customer_requirement",
] as const;
export type QaReturnTargetType = (typeof QA_RETURN_TARGET_TYPES)[number];

export const QA_RETURN_OWNER_ROLES = [
  "inspector",
  "translator",
  "photo_editor",
  "warehouse_admin",
] as const;

export const oneClickGenerateSchema = z.object({
  reinspection_case_id: z.uuid().optional(),
  order_line_id: z.string().uuid(),
  compiled_batch_id: z.string().uuid().nullable().optional(),
  service_group_id: z.string().uuid().nullable().optional(),
  report_kind: z.enum(["product_inspection", "sample_comparison", "golden_sample_matching"]),
  template_semantic_version: z.string().trim().min(1).max(120).optional(),
  render_template_version: z.string().trim().min(1).max(120).optional(),
  artifact_kinds: z.array(z.enum(["pdf", "online_document"])).min(1).max(2).optional(),
  terminology_versions: z.record(z.string(), z.string().trim().min(1).max(60)).optional(),
  locale_translations: z
    .record(
      z.string(),
      z.array(
        z.object({
          source_key: z.string().trim().min(1).max(200),
          source_text: z.string().trim().min(1).max(2000).optional(),
          translated_text: z.string().trim().min(1).max(2000),
          source_kind: z.enum(["human", "ai_verified", "glossary", "passthrough"]).default("human"),
        }),
      ),
    )
    .optional(),
  customer_supplied_tolerances: z
    .record(
      z.string(),
      z.object({
        target: z.number().finite(),
        plus: z.number().finite().nonnegative(),
        minus: z.number().finite().nonnegative(),
        unit: z.string().trim().min(1).max(24),
      }),
    )
    .optional(),
  force_refreeze: z.boolean().optional(),
});

export const targetedReturnSchema = z.object({
  reason: z.string().trim().min(3).max(1200),
  verified_item_keys: z.array(z.string().trim().min(1).max(160)).max(500).optional(),
  items: z
    .array(
      z.object({
        target_type: z.enum(QA_RETURN_TARGET_TYPES),
        target_ref: z.string().trim().min(1).max(240),
        task_id: z.string().uuid().nullable().optional(),
        result_id: z.uuid().optional(),
        item_code: z.string().trim().min(1).max(80).nullable().optional(),
        issue_category: z.enum(QA_ISSUE_CATEGORIES),
        owner_role: z.enum(QA_RETURN_OWNER_ROLES),
        assigned_to: z.string().uuid().nullable().optional(),
        reason: z.string().trim().min(3).max(1200),
        required_action: z.string().trim().max(1200).nullable().optional(),
        photo_edit_version_id: z.string().uuid().optional(),
      }),
    )
    .min(1)
    .max(50),
});

export const resolveQaReturnItemSchema = z.object({
  resolution_note: z.string().trim().min(2).max(1200),
  after_snapshot: z.record(z.string(), z.unknown()).optional(),
});

export const verifyQaReturnItemSchema = z.object({
  note: z.string().trim().max(500).optional(),
});

export const publishBusinessReleaseSchema = z.object({
  expected_fact_version_id:z.string().uuid().optional(),
  expected_candidates:z.array(z.object({variant_id:z.string().uuid(),sha256:z.string().regex(/^[a-f0-9]{64}$/)})).min(1).max(4).optional(),
  release_kind: z.enum(["initial_delivery", "supplemental_locale", "amendment"]).optional(),
  target_locales: z.array(z.enum(REPORT_LOCALES)).min(1).max(2).optional(),
  notes: z.string().trim().max(1200).optional(),
});

function releaseCode(prefix = "REL"): string {
  return `${prefix}-${uuid().slice(0, 8).toUpperCase()}`;
}

function extractIssueBucketsFromFacts(
  facts: Record<string, unknown>,
  variants: Array<Record<string, unknown>>,
  returnItems: Array<Record<string, unknown>>,
): Record<QaIssueCategory, Array<Record<string, unknown>>> {
  const buckets: Record<QaIssueCategory, Array<Record<string, unknown>>> = {
    SIZE_OUT_OF_TOLERANCE: [],
    DEFECTS: [],
    INCOMPLETE: [],
    MISSING_PHOTO: [],
    BLURRY_PHOTO: [],
    TRANSLATION_ISSUE: [],
    DATA_PHOTO_MISMATCH: [],
    CUSTOMER_INSTRUCTION_UNMET: [],
    RETEST_PENDING: [],
  };

  const results = Array.isArray(facts.inspection_results)
    ? (facts.inspection_results as Array<Record<string, unknown>>)
    : [];
  for (const r of results) {
    const tol =
      r.tolerance && typeof r.tolerance === "object"
        ? (r.tolerance as Record<string, unknown>)
        : null;
    if (tol?.within_customer_tolerance === false || r.within_tolerance === false) {
      buckets.SIZE_OUT_OF_TOLERANCE.push({
        source: "fact",
        task_id: r.task_id ?? null,
        item_key: r.item_key ?? null,
        unit: tol?.unit ?? r.unit ?? null,
        typed_value: r.typed_value ?? null,
        target: tol?.target ?? null,
        deviation: tol?.deviation ?? null,
      });
    }
    const status = String(r.status ?? "");
    if (status === "NOT_TESTED" || status === "UNABLE_TO_TEST" || status === "PENDING_RETEST") {
      buckets.INCOMPLETE.push({
        source: "fact",
        task_id: r.task_id ?? null,
        item_key: r.item_key ?? null,
        status,
      });
    }
    if (status === "PENDING_RETEST") {
      buckets.RETEST_PENDING.push({
        source: "fact",
        task_id: r.task_id ?? null,
        item_key: r.item_key ?? null,
      });
    }
  }

  const defects = Array.isArray(facts.defects)
    ? (facts.defects as Array<Record<string, unknown>>)
    : [];
  for (const d of defects) {
    const links = Array.isArray(d.evidence_links) ? d.evidence_links : [];
    buckets.DEFECTS.push({
      source: "defect",
      defect_id: d.id ?? null,
      defect_no: d.defect_no ?? null,
      severity: d.severity ?? null,
      warehouse_item_id: d.warehouse_item_id ?? null,
      linked_evidence_count: links.length,
    });
    if (links.length === 0) {
      buckets.MISSING_PHOTO.push({
        source: "defect_without_evidence",
        defect_id: d.id ?? null,
        defect_no: d.defect_no ?? null,
      });
    }
  }

  for (const v of variants) {
    const blockers = Array.isArray(v.blockers) ? (v.blockers as Array<Record<string, unknown>>) : [];
    for (const b of blockers) {
      buckets.TRANSLATION_ISSUE.push({
        source: "variant_blocker",
        variant_id: v.id,
        locale: v.locale,
        source_key: b.source_key ?? null,
        reason: b.reason ?? "missing_translation",
      });
    }
  }

  for (const ri of returnItems) {
    if (!ri.pending_for_current) continue;
    const cat = String(ri.issue_category ?? "") as QaIssueCategory;
    if (cat in buckets) {
      buckets[cat].push({
        source: "qa_return_item",
        return_item_id: ri.id,
        status: ri.status,
        item_code: ri.item_code,
        target_type: ri.target_type,
        target_ref: ri.target_ref,
        reason: ri.reason,
        owner_role: ri.owner_role,
      });
    }
  }

  return buckets;
}

type PointIdentity = {
  result_id:string; item_code:string; warehouse_item_id:string;
  root_task_id:string; task_id:string; source_case_id:string|null;
};

// A single group task can own several results for the same checkpoint. Map
// both supported component forms to the physical unit through the signed
// task, commissioned group and selected plan. Do not infer it from row order.
async function groupPointIdentities(db:DB, fact:{id:string;facts:Record<string,unknown>}) {
  const result=new Map<string,PointIdentity>();
  if (!["sample_comparison","golden_sample_matching"].includes(String(fact.facts.report_kind))) return result;
  const identities=await db.query<PointIdentity>(`
    select p->>'id' result_id, unit.code item_code, unit.id warehouse_item_id,
           src.id root_task_id, t.id task_id, rt.correction_case_id source_case_id
    from report_fact_versions f
    join report_business_reports br on br.id=f.business_report_id and br.org_id=f.org_id
    cross join lateral jsonb_array_elements(f.facts->'inspection_results') p
    join inspection_tasks t on t.id::text=p->>'task_id' and t.order_line_id=br.order_line_id
    left join report_reinspection_tasks rt on rt.task_id=t.id
    join inspection_tasks src on src.id=coalesce(rt.source_task_id,t.id) and src.order_line_id=t.order_line_id
      and src.id::text=coalesce(p->>'source_task_id',p->>'task_id')
      and src.compiled_batch_id=t.compiled_batch_id and src.warehouse_id=t.warehouse_id
    join inspection_groups g on g.id=src.group_id and g.order_line_id=br.order_line_id
    join group_members gm on gm.group_id=g.id and gm.order_line_id=g.order_line_id
    join order_line_item_links link on link.id=gm.assignment_id and link.org_id=f.org_id
      and link.order_line_id=br.order_line_id and link.unlinked_at is null
    join warehouse_items unit on unit.id=link.item_id and unit.org_id=f.org_id
    join sampling_plan_items spi on spi.assignment_id=link.id and spi.warehouse_item_id=unit.id
      and spi.plan_version_id=src.sampling_plan_version_id and spi.org_id=f.org_id
      and spi.selection_role in ('selected_for_inspection','replacement_in')
    where f.id=$1 and p->>'component' in (unit.id::text,unit.code)
      and f.facts#>>'{sampling_disclosure,plan_version_id}'=spi.plan_version_id::text
      and (f.facts#>'{sampling_disclosure,inspected_item_codes}') ? unit.code
      and f.facts->'tasks' @> jsonb_build_array(jsonb_build_object('id',src.id,'group_id',g.id))
      and (rt.task_id is null or (rt.source_assignment_id=link.id and rt.warehouse_item_id=unit.id
        and rt.correction_case_id=t.reinspection_case_id and t.assignment_id=link.id
        and rt.points @> jsonb_build_array(jsonb_build_object('id',p->>'source_result_id','component',p->>'component','item_key',p->>'item_key'))))
      and ((g.purpose='compare' and br.report_kind='sample_comparison' and f.facts#>'{comparison,members}'
        @> jsonb_build_array(jsonb_build_object('item_id',unit.id,'item_code',unit.code,'assignment_id',link.id)))
        or (g.purpose='reference_match' and br.report_kind='golden_sample_matching'
          and (f.facts#>'{golden_benchmark,reference_ids}') ? g.reference_id::text))`,[fact.id]);
  const ambiguous=new Set<string>();
  for (const row of identities.rows) {
    if (result.has(row.result_id)) ambiguous.add(row.result_id);
    result.set(row.result_id,row);
  }
  for(const id of ambiguous) result.delete(id);
  return result;
}

function buildBeforeSnapshotForReturnItem(
  item: z.output<typeof targetedReturnSchema>["items"][number],
  facts: Record<string, unknown>,
  variant: { id: string; locale: string; translation_snapshot: Array<Record<string, unknown>> },
): Record<string, unknown> {
  if (item.target_type === "translation_item") {
    const match = variant.translation_snapshot.find((t) => String(t.source_key ?? "") === item.target_ref) ?? null;
    return {
      locale: variant.locale,
      target_ref: item.target_ref,
      translation_entry: match,
    };
  }
  if (item.target_type === "defect_record") {
    const defects = Array.isArray(facts.defects) ? (facts.defects as Array<Record<string, unknown>>) : [];
    const match = defects.find((d) => String(d.id ?? "") === item.target_ref || String(d.defect_no ?? "") === item.target_ref) ?? null;
    return {
      target_ref: item.target_ref,
      task_id: item.task_id ?? (typeof match?.inspection_task_id === "string" ? match.inspection_task_id : null),
      defect: match,
    };
  }
  if (item.target_type === "photo_evidence" || item.target_type === "photo_edit_version") {
    const evidence = Array.isArray(facts.evidence_index) ? (facts.evidence_index as Array<Record<string, unknown>>) : [];
    const match =
      evidence.find(
        (e) =>
          String(e.evidence_id ?? "") === item.target_ref ||
          String(e.latest_edit_version_id ?? "") === item.target_ref ||
          String(e.capture_key ?? "") === item.target_ref,
      ) ?? null;
    return {
      target_ref: item.target_ref,
      task_id: item.task_id ?? (typeof match?.task_id === "string" ? match.task_id : null),
      evidence: match,
    };
  }
  const results = Array.isArray(facts.inspection_results) ? (facts.inspection_results as Array<Record<string, unknown>>) : [];
  const candidates=results.filter(r=>r.item_key===item.target_ref &&
    (!item.task_id || r.task_id===item.task_id) && (!item.result_id || r.id===item.result_id));
  guard(candidates.length<=1,"REPORT_QA_TARGET_MISMATCH",
    "Several samples share this checkpoint. Select the exact reading to return.",409);
  const match=candidates[0]??null;
  return {
    target_ref: item.target_ref,
    task_id: item.task_id ?? match?.task_id ?? null,
    result: match,
  };
}

function computeLifecycleStage(
  variants: Array<Record<string, unknown>>,
  releases: Array<Record<string, unknown>>,
  attempts: Array<Record<string, unknown>>,
): string {
  const hasPublishedRelease = releases.some((r) => r.release_kind === "initial_delivery");
  if (hasPublishedRelease && variants.every(v=>v.published_at)) return "published";
  const latestAttempt = attempts[0] ?? null;
  if (
    latestAttempt &&
    latestAttempt.status === "failed" &&
    (latestAttempt.failure_stage === "storage_verify" || latestAttempt.failure_stage === "db_commit")
  ) {
    return "publish_failed";
  }
  if (variants.some((v) => v.qa_status === "qa_returned")) return "qa_returned";
  if (variants.some((v) => v.render_status === "render_failed")) return "render_failed";
  if (variants.some((v) => v.render_status === "rendering")) return "rendering";
  if (variants.some((v) => v.render_status === "ready_to_render" || v.render_status === "pending_translation")) {
    return "waiting";
  }
  if (variants.length > 0 && variants.every((v) => v.render_status === "rendered" && v.qa_status === "qa_approved")) {
    return "qa_approved";
  }
  if (variants.some((v) => v.render_status === "rendered")) return "pending_qa";
  return "waiting";
}

function buildRevisionDiffSummary(
  currentFact: { fact_version: number; facts: Record<string, unknown> } | null,
  previousFact: { fact_version: number; facts: Record<string, unknown> } | null,
  variants: Array<Record<string, unknown>>,
  supersededVariants: Array<Record<string, unknown>>,
  previousFactVariants: Array<Record<string, unknown>> = [],
) {
  const measurementDiffs: Array<Record<string, unknown>> = [];
  const defectDiffs: Array<Record<string, unknown>> = [];
  if (currentFact && previousFact) {
    const prevResults = Array.isArray(previousFact.facts.inspection_results)
      ? (previousFact.facts.inspection_results as Array<Record<string, unknown>>)
      : [];
    const currResults = Array.isArray(currentFact.facts.inspection_results)
      ? (currentFact.facts.inspection_results as Array<Record<string, unknown>>)
      : [];
    // Both sides are keyed by the original task AND member. A follow-up visit
    // replaces a point on that member, not every sibling with the same metric.
    const measurementKey=(r:Record<string,unknown>)=>
      JSON.stringify([r.source_task_id??r.task_id,r.component])+":"+r.item_key;
    const label=(r:Record<string,unknown>,facts:Record<string,unknown>)=>{
      const members=(facts.comparison as {members?:Array<{item_id:string;item_code:string}>}|null)?.members;
      const tasks=(facts.tasks as Array<{id:string;item_code?:string}>|undefined);
      const item=members?.find(m=>m.item_id===r.component || m.item_code===r.component)?.item_code
        ?? tasks?.find(t=>t.id===r.task_id)?.item_code;
      return {item_key:r.item_key,item_code:item??null,point_label_en:r.point_label_en??null,point_label_zh:r.point_label_zh??null};
    };
    const prevMap = new Map(prevResults.map(r=>[measurementKey(r),r]));
    const currMap = new Map(currResults.map(r=>[measurementKey(r),r]));
    for (const curr of currResults) {
      const k = measurementKey(curr);
      const prev = prevMap.get(k);
      if (!prev) {
        measurementDiffs.push({
          key: k, ...label(curr,currentFact.facts),
          change: "added",
          after_unit: curr.unit ?? null,
          after_value: curr.typed_value ?? null,
          after_status: curr.status ?? null,
        });
      } else if (canonicalJson(prev) !== canonicalJson(curr)) {
        measurementDiffs.push({
          key: k, ...label(curr,currentFact.facts),
          change: "modified",
          before_value: prev.typed_value ?? null,
          after_value: curr.typed_value ?? null,
          before_status: prev.status ?? null,
          after_status: curr.status ?? null,
          before_unit: prev.unit ?? null,
          after_unit: curr.unit ?? null,
        });
      }
    }
    for (const prev of prevResults) {
      const k = measurementKey(prev);
      if (!currMap.has(k)) {
        measurementDiffs.push({
          key: k, ...label(prev,previousFact.facts),
          change: "removed",
          before_value: prev.typed_value ?? null,
          before_status: prev.status ?? null,
          before_unit: prev.unit ?? null,
        });
      }
    }

    const prevDefects = Array.isArray(previousFact.facts.defects)
      ? (previousFact.facts.defects as Array<Record<string, unknown>>)
      : [];
    const currDefects = Array.isArray(currentFact.facts.defects)
      ? (currentFact.facts.defects as Array<Record<string, unknown>>)
      : [];
    const prevDefMap = new Map(prevDefects.map((d) => [String(d.id ?? d.defect_no), d]));
    const currDefMap = new Map(currDefects.map((d) => [String(d.id ?? d.defect_no), d]));
    for (const cd of currDefects) {
      const dk = String(cd.id ?? cd.defect_no);
      const pd = prevDefMap.get(dk);
      if (!pd) {
        defectDiffs.push({
          key: String(cd.defect_no ?? dk),
          change: "added",
          after_value: cd.note_zh ?? cd.description_zh ?? cd.title_zh ?? null,
        });
      } else if (canonicalJson(pd) !== canonicalJson(cd)) {
        defectDiffs.push({
          key: String(cd.defect_no ?? dk),
          change: "modified",
          before_value: pd.note_zh ?? pd.description_zh ?? pd.severity ?? null,
          after_value: cd.note_zh ?? cd.description_zh ?? cd.severity ?? null,
        });
      }
    }
    for (const pd of prevDefects) {
      const dk = String(pd.id ?? pd.defect_no);
      if (!currDefMap.has(dk)) {
        defectDiffs.push({
          key: String(pd.defect_no ?? dk),
          change: "removed",
          before_value: pd.note_zh ?? pd.description_zh ?? pd.title_zh ?? null,
        });
      }
    }
  }

  const translationDiffs: Array<Record<string, unknown>> = [];
  for (const live of variants) {
    const olderSameFact = supersededVariants.find(
      (o) =>
        o.fact_version_id === live.fact_version_id &&
        o.locale === live.locale &&
        o.artifact_kind === live.artifact_kind &&
        Number(o.generation_revision) === Number(live.generation_revision) - 1,
    );
    const olderPrevFact = !olderSameFact
      ? previousFactVariants.find(
          (o) => o.locale === live.locale && o.artifact_kind === live.artifact_kind,
        )
      : null;
    const older = olderSameFact ?? olderPrevFact;
    if (!older) continue;
    const oldEntries = Array.isArray(older.translation_snapshot)
      ? (older.translation_snapshot as Array<Record<string, unknown>>)
      : [];
    const newEntries = Array.isArray(live.translation_snapshot)
      ? (live.translation_snapshot as Array<Record<string, unknown>>)
      : [];
    const oldMap = new Map(oldEntries.map((e) => [String(e.source_key ?? ""), e]));
    for (const ne of newEntries) {
      const sk = String(ne.source_key ?? "");
      const oe = oldMap.get(sk);
      if (!oe || oe.translated_text !== ne.translated_text) {
        translationDiffs.push({
          locale: live.locale,
          artifact_kind: live.artifact_kind,
          source_key: sk,
          source_text: ne.source_text ?? null,
          before_translated_text: oe?.translated_text ?? null,
          after_translated_text: ne.translated_text ?? null,
          from_generation_revision: older.generation_revision,
          to_generation_revision: live.generation_revision,
        });
      }
    }
  }

  return {
    compared_fact_versions: currentFact && previousFact ? [previousFact.fact_version, currentFact.fact_version] : null,
    measurement_and_fact_diffs: measurementDiffs,
    defect_diffs: defectDiffs,
    translation_diffs: translationDiffs,
  };
}

export async function oneClickGenerateBusinessReportForQa(
  db: DB,
  actor: Actor,
  rawInput: unknown,
) {
  await requireStaffPermission(db, actor, "report.facts_freeze");
  const input = oneClickGenerateSchema.parse(rawInput);

  const line = (
    await db.query<{
      id: string;
      org_id: string;
      order_id: string;
      order_state: string;
      commerce_cart_id: string | null;
      service_type: string;
      order_warehouse_id: string | null;
    }>(
      `SELECT ol.id, ol.org_id, ol.order_id, o.state AS order_state,o.commerce_cart_id,st.code AS service_type,
              COALESCE(
                (SELECT t.warehouse_id FROM inspection_tasks t
                 WHERE t.order_line_id = ol.id AND t.state <> 'VOID'
                 ORDER BY t.id DESC LIMIT 1),
                (SELECT COALESCE(sl.warehouse_id, p.warehouse_id) FROM order_line_item_links l
                 JOIN warehouse_items w ON w.id = l.item_id
                 LEFT JOIN storage_locations sl ON sl.id = w.location_id
                 LEFT JOIN packages p ON p.id = w.package_id
                 WHERE l.order_line_id = ol.id AND l.unlinked_at IS NULL
                 ORDER BY l.linked_at DESC LIMIT 1)
              ) AS order_warehouse_id
       FROM order_lines ol
       JOIN orders o ON o.id = ol.order_id AND o.org_id=ol.org_id
       JOIN service_offers so ON so.id=ol.offer_id
       JOIN service_types st ON st.id=so.service_type_id
       WHERE ol.id = $1`,
      [input.order_line_id],
    )
  ).rows[0];
  guard(line, "NOT_FOUND", `Order line '${input.order_line_id}' not found.`, 404);
  await assertWarehouseAccess(db, actor, line.order_warehouse_id);

  // Completeness gates (§48.1): no open order_blocks (other than post-publish correction freeze being resolved by an amendment) and no open workbench exceptions on active tasks
  const unresolvedBlocks = (
    await db.query<{ id: string; reason: string; object_key: string }>(
      `SELECT id, reason, object_key
       FROM order_blocks
       WHERE order_id = $1
         AND resolved_at IS NULL
         AND reason <> 'report_correction_freeze'`,
      [line.order_id],
    )
  ).rows;
  guard(
    unresolvedBlocks.length === 0,
    "REPORT_BLOCKED",
    `Order has unresolved blocking conditions before report submission: ${JSON.stringify(unresolvedBlocks)}`,
    409,
  );

  const taskFilterSql = input.compiled_batch_id
    ? `order_line_id = $1 AND compiled_batch_id = $2 AND state <> 'VOID'`
    : `order_line_id = $1 AND state <> 'VOID'`;
  const taskFilterParams = input.compiled_batch_id
    ? [line.id, input.compiled_batch_id]
    : [line.id];

  if(line.commerce_cart_id) {
    const expectedKind = {inspection:"product_inspection",compare:"sample_comparison",reference_match:"golden_sample_matching"}[line.service_type];
    guard(expectedKind===input.report_kind,"REPORT_FACTS_INCOMPLETE","Select the report for the purchased service.",422);
    const scope=(await db.query<{state:string;warehouse_id:string|null}>(
      `SELECT state,warehouse_id FROM inspection_tasks WHERE ${taskFilterSql}`, taskFilterParams)).rows;
    guard(scope.length && scope.every(t=>t.state==="SUBMITTED"||t.state==="QA_APPROVED"),"REPORT_FACTS_INCOMPLETE",
      "Submit all inspection tasks in this report scope first.",422);
    for(const warehouse of new Set(scope.map(t=>t.warehouse_id))) await assertWarehouseAccess(db,actor,warehouse);
  }

  const openExceptions = (
    await db.query<{ id: string; task_id: string; exception_type: string; check_key: string | null }>(
      `SELECT e.id, e.task_id, e.exception_type, e.check_key
       FROM inspection_task_exceptions e
       WHERE e.task_id IN (SELECT id FROM inspection_tasks WHERE ${taskFilterSql})
         AND e.status = 'open'`,
      taskFilterParams,
    )
  ).rows;
  guard(
    openExceptions.length === 0,
    "REPORT_COMPLETENESS_BLOCKED",
    `Resolve open inspection workbench exceptions before one-click report generation: ${JSON.stringify(openExceptions)}`,
    409,
  );

  const zeroUuid = "00000000-0000-0000-0000-000000000000";
  const existingBr = (
    await db.query<{ id: string; current_fact_version: number | null }>(
      `SELECT id, current_fact_version FROM report_business_reports
       WHERE order_line_id = $1
         AND COALESCE(compiled_batch_id, $2::uuid) = COALESCE($3::uuid, $2::uuid)
         AND report_kind = $4`,
      [input.order_line_id, zeroUuid, input.compiled_batch_id ?? null, input.report_kind],
    )
  ).rows[0];

  let reusedFacts = false;
  let freezeResult: {
    business_report: Record<string, unknown>;
    fact_version: Record<string, unknown>;
    variants: Array<Record<string, unknown>>;
  } | null = null;

  if (existingBr && !input.force_refreeze && !input.reinspection_case_id) {
    const currentFact = (
      await db.query<{ id: string; fact_version: number; created_at: string }>(
        `SELECT id, fact_version, created_at FROM report_fact_versions WHERE business_report_id = $1 AND status = 'frozen'`,
        [existingBr.id],
      )
    ).rows[0];
    if (currentFact) {
      const anyFactReturns =
        (
          await db.query<{ count: number }>(
            `SELECT count(*)::int AS count FROM report_qa_return_items
             WHERE fact_version_id = $1 AND target_type <> 'translation_item'`,
            [currentFact.id],
          )
        ).rows[0]?.count ?? 0;
      const nonTerminals =
        (
          await db.query<{ count: number }>(
            `SELECT count(*)::int AS count FROM inspection_tasks
             WHERE ${taskFilterSql} AND state NOT IN ('SUBMITTED', 'QA_APPROVED')`,
            taskFilterParams,
          )
        ).rows[0]?.count ?? 0;
      const tsParamIdx = taskFilterParams.length + 1;
      const mutatedAfterFreeze =
        (
          await db.query<{ count: number }>(
            `SELECT (
               (SELECT count(*) FROM inspection_results ir
                WHERE ir.task_id IN (SELECT id FROM inspection_tasks WHERE ${taskFilterSql})
                  AND ir.recorded_at > $${tsParamIdx})
               +
               (SELECT count(*) FROM inspection_defect_findings df
                WHERE df.inspection_task_id IN (SELECT id FROM inspection_tasks WHERE ${taskFilterSql})
                  AND df.updated_at > $${tsParamIdx})
               +
               (SELECT count(*) FROM evidence_photo_edit_versions epv
                WHERE epv.inspection_task_id IN (SELECT id FROM inspection_tasks WHERE ${taskFilterSql})
                  AND epv.updated_at > $${tsParamIdx})
             )::int AS count`,
            [...taskFilterParams, currentFact.created_at],
          )
        ).rows[0]?.count ?? 0;
      if (anyFactReturns === 0 && nonTerminals === 0 && mutatedAfterFreeze === 0) {
        await assertOriginalPaidScopeValid(db,line.order_id,{order_line_id:line.id,fact_version_id:currentFact.id});
        reusedFacts = true;
        const brRow = await one<Record<string, unknown>>(
          db,
          `SELECT * FROM report_business_reports WHERE id = $1`,
          [existingBr.id],
        );
        const fvRow = await one<Record<string, unknown>>(
          db,
          `SELECT * FROM report_fact_versions WHERE id = $1`,
          [currentFact.id],
        );
        const liveVariants = (
          await db.query<Record<string, unknown>>(
            `SELECT * FROM report_language_variants
             WHERE fact_version_id = $1 AND render_status <> 'superseded'
             ORDER BY locale, artifact_kind`,
            [currentFact.id],
          )
        ).rows;
        freezeResult = {
          business_report: brRow,
          fact_version: fvRow,
          variants: liveVariants,
        };
      }
    }
  }

  let reusedReinspection=false;
  if (!freezeResult) {
    const receipt = await freezeReportFacts(db, actor, input);
    reusedReinspection=receipt.reused_reinspection===true;
    if(reusedReinspection) reusedFacts=true;
    freezeResult=receipt;
  }

  const renderJobs: Array<Record<string, unknown>> = [];
  for (const variant of reusedReinspection?[]:freezeResult.variants) {
    if (variant.render_status === "ready_to_render") {
      const enq = await enqueueReportRenderJob(db, actor, String(variant.id), {
        ...(input.render_template_version ? { render_template_version: input.render_template_version } : {}),
      });
      renderJobs.push({ variant_id: variant.id, ...enq });
    }
  }

  await audit(db, actor, "report_one_click_submitted", "report_business_reports", String(freezeResult.business_report.id), {
    reused_facts: reusedFacts,
    fact_version: freezeResult.fact_version.fact_version,
    enqueued_jobs: renderJobs.length,
  });

  return {
    reused_facts: reusedFacts,
    business_report: freezeResult.business_report,
    fact_version: freezeResult.fact_version,
    variants: freezeResult.variants,
    render_jobs: renderJobs,
  };
}


// PAGE-H19 accepts an exact report identity, never a free search or an order ID.
// A stale fact, superseded variant or mismatched artifact is not a link to the
// newest generation. Resolve one identity only and recheck warehouse ownership.
export async function resolveReportQaTarget(db:DB,actor:Actor,id:string) {
  role(actor,...staffAccess.reportEditing);
  await requireStaffPermission(db,actor,"report.facts_read");
  const deny="This report version is unavailable. Open its authorized queue entry.";
  const hits=(await db.query<{kind:string}>(`
    SELECT 'legacy' kind FROM report_versions WHERE id=$1
    UNION ALL SELECT 'legacy_candidate' FROM legacy_report_candidates WHERE id=$1
    UNION ALL SELECT 'business' FROM report_business_reports WHERE id=$1
    UNION ALL SELECT 'fact' FROM report_fact_versions WHERE id=$1
    UNION ALL SELECT 'variant' FROM report_language_variants WHERE id=$1
    UNION ALL SELECT 'artifact' FROM report_render_artifacts WHERE id=$1`,[id])).rows;
  guard(hits.length===1,"NOT_FOUND",deny,404);
  const kind=hits[0].kind;
  if(kind==="legacy"||kind==="legacy_candidate"){
    const row=(await db.query<{version_id:string;revision:number;candidate_id:string|null;order_id:string}>(
      `SELECT v.id version_id,v.revision,r.order_id,c.id candidate_id
       FROM report_versions v JOIN reports r ON r.id=v.report_id
       LEFT JOIN legacy_report_candidates c ON c.version_id=v.id AND c.revision=v.revision AND v.state='submitted'
       WHERE CASE WHEN $2='legacy' THEN v.id=$1 ELSE c.id=$1 END`,[id,kind])).rows[0];
    guard(row,"NOT_FOUND",deny,404);
    await assertWarehouseAccess(db,actor,await resolveOrderWarehouseScope(db,row.order_id));
    return {kind:"legacy",version_id:row.version_id,revision:row.revision,
      candidate_id:kind==="legacy_candidate"?row.candidate_id:null};
  }
  const row=(await db.query<{
    business_report_id:string;report_code:string;order_public_no:string;fact_id:string;
    variant_id:string|null;artifact_id:string|null;locale:string|null;artifact_kind:string|null;
  }>(`SELECT b.id business_report_id,b.report_code,o.public_no order_public_no,f.id fact_id,
            v.id variant_id,a.id artifact_id,v.locale,v.artifact_kind
       FROM report_business_reports b JOIN orders o ON o.id=b.order_id AND o.org_id=b.org_id
       JOIN report_fact_versions f ON f.business_report_id=b.id AND f.org_id=b.org_id
          AND f.fact_version=b.current_fact_version AND f.status='frozen'
       LEFT JOIN report_language_variants v ON $2 IN ('variant','artifact')
          AND v.business_report_id=b.id AND v.fact_version_id=f.id AND v.org_id=b.org_id AND v.render_status<>'superseded'
       LEFT JOIN LATERAL (
          SELECT ra.id FROM report_render_artifacts ra WHERE ra.variant_id=v.id AND ra.fact_version_id=f.id
            AND ra.business_report_id=b.id AND ra.output_sha256=v.candidate_sha256
            AND ra.storage_object_id=v.candidate_storage_object_id AND ra.locale=v.locale AND ra.artifact_kind=v.artifact_kind
            ORDER BY ra.created_at DESC,ra.id DESC LIMIT 1
       ) a ON $2='artifact'
       WHERE CASE $2 WHEN 'business' THEN b.id=$1 WHEN 'fact' THEN f.id=$1 WHEN 'variant' THEN v.id=$1 ELSE a.id=$1 END`,
    [id,kind])).rows;
  guard(row.length===1,"NOT_FOUND",deny,404);
  const {warehouseId}=await resolveBusinessReportScope(db,row[0].business_report_id);
  await assertWarehouseAccess(db,actor,warehouseId);
  return {kind:"business",...row[0]};
}

export async function listBusinessReportQaQueue(
  db: DB,
  actor: Actor,
  filters?: { issue_category?: string | null; status?: string | null; search?: string | null },
) {
  await requireStaffPermission(db, actor, "report.facts_read");
  const whScope = await resolveScopedWarehouses(db, actor);

  const reports = (
    await db.query<Record<string, unknown>>(
      `WITH scoped AS (SELECT br.*, o.public_no AS order_public_no, o.state AS order_state,
              (SELECT COUNT(*)::int FROM report_qa_return_items ri
               JOIN report_fact_versions fv ON fv.business_report_id = ri.business_report_id
               WHERE fv.business_report_id = br.id AND fv.status = 'frozen' AND ${pendingQaReturnSql("fv.id")}) AS open_return_count,
              (SELECT COALESCE(
                (SELECT t.warehouse_id FROM inspection_tasks t
                 WHERE t.order_line_id = br.order_line_id AND t.state <> 'VOID'
                 ORDER BY t.id DESC LIMIT 1),
                (SELECT COALESCE(sl.warehouse_id, p.warehouse_id) FROM order_line_item_links l
                 JOIN warehouse_items w ON w.id = l.item_id
                 LEFT JOIN storage_locations sl ON sl.id = w.location_id
                 LEFT JOIN packages p ON p.id = w.package_id
                 WHERE l.order_line_id = br.order_line_id AND l.unlinked_at IS NULL
                 ORDER BY l.linked_at DESC LIMIT 1)
              )) AS warehouse_id
       FROM report_business_reports br
       JOIN orders o ON o.id = br.order_id AND o.org_id = br.org_id)
       SELECT * FROM scoped
       WHERE ($1::text[] IS NULL OR warehouse_id::text=ANY($1::text[]))
         AND ($2::text='' OR strpos(upper(order_public_no),upper($2))>0 OR strpos(upper(report_code),upper($2))>0)
       ORDER BY updated_at DESC, id DESC
       LIMIT 100`,
      [whScope,(filters?.search??"").trim().slice(0,90)],
    )
  ).rows;

  const scoped = reports.filter((r) => {
    if (whScope === null) return true;
    return typeof r.warehouse_id === "string" && whScope.includes(r.warehouse_id);
  });

  const queue: Array<Record<string, unknown>> = [];
  for (const r of scoped) {
    const fact = (
      await db.query<Record<string, unknown>>(
        `SELECT id, fact_version, fact_hash, report_locale_set, primary_report_locale, facts
         FROM report_fact_versions
         WHERE business_report_id = $1 AND status = 'frozen'
         LIMIT 1`,
        [r.id],
      )
    ).rows[0] ?? null;
    const variants = fact
      ? (
          await db.query<Record<string, unknown>>(
            `SELECT id, locale, artifact_kind, generation_revision, render_status, qa_status,
                    candidate_sha256, published_sha256, published_at, blockers
             FROM report_language_variants
             WHERE fact_version_id = $1 AND render_status <> 'superseded'
             ORDER BY locale, artifact_kind`,
            [fact.id],
          )
        ).rows
      : [];
    const releases = (
      await db.query<Record<string, unknown>>(
        `SELECT id, release_kind, delivered_locales, bundle_sha256, published_at
         FROM report_publish_releases WHERE business_report_id = $1 ORDER BY published_at DESC`,
        [r.id],
      )
    ).rows;
    const attempts = (
      await db.query<Record<string, unknown>>(
        `SELECT status, failure_stage, error_code FROM report_publish_attempts
         WHERE business_report_id = $1 ORDER BY created_at DESC LIMIT 1`,
        [r.id],
      )
    ).rows;
    const openReturnRows = fact
      ? (
          await db.query<Record<string, unknown>>(
            `SELECT ri.*,true AS pending_for_current FROM report_qa_return_items ri WHERE ${pendingQaReturnSql("$1")}`,
            [fact.id],
          )
        ).rows
      : [];

    const stage = computeLifecycleStage(variants, releases, attempts);
    const buckets = fact ? extractIssueBucketsFromFacts(fact.facts as Record<string, unknown>, variants, openReturnRows) : null;

    if (filters?.status && filters.status !== stage) continue;
    if (filters?.issue_category && filters.issue_category in (buckets ?? {})) {
      const hit = buckets?.[filters.issue_category as QaIssueCategory] ?? [];
      if (hit.length === 0) continue;
    }

    queue.push({
      ...r,
      stage,
      current_fact: fact
        ? {
            id: fact.id,
            fact_version: fact.fact_version,
            fact_hash: fact.fact_hash,
            report_locale_set: fact.report_locale_set,
            primary_report_locale: fact.primary_report_locale,
          }
        : null,
      variants,
      releases,
      issue_counts: buckets
        ? Object.fromEntries(Object.entries(buckets).map(([k, v]) => [k, v.length]))
        : {},
    });
  }

  return { queue };
}

export async function getBusinessReportQaWorkbench(
  db: DB,
  actor: Actor,
  businessReportId: string,
  filters?: { issue_category?: string | null },
) {
  await requireStaffPermission(db, actor, "report.facts_read");
  const { businessReport, warehouseId } = await resolveBusinessReportScope(db, businessReportId);
  await assertWarehouseAccess(db, actor, warehouseId);

  const factVersions = (
    await db.query<{
      id: string;
      fact_version: number;
      fact_hash: string;
      facts: Record<string, unknown>;
      report_locale_set: ReportLocale[];
      primary_report_locale: ReportLocale;
      status: string;
      created_by: string;
      created_at: string;
    }>(
      `SELECT id, fact_version, fact_hash, facts, report_locale_set, primary_report_locale,
              status, created_by, created_at
       FROM report_fact_versions
       WHERE business_report_id = $1
       ORDER BY fact_version DESC`,
      [businessReportId],
    )
  ).rows;
  const currentFact = factVersions.find((f) => f.status === "frozen") ?? factVersions[0] ?? null;
  const previousFact = currentFact
    ? factVersions.find((f) => f.fact_version === currentFact.fact_version - 1) ?? null
    : null;

  const allVariants = currentFact
    ? (
        await db.query<Record<string, unknown>>(
          `SELECT * FROM report_language_variants
           WHERE fact_version_id = $1
           ORDER BY locale, artifact_kind, generation_revision DESC`,
          [currentFact.id],
        )
      ).rows
    : [];
  const liveVariants = allVariants.filter((v) => v.render_status !== "superseded");
  const supersededVariants = allVariants.filter((v) => v.render_status === "superseded");
  const previousFactVariants = previousFact
    ? (
        await db.query<Record<string, unknown>>(
          `SELECT DISTINCT ON (locale, artifact_kind) *
           FROM report_language_variants
           WHERE fact_version_id = $1
           ORDER BY locale, artifact_kind, generation_revision DESC`,
          [previousFact.id],
        )
      ).rows
    : [];

  const artifacts = liveVariants.length
    ? (
        await db.query<Record<string, unknown>>(
          `SELECT DISTINCT ON (a.variant_id) a.*, EXISTS (
             SELECT 1 FROM report_review_artifact_reads seen
              WHERE seen.render_artifact_id = a.id AND seen.output_sha256 = a.output_sha256
                AND seen.reviewer_id = $2
           ) AS opened_by_me
           FROM report_render_artifacts a
           WHERE a.variant_id = ANY($1::uuid[])
           ORDER BY a.variant_id, a.created_at DESC`,
          [liveVariants.map((v) => v.id), actor.id],
        )
      ).rows
    : [];
  const artifactByVariant = new Map(artifacts.map((a) => [String(a.variant_id), a]));

  const qaReviews = currentFact
    ? (
        await db.query<Record<string, unknown>>(
          `SELECT * FROM report_qa_reviews
           WHERE fact_version_id = $1
           ORDER BY created_at DESC`,
          [currentFact.id],
        )
      ).rows
    : [];

  const returnItems = (
    await db.query<Record<string, unknown>>(
      `SELECT ri.*, ${pendingQaReturnSql("$2")} AS pending_for_current
       FROM report_qa_return_items ri
       WHERE ri.business_report_id = $1
       ORDER BY ri.created_at DESC`,
      [businessReportId,currentFact?.id??null],
    )
  ).rows;

  const releases = (
    await db.query<Record<string, unknown>>(
      `SELECT * FROM report_publish_releases
       WHERE business_report_id = $1
       ORDER BY published_at DESC`,
      [businessReportId],
    )
  ).rows;

  const attempts = (
    await db.query<Record<string, unknown>>(
      `SELECT * FROM report_publish_attempts
       WHERE business_report_id = $1
       ORDER BY created_at DESC
       LIMIT 20`,
      [businessReportId],
    )
  ).rows;

  const enrichedVariants: Array<Record<string, unknown>> = [];
  for (const v of liveVariants) {
    const art = artifactByVariant.get(String(v.id)) ?? null;
    const activeApproval = qaReviews.find(
      (r) => String(r.variant_id) === String(v.id) && r.decision === "approve" && !r.invalidated_at,
    ) ?? null;
    let driftDetected = false;
    let expectedDocHash: string | null = null;
    if (art && currentFact) {
      try {
        const expected = await computeExpectedSourceDocumentHashForVariant(
          db,
          String(v.id),
          typeof art.template_version_id === "string" ? art.template_version_id : null,
        );
        expectedDocHash = expected.source_document_hash;
        driftDetected =
          expected.source_document_hash !== art.source_document_hash ||
          art.output_sha256 !== v.candidate_sha256 ||
          (activeApproval !== null &&
            (activeApproval.candidate_sha256 !== v.candidate_sha256 ||
              activeApproval.fact_hash !== currentFact.fact_hash ||
              activeApproval.translation_snapshot_hash !== v.translation_snapshot_hash));
      } catch {
        driftDetected = true;
      }
    }
    enrichedVariants.push({
      ...v,
      latest_artifact: art,
      active_approval: activeApproval,
      drift_detected: driftDetected,
      expected_source_document_hash: expectedDocHash,
    });
  }

  const localeReadiness: Record<string, { ready_for_publish: boolean; blockers: string[] }> = {};
  if (currentFact) {
    for (const locale of new Set([...currentFact.report_locale_set, ...liveVariants.map(v=>String(v.locale))])) {
      const locVariants = enrichedVariants.filter((v) => v.locale === locale);
      const locBlockers: string[] = [];
      if (!locVariants.some((v) => v.artifact_kind === "pdf")) {
        locBlockers.push("MISSING_PDF_VARIANT");
      }
      for (const lv of locVariants) {
        if (lv.render_status !== "rendered" || !lv.candidate_sha256) {
          locBlockers.push(`VARIANT_NOT_RENDERED:${lv.artifact_kind}`);
        }
        if (lv.qa_status !== "qa_approved" || !lv.active_approval) {
          locBlockers.push(`QA_APPROVAL_MISSING:${lv.artifact_kind}`);
        }
        if (!lv.latest_artifact) {
          locBlockers.push(`CANDIDATE_ARTIFACT_MISSING:${lv.artifact_kind}`);
        }
        if (lv.drift_detected) {
          locBlockers.push(`DRIFT_DETECTED:${lv.artifact_kind}`);
        }
      }
      if (locVariants.length > 1) {
        const transHashes = new Set(locVariants.map((lv) => String(lv.translation_snapshot_hash ?? "")));
        if (transHashes.size > 1) {
          locBlockers.push("TRANSLATION_HASH_DIVERGENCE");
        }
      }
      const openLocReturns = returnItems.filter(
        (ri) =>
          ri.pending_for_current &&
          (!ri.locale || ri.locale === locale),
      );
      if (openLocReturns.length > 0) {
        locBlockers.push(`OPEN_RETURN_ITEMS:${openLocReturns.length}`);
      }
      localeReadiness[locale] = {
        ready_for_publish: locBlockers.length === 0,
        blockers: locBlockers,
      };
    }
  }

  const issueBuckets = currentFact
    ? extractIssueBucketsFromFacts(currentFact.facts, liveVariants, returnItems)
    : extractIssueBucketsFromFacts({}, [], returnItems);

  const selectedFilter =
    filters?.issue_category && filters.issue_category in issueBuckets
      ? (filters.issue_category as QaIssueCategory)
      : null;

  const trace=currentFact?.facts.reinspection as {source_release_id?:string;source_fact_id?:string}|undefined;
  const sourceRelease=trace && releases.find(r=>r.id===trace.source_release_id && r.fact_version_id===trace.source_fact_id);
  const publishedFact=sourceRelease && factVersions.find(f=>f.id===sourceRelease.fact_version_id &&
    f.fact_hash===sourceRelease.fact_hash && currentFact && f.fact_version<currentFact.fact_version);
  // The previous draft is useful in QA, but only the exact issued variants
  // (not a discarded candidate or later translation) are a delivery baseline.
  const publishedVariants=publishedFact && sourceRelease ? (await db.query<Record<string,unknown>>(
    `select v.* from report_language_variants v join report_publish_releases r on r.id=$1
      join lateral jsonb_array_elements(r.published_variants_manifest) m on m->>'variant_id'=v.id::text
      where v.fact_version_id=$2 and v.business_report_id=r.business_report_id and m->>'sha256'=v.published_sha256`,
      [sourceRelease.id,publishedFact.id])).rows:[];
  const groupPoints=currentFact ? await groupPointIdentities(db,currentFact) : new Map<string,PointIdentity>();
  const carriedVerifiedKeys = Array.from(
    new Set(qaReviews.flatMap((r) => (Array.isArray(r.verified_item_keys) ? (r.verified_item_keys as string[]) : []))),
  );

  return {
    business_report: businessReport,
    warehouse_id: warehouseId,
    stage: computeLifecycleStage(liveVariants, releases, attempts),
    current_fact: currentFact,
    group_point_members:[...groupPoints.values()].map(({result_id,item_code})=>({result_id,item_code})),
    translation_sources: currentFact ? extractTranslatableItemsFromFacts(currentFact.facts) : [],
    previous_fact_version: previousFact?.fact_version ?? null,
    variants: enrichedVariants,
    locale_readiness: localeReadiness,
    issue_buckets: issueBuckets,
    filtered_issues: selectedFilter ? issueBuckets[selectedFilter] : null,
    return_items: returnItems,
    qa_reviews: qaReviews,
    carried_verified_item_keys: carriedVerifiedKeys,
    published_baseline_diff: publishedFact
      ? buildRevisionDiffSummary(currentFact,publishedFact,liveVariants,[],publishedVariants) : null,
    revision_diff: buildRevisionDiffSummary(currentFact, previousFact, liveVariants, supersededVariants, previousFactVariants),
    releases,
    publish_attempts: attempts,
  };
}

export async function createReportQaTargetedReturn(
  db: DB,
  actor: Actor,
  variantId: string,
  rawInput: unknown,
) {
  await requireStaffPermission(db, actor, "qc.qa_reject");
  const input = targetedReturnSchema.parse(rawInput);

  const { variant, businessReport, factVersion, warehouseId } = await resolveVariantWithScope(db, variantId);
  await assertWarehouseAccess(db, actor, warehouseId);

  guard(
    !variant.published_at && variant.render_status !== "superseded",
    "REPORT_VARIANT_IMMUTABLE",
    "Published or superseded variants cannot accept QA return items.",
    409,
  );
  guard(
    factVersion.status === "frozen",
    "REPORT_FACT_VERSION_STALE",
    "Targeted QA returns can only be opened against the current frozen fact version.",
    409,
  );
  await assertReportQaSod(db, actor, variant, factVersion, businessReport);

  const allTranslationOnly = input.items.every((it) => it.target_type === "translation_item");
  guard(
    (variant.render_status === "rendered" && Boolean(variant.candidate_sha256)) || allTranslationOnly,
    "REPORT_FACTS_INCOMPLETE",
    "Non-translation QA returns require a rendered candidate artifact.",
    409,
  );

  const latestArtifact = (
    await db.query<{ id: string; source_document_hash: string; template_version_id: string }>(
      `SELECT id, source_document_hash, template_version_id
       FROM report_render_artifacts
       WHERE variant_id = $1
       ORDER BY created_at DESC LIMIT 1`,
      [variant.id],
    )
  ).rows[0] ?? null;

  // Invalidate prior active approval on THIS variant (other locales stay untouched for translation-only returns).
  await db.query(
    `UPDATE report_qa_reviews
     SET invalidated_at = now(),
         invalidation_reason = 'returned_for_targeted_fix',
         invalidated_by_variant_id = $2
     WHERE variant_id = $1 AND invalidated_at IS NULL`,
    [variant.id, variant.id],
  );

  // For translation-only returns, invalidate sibling artifact_kind approvals of the SAME locale so PDF & HTML stay aligned.
  // For fact-level returns, invalidate sibling approvals across ALL locales on the same fact_version_id.
  if (allTranslationOnly) {
    await db.query(
      `UPDATE report_qa_reviews r
       SET invalidated_at = now(),
           invalidation_reason = 'invalidated_by_locale_translation_return',
           invalidated_by_variant_id = $3
       FROM report_language_variants sib
       WHERE sib.id = r.variant_id
         AND sib.fact_version_id = $1
         AND sib.locale = $2
         AND sib.id <> $3
         AND r.invalidated_at IS NULL`,
      [factVersion.id, variant.locale, variant.id],
    );
    await db.query(
      `UPDATE report_language_variants
       SET qa_status = 'pending_qa', updated_at = now()
       WHERE fact_version_id = $1 AND locale = $2 AND id <> $3 AND published_at IS NULL AND render_status <> 'superseded' AND qa_status = 'qa_approved'`,
      [factVersion.id, variant.locale, variant.id],
    );
  } else {
    await db.query(
      `UPDATE report_qa_reviews
       SET invalidated_at = now(),
           invalidation_reason = 'invalidated_by_fact_level_return',
           invalidated_by_variant_id = $2
       WHERE fact_version_id = $1 AND variant_id <> $2 AND invalidated_at IS NULL`,
      [factVersion.id, variant.id],
    );
    await db.query(
      `UPDATE report_language_variants
       SET qa_status = 'pending_qa', updated_at = now()
       WHERE fact_version_id = $1 AND id <> $2 AND published_at IS NULL AND render_status <> 'superseded' AND qa_status = 'qa_approved'`,
      [factVersion.id, variant.id],
    );
  }

  const qaReview = await one<{ id: string }>(
    db,
    `INSERT INTO report_qa_reviews (
       id, org_id, business_report_id, fact_version_id, variant_id,
       render_artifact_id, locale, artifact_kind, fact_hash, candidate_sha256,
       source_document_hash, translation_snapshot_hash, template_version_id,
       decision, checklist, verified_item_keys, notes, reviewer_id, requested_by_snapshot
     ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,'return','{}'::jsonb,$14::text[],$15,$16,$17)
     RETURNING *`,
    [
      uuid(),
      variant.org_id,
      variant.business_report_id,
      variant.fact_version_id,
      variant.id,
      latestArtifact?.id ?? null,
      variant.locale,
      variant.artifact_kind,
      factVersion.fact_hash,
      variant.candidate_sha256 ?? sha256Canonical({ pending: variant.id }),
      latestArtifact?.source_document_hash ?? null,
      variant.translation_snapshot_hash,
      latestArtifact?.template_version_id ?? null,
      input.verified_item_keys ?? [],
      input.reason,
      actor.id,
      variant.requested_by,
    ],
  );

  await db.query(
    `UPDATE report_language_variants
     SET qa_status = 'qa_returned', qa_reviewed_by = $2, qa_reviewed_at = now(), updated_at = now()
     WHERE id = $1`,
    [variant.id, actor.id],
  );

  const createdItems: Array<Record<string, unknown>> = [];
  const tasksToReopen = new Set<string>();
  const trace=factVersion.facts.reinspection as {case_id:string;tasks:{id:string}[]}|undefined;
  const members=await groupPointIdentities(db,factVersion);

  for (const item of input.items) {
    const scopeVariantId = item.target_type === "translation_item" ? variant.id : null;
    const scopeLocale = item.target_type === "translation_item" ? variant.locale : null;
    const beforeSnap = buildBeforeSnapshotForReturnItem(item, factVersion.facts, {
      id: variant.id,
      locale: variant.locale,
      translation_snapshot: variant.translation_snapshot,
    });

    const point=item.target_type==="measurement_point" || item.target_type==="checkpoint_result";
    guard(point || !item.result_id,"REPORT_QA_TARGET_MISMATCH","A reading belongs to a checkpoint.",422);
    const selected=point ? beforeSnap.result as Record<string,unknown>|null : null;
    const member=selected ? members.get(String(selected.id)) : undefined;
    const selectedTask=selected && (factVersion.facts.tasks as Array<{id:string;item_code:string|null;warehouse_item_id:string|null}>)
      .find(t=>t.id===selected.task_id);
    const pointCode=member?.item_code??selectedTask?.item_code??null;
    if (selected) {
      const group=["sample_comparison","golden_sample_matching"].includes(String(factVersion.facts.report_kind));
      guard(selectedTask && (!group || member?.task_id===selected.task_id) &&
        (!item.item_code || item.item_code===pointCode),
        "REPORT_QA_TARGET_MISMATCH","Choose the matching sample and reading from the current version.",422);
      Object.assign(beforeSnap,{
        result_id:selected.id, fact_version_id:factVersion.id,
        item_code:pointCode,warehouse_item_id:member?.warehouse_item_id??selectedTask.warehouse_item_id,
        root_task_id:member?.root_task_id??selected.source_task_id??selected.task_id,
        review_case_id:trace?.case_id??null,source_case_id:member?.source_case_id??null,
        history_only:Boolean(trace && !trace.tasks.some(t=>t.id===selected.task_id)),
      });
    }
    const linked = (beforeSnap.evidence ?? beforeSnap.defect ?? beforeSnap.result) as Record<string,unknown>|null;
    const linkedTask = linked?.task_id ?? linked?.inspection_task_id;
    const frozenTasks = Array.isArray(factVersion.facts.tasks)
      ? factVersion.facts.tasks as Array<{id:string}> : [];
    const translation = item.target_type==="translation_item";
    const validTarget = translation
      ? Boolean(beforeSnap.translation_entry || variant.blockers.some(b=>b.source_key===item.target_ref))
      : item.target_type==="customer_requirement" ? Boolean(item.task_id) : Boolean(linked);
    guard(validTarget && (!item.task_id || (frozenTasks.some(t=>t.id===item.task_id) &&
      (!linkedTask || linkedTask===item.task_id))) &&
      (item.target_type!=="photo_edit_version" || Boolean(item.photo_edit_version_id &&
        linked?.latest_edit_version_id===item.photo_edit_version_id)),
      "REPORT_QA_TARGET_MISMATCH","Choose an item and task from this frozen report.",422);
    if (item.target_type === "photo_edit_version" && item.photo_edit_version_id) {
      await qaReturnPhotoEditVersion(db, actor, item.photo_edit_version_id, {
        reason: item.reason,
      });
    }

    const row = await one<Record<string, unknown>>(
      db,
      `INSERT INTO report_qa_return_items (
         id, org_id, business_report_id, fact_version_id, variant_id, qa_review_id, locale,
         target_type, target_ref, task_id, item_code, issue_category, owner_role,
         assigned_to, reason, required_action, before_snapshot, status, created_by
       ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17::jsonb,'open',$18)
       RETURNING *`,
      [
        uuid(),
        variant.org_id,
        variant.business_report_id,
        variant.fact_version_id,
        scopeVariantId,
        qaReview.id,
        scopeLocale,
        item.target_type,
        item.target_ref,
        selected?.task_id ?? item.task_id ?? null,
        point ? pointCode : item.item_code ?? null,
        item.issue_category,
        item.owner_role,
        item.assigned_to ?? null,
        item.reason,
        item.required_action ?? null,
        canonicalJson(beforeSnap),
        actor.id,
      ],
    );
    createdItems.push(row);

    const taskIdToReopen =
      item.task_id ?? (typeof beforeSnap.task_id === "string" ? beforeSnap.task_id : null);
    // A return on a historical sibling is an exact QA flag, not authority
    // to send that sample (or the active visit on a different member) back.
    if (!allTranslationOnly && item.target_type !== "translation_item" && taskIdToReopen &&
        (!trace || trace.tasks.some(t=>t.id===taskIdToReopen))) {
      tasksToReopen.add(taskIdToReopen);
    }
  }

  // Only reopen the exact targeted SUBMITTED tasks (never reset untouched verified tasks or other locales!)
  const reopenedTaskIds: string[] = [];
  if (tasksToReopen.size > 0) {
    const reopened = (
      await db.query<{ id: string }>(
        `UPDATE inspection_tasks
         SET state = 'IN_PROGRESS', revision = revision + 1
         WHERE id = ANY($1::uuid[])
           AND order_line_id = $2
           AND ($3::uuid IS NULL OR compiled_batch_id = $3)
           AND state = 'SUBMITTED'
         RETURNING id`,
        [[...tasksToReopen], businessReport.order_line_id, businessReport.compiled_batch_id ?? null],
      )
    ).rows;
    reopenedTaskIds.push(...reopened.map((r) => r.id));
  }

  await audit(db, actor, "report_qa_targeted_return_created", "report_qa_reviews", qaReview.id, {
    variant_id: variant.id,
    locale: variant.locale,
    translation_only: allTranslationOnly,
    item_count: createdItems.length,
    reopened_task_ids: reopenedTaskIds,
  });

  return {
    qa_review: qaReview,
    translation_only: allTranslationOnly,
    return_items: createdItems,
    reopened_task_ids: reopenedTaskIds,
  };
}

export async function resolveReportQaReturnItem(
  db: DB,
  actor: Actor,
  returnItemId: string,
  rawInput: unknown,
) {
  const effectivePerms = await computeEffectiveStaffPermissions(db, actor);
  const canExecute = effectivePerms.permissions.includes("qc.execute");
  const canFreeze = effectivePerms.permissions.includes("report.facts_freeze");
  guard(
    canExecute || canFreeze,
    "FORBIDDEN",
    "Permission qc.execute or report.facts_freeze required to resolve QA return items.",
    403,
  );
  const input = resolveQaReturnItemSchema.parse(rawInput);

  const item = (
    await db.query<{
      id: string;
      business_report_id: string;
      fact_version_id: string;
      status: string;
      target_type: string;
      target_ref: string;
    }>(`SELECT * FROM report_qa_return_items WHERE id = $1 FOR UPDATE`, [returnItemId])
  ).rows[0];
  guard(item, "NOT_FOUND", `QA return item '${returnItemId}' not found.`, 404);

  const { warehouseId } = await resolveBusinessReportScope(db, item.business_report_id);
  await assertWarehouseAccess(db, actor, warehouseId);

  guard(
    item.status === "open",
    "REPORT_QA_RETURN_NOT_OPEN",
    `QA return item is '${item.status}' and cannot be resolved again.`,
    409,
  );

  const updated = await one<Record<string, unknown>>(
    db,
    `UPDATE report_qa_return_items
     SET status = 'resolved',
         resolved_by = $2,
         resolved_at = now(),
         resolution_note = $3,
         after_snapshot = $4::jsonb,
         updated_at = now()
     WHERE id = $1
     RETURNING *`,
    [
      item.id,
      actor.id,
      input.resolution_note,
      canonicalJson(input.after_snapshot ?? { resolved: true }),
    ],
  );

  await audit(db, actor, "report_qa_return_resolved", "report_qa_return_items", item.id, {
    target_type: item.target_type,
    target_ref: item.target_ref,
  });

  return updated;
}

export async function verifyReportQaReturnItem(
  db: DB,
  actor: Actor,
  returnItemId: string,
  rawInput: unknown = {},
) {
  await requireStaffPermission(db, actor, "qc.qa_approve");
  verifyQaReturnItemSchema.parse(rawInput ?? {});

  const item = (
    await db.query<{
      id: string;
      business_report_id: string;
      fact_version_id: string;
      variant_id: string | null;
      status: string;
      resolved_by: string | null;
    }>(`SELECT * FROM report_qa_return_items WHERE id = $1 FOR UPDATE`, [returnItemId])
  ).rows[0];
  guard(item, "NOT_FOUND", `QA return item '${returnItemId}' not found.`, 404);

  const { businessReport, warehouseId } = await resolveBusinessReportScope(db, item.business_report_id);
  await assertWarehouseAccess(db, actor, warehouseId);

  guard(
    item.status === "resolved",
    "REPORT_QA_RETURN_NOT_OPEN",
    `QA return item must be 'resolved' before QA verification (current='${item.status}').`,
    409,
  );
  guard(
    Boolean(item.resolved_by) && item.resolved_by !== actor.id,
    "REPORT_VARIANT_QA_SOD_VIOLATION",
    "QA cannot verify their own return resolution (SoD violation).",
    403,
  );

  const factVersion = await one<{
    id: string;
    created_by: string;
    facts: Record<string, unknown>;
  }>(
    db,
    `SELECT id, created_by, facts FROM report_fact_versions WHERE id = $1`,
    [item.fact_version_id],
  );
  let variantRequestedBy = factVersion.created_by;
  if (item.variant_id) {
    const varRow = (
      await db.query<{ requested_by: string }>(
        `SELECT requested_by FROM report_language_variants WHERE id = $1`,
        [item.variant_id],
      )
    ).rows[0];
    if (varRow) variantRequestedBy = varRow.requested_by;
  }
  await assertReportQaSod(
    db,
    actor,
    { requested_by: variantRequestedBy, business_report_id: item.business_report_id },
    factVersion,
    businessReport,
  );

  const updated = await one<Record<string, unknown>>(
    db,
    `UPDATE report_qa_return_items
     SET status = 'verified_by_qa',
         verified_by = $2,
         verified_at = now(),
         updated_at = now()
     WHERE id = $1
     RETURNING *`,
    [item.id, actor.id],
  );

  await audit(db, actor, "report_qa_return_verified", "report_qa_return_items", item.id, {});
  return updated;
}

async function recordPublishAttemptSafe(args: {
  org_id: string;
  business_report_id: string;
  fact_version_id: string;
  release_kind: "initial_delivery" | "supplemental_locale" | "amendment";
  target_locales: ReportLocale[];
  status: "succeeded" | "failed";
  failure_stage?: "precheck" | "storage_verify" | "db_commit" | null;
  error_code?: string | null;
  error_message?: string | null;
  release_id?: string | null;
  attempted_by: string;
}) {
  try {
    await transaction(async (db) => {
      await db.query(
        `INSERT INTO report_publish_attempts (
           id, org_id, business_report_id, fact_version_id, release_kind, target_locales,
           status, failure_stage, error_code, error_message, release_id, attempted_by
         ) VALUES ($1,$2,$3,$4,$5,$6::text[],$7,$8,$9,$10,$11,$12)`,
        [
          uuid(),
          args.org_id,
          args.business_report_id,
          args.fact_version_id,
          args.release_kind,
          args.target_locales,
          args.status,
          args.failure_stage ?? null,
          args.error_code ?? null,
          args.error_message ? args.error_message.slice(0, 990) : null,
          args.release_id ?? null,
          args.attempted_by,
        ],
      );
    });
  } catch {
    // Non-fatal telemetry fallback
  }
}

export async function publishBusinessReportReleaseIsolated(
  actor: Actor,
  businessReportId: string,
  rawInput: unknown = {},
  opts?: { simulateFailureStage?: "storage_verify" | "db_commit" },
) {
  const input = publishBusinessReleaseSchema.parse(rawInput ?? {});

  // Phase 1 (read-only TX): verify RBAC, SoD, completeness, per-locale QA approvals, zero drift, prepare storage plans.
  const prep = await transaction(async (db) => {
    await requireStaffPermission(db, actor, "qc.report_publish");
    const { businessReport, warehouseId } = await resolveBusinessReportScope(db, businessReportId);
    await assertWarehouseAccess(db, actor, warehouseId);

    const order = await one<{
      id: string;
      org_id: string;
      public_no: string;
      state: string;
      report_published_at: string | null;
      commercial_snapshot: Record<string, unknown> | null;
    }>(
      db,
      `SELECT id, org_id, public_no, state, report_published_at, commercial_snapshot
       FROM orders WHERE id = $1`,
      [businessReport.order_id],
    );

    const currentFact = (
      await db.query<{
        id: string;
        fact_version: number;
        fact_hash: string;
        facts: Record<string, unknown>;
        report_locale_set: ReportLocale[];
        primary_report_locale: ReportLocale;
        created_by: string;
      }>(
        `SELECT id, fact_version, fact_hash, facts, report_locale_set, primary_report_locale, created_by
         FROM report_fact_versions
         WHERE business_report_id = $1 AND status = 'frozen'
         LIMIT 1`,
        [businessReportId],
      )
    ).rows[0];
    guard(
      currentFact,
      "REPORT_FACTS_INCOMPLETE",
      "No active frozen fact version exists for this business report.",
      409,
    );

    const priorReleases = (
      await db.query<Record<string, unknown>>(
        `SELECT * FROM report_publish_releases WHERE business_report_id = $1 ORDER BY published_at ASC`,
        [businessReportId],
      )
    ).rows;
    const priorInitial = priorReleases.find((r) => r.release_kind === "initial_delivery") ?? null;

    const liveVariants = (
      await db.query<{
        id: string;
        business_report_id: string;
        fact_version_id: string;
        org_id: string;
        locale: ReportLocale;
        artifact_kind: ReportArtifactKind;
        generation_revision: number;
        origin: string;
        render_template_version: string;
        translation_snapshot_hash: string;
        blockers: Array<Record<string, unknown>>;
        render_status: string;
        candidate_storage_object_id: string | null;
        candidate_sha256: string | null;
        page_count: number | null;
        qa_status: string;
        qa_reviewed_by: string | null;
        published_at: string | null;
        requested_by: string;
      }>(
        `SELECT * FROM report_language_variants
         WHERE fact_version_id = $1 AND render_status <> 'superseded'
         ORDER BY locale, artifact_kind`,
        [currentFact.id],
      )
    ).rows;

    const unpublishedLocales = Array.from(
      new Set(liveVariants.filter((v) => !v.published_at).map((v) => v.locale)),
    ).sort() as ReportLocale[];

    let releaseKind: "initial_delivery" | "supplemental_locale" | "amendment";
    if (input.release_kind) {
      releaseKind = input.release_kind;
    } else if (!priorInitial) {
      releaseKind = "initial_delivery";
    } else if (String(priorInitial.fact_version_id) !== currentFact.id) {
      releaseKind = "amendment";
    } else if (unpublishedLocales.length > 0) {
      releaseKind = "supplemental_locale";
    } else {
      releaseKind = "initial_delivery";
    }

    let targetLocales: ReportLocale[];
    if (releaseKind === "initial_delivery") {
      targetLocales = [...currentFact.report_locale_set].sort() as ReportLocale[];
    } else if (releaseKind === "amendment") {
      targetLocales = Array.from(
        new Set([...currentFact.report_locale_set, ...liveVariants.map((v) => v.locale)]),
      ).sort() as ReportLocale[];
    } else if (input.target_locales && input.target_locales.length > 0) {
      targetLocales = Array.from(new Set(input.target_locales)).sort() as ReportLocale[];
    } else {
      targetLocales = unpublishedLocales.length > 0 ? unpublishedLocales : ([...currentFact.report_locale_set].sort() as ReportLocale[]);
    }
    const deliveredLocaleKey = targetLocales.join(",");
    if(input.expected_fact_version_id)guard(input.expected_fact_version_id===currentFact.id,
      "REPORT_FACT_VERSION_STALE","The selected inspection version changed. Reopen the queue.",409);
    if(input.expected_candidates) {
      const expected=new Map(input.expected_candidates.map(c=>[c.variant_id,c.sha256]));
      const selected=liveVariants.filter(v=>targetLocales.includes(v.locale));
      guard(selected.length===expected.size && selected.length===input.expected_candidates.length &&
        selected.every(v=>expected.get(v.id)===v.candidate_sha256),"REPORT_QA_DRIFT_DETECTED",
        "The selected report candidates changed. Review their exact versions again.",409);
    }

    // Exact idempotency check BEFORE state-machine transition guards
    const existingRelease = priorReleases.find(
      (r) =>
        String(r.fact_version_id) === currentFact.id &&
        String(r.release_kind) === releaseKind &&
        String(r.delivered_locale_key) === deliveredLocaleKey,
    );
    if (existingRelease) {
      return {
        already_published: true as const,
        release: existingRelease,
        variants: liveVariants.filter((v) => targetLocales.includes(v.locale)),
      };
    }

    // Explicit release_kind state-machine guards (prevent bypassing multi-locale initial_delivery gate!)
    if (releaseKind === "initial_delivery" && priorInitial) {
      return {
        already_published: false as const,
        precheck_error: {
          code: "REPORT_FACT_VERSION_STALE",
          status: 409,
          message: "Initial delivery has already been published for an earlier fact version; publish an amendment instead.",
          details: { initial_release_id: priorInitial.id },
        },
        businessReport,
        currentFact,
        releaseKind,
        targetLocales,
      };
    }
    if (releaseKind === "supplemental_locale") {
      const hasCurrentFactPrimaryRelease = priorReleases.some(
        (r) =>
          String(r.fact_version_id) === currentFact.id &&
          (r.release_kind === "initial_delivery" || r.release_kind === "amendment"),
      );
      if (!priorInitial || !hasCurrentFactPrimaryRelease) {
        return {
          already_published: false as const,
          precheck_error: {
            code: "REPORT_LOCALE_QA_INCOMPLETE",
            status: 409,
            message: "Supplemental locale release requires an existing initial_delivery or amendment release on the current frozen fact version.",
            details: { has_initial_delivery: Boolean(priorInitial), has_current_base_release: hasCurrentFactPrimaryRelease },
          },
          businessReport,
          currentFact,
          releaseKind,
          targetLocales,
        };
      }
      const alreadyDeliveredLocales = new Set<string>(
        priorReleases
          .filter((r) => String(r.fact_version_id) === currentFact.id)
          .flatMap((r) => (Array.isArray(r.delivered_locales) ? (r.delivered_locales as string[]) : [])),
      );
      const duplicateLocales = targetLocales.filter((loc) => alreadyDeliveredLocales.has(loc));
      if (duplicateLocales.length > 0) {
        return {
          already_published: false as const,
          precheck_error: {
            code: "REPORT_LOCALE_ALREADY_EXISTS",
            status: 409,
            message: `Requested supplemental locale(s) already delivered on this fact version: ${duplicateLocales.join(", ")}.`,
            details: { duplicate_locales: duplicateLocales },
          },
          businessReport,
          currentFact,
          releaseKind,
          targetLocales,
        };
      }
    }
    if (releaseKind === "amendment" && (!priorInitial || String(priorInitial.fact_version_id) === currentFact.id)) {
      return {
        already_published: false as const,
        precheck_error: {
          code: "REPORT_FACT_VERSION_STALE",
          status: 409,
          message: "Amendment release requires a newer frozen fact version after initial_delivery.",
          details: {},
        },
        businessReport,
        currentFact,
        releaseKind,
        targetLocales,
      };
    }

    // Order block check (allow amendment releases to supersede a post-publish report_correction_freeze)
    const activeBlocks = (
      await db.query<{ id: string; reason: string }>(
        `SELECT id, reason
         FROM order_blocks ob
         WHERE order_id = $1
           AND resolved_at IS NULL
           AND ${activePublishBlockSql()}`,
        [order.id, releaseKind,businessReport.id],
      )
    ).rows;
    if (activeBlocks.length > 0) {
      return {
        already_published: false as const,
        precheck_error: {
          code: "REPORT_BLOCKED",
          status: 409,
          message: "Cannot publish report release while order has unresolved blocking flags.",
          details: { blockers: activeBlocks },
        },
        businessReport,
        currentFact,
        releaseKind,
        targetLocales,
      };
    }

    // Collect open QA return items
    const openReturns = (
      await db.query<{ id: string; locale: string | null; target_type: string; target_ref: string }>(
        `SELECT id, locale, target_type, target_ref
         FROM report_qa_return_items ri
         WHERE ${pendingQaReturnSql("$1")}
           AND (ri.locale IS NULL OR ri.locale = ANY($2::text[]))`,
        [currentFact.id, targetLocales],
      )
    ).rows;
    if (openReturns.length > 0) {
      return {
        already_published: false as const,
        precheck_error: {
          code: "REPORT_QA_RETURNS_OPEN",
          status: 409,
          message: "Resolve all open targeted QA return items before publishing release.",
          details: { open_returns: openReturns },
        },
        businessReport,
        currentFact,
        releaseKind,
        targetLocales,
      };
    }

    if (businessReport.report_kind === "sample_comparison" || businessReport.report_kind === "golden_sample_matching") {
      try {
        if (businessReport.report_kind === "sample_comparison") {
          assertSampleComparisonPublishable(currentFact.facts);
        } else {
          assertGoldenMatchingPublishable(currentFact.facts);
        }
      } catch (err) {
        if (err instanceof Problem) {
          return {
            already_published: false as const,
            precheck_error: {
              code: err.code,
              status: err.status,
              message: err.message,
              details: {},
            },
            businessReport,
            currentFact,
            releaseKind,
            targetLocales,
          };
        }
        throw err;
      }
    }

    const bundleVariants = liveVariants.filter((v) => targetLocales.includes(v.locale));
    const perLocaleBlockers: Record<string, string[]> = {};
    let hasDriftError: string | null = null;
    const readPlans: Array<{
      variant: (typeof bundleVariants)[number];
      artifact: {
        id: string;
        template_version_id: string;
        source_document_hash: string;
        output_sha256: string;
        page_count: number;
      };
      qaReviewId: string;
      storagePlan: Awaited<ReturnType<typeof prepareStorageObjectReadPlan>>;
    }> = [];

    for (const locale of targetLocales) {
      const locVariants = bundleVariants.filter((v) => v.locale === locale);
      const reasons: string[] = [];
      if (!locVariants.some((v) => v.artifact_kind === "pdf")) {
        reasons.push("MISSING_PDF_VARIANT");
      }
      if (locVariants.length > 1) {
        const transHashes = new Set(locVariants.map((lv) => String(lv.translation_snapshot_hash ?? "")));
        if (transHashes.size > 1) {
          hasDriftError = `Same-locale translation_snapshot_hash divergence detected on ${locale} (pdf vs online_document must match).`;
          continue;
        }
      }
      for (const v of locVariants) {
        if (Array.isArray(v.blockers) && v.blockers.length > 0) {
          reasons.push(`TRANSLATION_BLOCKED:${v.artifact_kind}`);
        }
        if (v.render_status !== "rendered" || !v.candidate_sha256 || !v.candidate_storage_object_id) {
          reasons.push(`CANDIDATE_NOT_RENDERED:${v.artifact_kind}`);
          continue;
        }
        const art = (
          await db.query<{
            id: string;
            template_version_id: string;
            source_document_hash: string;
            output_sha256: string;
            storage_object_id: string;
            page_count: number;
          }>(
            `SELECT id, template_version_id, source_document_hash, output_sha256, storage_object_id, page_count
             FROM report_render_artifacts
             WHERE variant_id = $1
             ORDER BY created_at DESC LIMIT 1`,
            [v.id],
          )
        ).rows[0];
        if (!art) {
          reasons.push(`REAL_CANDIDATE_ARTIFACT_REQUIRED:${v.artifact_kind}`);
          continue;
        }
        if (art.output_sha256 !== v.candidate_sha256 || art.storage_object_id !== v.candidate_storage_object_id) {
          hasDriftError = `Candidate artifact hash/object mismatch on ${locale}/${v.artifact_kind}.`;
          continue;
        }

        const qaRow = (
          await db.query<{
            id: string;
            fact_hash: string;
            candidate_sha256: string;
            source_document_hash: string | null;
            translation_snapshot_hash: string;
            render_artifact_id: string | null;
          }>(
            `SELECT id, fact_hash, candidate_sha256, source_document_hash, translation_snapshot_hash, render_artifact_id
             FROM report_qa_reviews
             WHERE variant_id = $1 AND decision = 'approve' AND invalidated_at IS NULL
             ORDER BY created_at DESC LIMIT 1`,
            [v.id],
          )
        ).rows[0];

        if (v.qa_status !== "qa_approved" || !qaRow) {
          reasons.push(`QA_APPROVAL_REQUIRED:${v.artifact_kind}`);
          continue;
        }
        if (
          qaRow.candidate_sha256 !== v.candidate_sha256 ||
          qaRow.fact_hash !== currentFact.fact_hash ||
          qaRow.translation_snapshot_hash !== v.translation_snapshot_hash ||
          qaRow.render_artifact_id !== art.id ||
          qaRow.source_document_hash !== art.source_document_hash
        ) {
          hasDriftError = `QA approval snapshot drifted from candidate artifact on ${locale}/${v.artifact_kind}.`;
          continue;
        }

        const expected = await computeExpectedSourceDocumentHashForVariant(db, v.id, art.template_version_id);
        if (
          expected.source_document_hash !== art.source_document_hash ||
          expected.fact_hash !== currentFact.fact_hash ||
          expected.translation_snapshot_hash !== v.translation_snapshot_hash
        ) {
          hasDriftError = `Canonical report document drifted after rendering on ${locale}/${v.artifact_kind}.`;
          continue;
        }

        await assertReportQaSod(db, actor, v, currentFact, businessReport);
        const storagePlan = await prepareStorageObjectReadPlan(db, v.candidate_storage_object_id);
        readPlans.push({
          variant: v,
          artifact: art,
          qaReviewId: qaRow.id,
          storagePlan,
        });
      }
      if (reasons.length > 0) {
        perLocaleBlockers[locale] = reasons;
      }
    }

    if (hasDriftError) {
      return {
        already_published: false as const,
        precheck_error: {
          code: "REPORT_QA_DRIFT_DETECTED",
          status: 409,
          message: hasDriftError,
          details: {},
        },
        businessReport,
        currentFact,
        releaseKind,
        targetLocales,
      };
    }

    if (Object.keys(perLocaleBlockers).length > 0) {
      return {
        already_published: false as const,
        precheck_error: {
          code: "REPORT_LOCALE_QA_INCOMPLETE",
          status: 409,
          message: "All required delivery locales and rendered artifacts must complete independent QA before publishing.",
          details: { locale_blockers: perLocaleBlockers },
        },
        businessReport,
        currentFact,
        releaseKind,
        targetLocales,
      };
    }

    return {
      already_published: false as const,
      precheck_error: null,
      order,
      businessReport,
      currentFact,
      releaseKind,
      targetLocales,
      deliveredLocaleKey,
      readPlans,
    };
  });

  if (prep.already_published) {
    return {
      already_published: true,
      release: prep.release,
      variants: prep.variants,
      free_storage_started_items: [],
    };
  }

  if (prep.precheck_error) {
    await recordPublishAttemptSafe({
      org_id: prep.businessReport.org_id,
      business_report_id: prep.businessReport.id,
      fact_version_id: prep.currentFact.id,
      release_kind: prep.releaseKind,
      target_locales: prep.targetLocales,
      status: "failed",
      failure_stage: "precheck",
      error_code: prep.precheck_error.code,
      error_message: prep.precheck_error.message,
      attempted_by: actor.id,
    });
    guard(
      false,
      prep.precheck_error.code,
      `${prep.precheck_error.message} ${JSON.stringify(prep.precheck_error.details)}`,
      prep.precheck_error.status,
    );
  }

  // Phase 2 (Out-of-TX storage verification): confirm every candidate object exists, is readable, non-empty, %PDF-, and SHA-256 matches!
  const verifiedManifest: Array<Record<string, unknown>> = [];
  try {
    if (opts?.simulateFailureStage === "storage_verify") {
      guard(
        false,
        "REPORT_PUBLISH_STORAGE_VERIFY_FAILED",
        "Simulated object storage read verification failure before atomic publish.",
        502,
      );
    }
    const evidenceIndex=prep.currentFact.facts.evidence_index;
    // Revalidate protected evidence independently of the candidate files.
    // A deleted source or a new privacy mask blocks release even when both
    // candidate hashes remain unchanged. No storage fetch holds DB locks.
    for (const ref of Array.isArray(evidenceIndex)?evidenceIndex:[]) {
      const plans=await transaction(async db=>{
        const reference={evidence_id:ref.evidence_id,original_sha256:ref.original_sha256,
          media_kind:ref.media_kind,annotated_sha256:ref.latest_rendered_sha256,edit_version_id:ref.latest_edit_version_id};
        const sources=await Promise.all((ref.latest_rendered_sha256?["display","verify_original"] as const:["display"] as const)
          .map(purpose=>reportMediaSource(db,prep.businessReport.org_id,prep.order.id,reference,purpose)));
        const checks:Array<{plan:Awaited<ReturnType<typeof prepareStorageObjectReadPlan>>;sha:string}>=[];
        for(const item of sources) {
          if(item.objectId && !checks.some(c=>c.plan.storage_object_id===item.objectId)) {
            checks.push({plan:await prepareStorageObjectReadPlan(db,item.objectId),sha:item.sha256});
          }
        }
        return checks;
      });
      for(const {plan,sha} of plans) {
        const digest=createHash("sha256");
        if(plan.localBytes)digest.update(plan.localBytes);
        else {
          guard(plan.provider,"OBJECT_STORAGE_UNAVAILABLE","Missing evidence storage provider.",503);
          const {body}=await plan.provider.getObjectStream(plan.object_key);
          const reader=body.getReader();
          try {
            while(true) {
              const chunk=await reader.read();
              if(chunk.done)break;
              digest.update(chunk.value);
            }
          } finally {reader.releaseLock();}
        }
        guard(digest.digest("hex")===sha,"REPORT_PUBLISH_STORAGE_VERIFY_FAILED","Frozen report media differs from reviewed evidence.",502);
      }
    }
    for (const planItem of prep.readPlans) {
      const verified = await fetchAndVerifyStorageObjectBytesOutOfTx(planItem.storagePlan, {
        expectedSha256: planItem.variant.candidate_sha256!,
        artifactKind: planItem.variant.artifact_kind,
      });
      verifiedManifest.push({
        variant_id: planItem.variant.id,
        locale: planItem.variant.locale,
        artifact_kind: planItem.variant.artifact_kind,
        generation_revision: planItem.variant.generation_revision,
        render_artifact_id: planItem.artifact.id,
        qa_review_id: planItem.qaReviewId,
        storage_object_id: planItem.variant.candidate_storage_object_id,
        sha256: verified.sha256,
        byte_length: verified.byte_length,
        page_count: planItem.artifact.page_count,
        source_document_hash: planItem.artifact.source_document_hash,
      });
    }
  } catch (err) {
    const code = err && typeof err === "object" && "code" in err ? String((err as { code: unknown }).code) : "REPORT_PUBLISH_STORAGE_VERIFY_FAILED";
    const msg = err instanceof Error ? err.message : "Object storage verification failed before atomic publish.";
    await recordPublishAttemptSafe({
      org_id: prep.businessReport.org_id,
      business_report_id: prep.businessReport.id,
      fact_version_id: prep.currentFact.id,
      release_kind: prep.releaseKind,
      target_locales: prep.targetLocales,
      status: "failed",
      failure_stage: "storage_verify",
      error_code: code === "ARTIFACT_INTEGRITY_MISMATCH" ? "REPORT_PUBLISH_STORAGE_VERIFY_FAILED" : code,
      error_message: msg,
      attempted_by: actor.id,
    });
    guard(
      false,
      "REPORT_PUBLISH_STORAGE_VERIFY_FAILED",
      `Publish aborted safely before commit because object storage verification failed: ${msg}`,
      502,
    );
  }

  const bundleSha256 = sha256Canonical({
    business_report_id: prep.businessReport.id,
    fact_version_id: prep.currentFact.id,
    fact_hash: prep.currentFact.fact_hash,
    release_kind: prep.releaseKind,
    locales: prep.targetLocales,
    manifest: verifiedManifest,
  });

  // Phase 3 (short atomic DB transaction): lock org, re-check everything under FOR UPDATE, commit release + order + 15d free storage + outbox event.
  let committed: {
    already_published: boolean;
    release: Record<string, unknown>;
    variants: Array<Record<string, unknown>>;
    free_storage_started_items: Array<{ id: string; storage_until: string }>;
  };

  try {
    committed = await transaction(async (db) => {
      await lock(db, "org:" + prep.order.org_id);
      const lockedOrder = await one<{
        id: string;
        state: string;
        report_published_at: string | null;
        commercial_snapshot: Record<string, unknown> | null;
      }>(
        db,
        `SELECT id, state, report_published_at, commercial_snapshot FROM orders WHERE id = $1 FOR UPDATE`,
        [prep.order.id],
      );

      const existingRelease = (
        await db.query<Record<string, unknown>>(
          `SELECT * FROM report_publish_releases
           WHERE business_report_id = $1 AND fact_version_id = $2
             AND release_kind = $3 AND delivered_locale_key = $4`,
          [prep.businessReport.id, prep.currentFact.id, prep.releaseKind, prep.deliveredLocaleKey],
        )
      ).rows[0];
      if (existingRelease) {
        const currentVars = (
          await db.query<Record<string, unknown>>(
            `SELECT * FROM report_language_variants WHERE id = ANY($1::uuid[])`,
            [prep.readPlans.map((p) => p.variant.id)],
          )
        ).rows;
        return {
          already_published: true,
          release: existingRelease,
          variants: currentVars,
          free_storage_started_items: [],
        };
      }

      await assertOriginalPaidScopeValid(db,lockedOrder.id,{
        order_line_id:prep.businessReport.order_line_id, fact_version_id:prep.currentFact.id,
      });
      const activeBlocks = (
        await db.query<{ id: string }>(
          `SELECT id
           FROM order_blocks ob
           WHERE order_id = $1
             AND resolved_at IS NULL
             AND ${activePublishBlockSql()}
           FOR UPDATE`,
          [lockedOrder.id, prep.releaseKind,prep.businessReport.id],
        )
      ).rows;
      guard(
        activeBlocks.length === 0,
        "REPORT_BLOCKED",
        "Order acquired an unresolved block concurrently; publish aborted.",
        409,
      );

      const updatedVariants: Array<Record<string, unknown>> = [];
      for (const planItem of prep.readPlans) {
        const lockedVar = await one<{
          id: string;
          render_status: string;
          qa_status: string;
          candidate_sha256: string | null;
          candidate_storage_object_id: string | null;
          published_at: string | null;
        }>(
          db,
          `SELECT id, render_status, qa_status, candidate_sha256, candidate_storage_object_id, published_at
           FROM report_language_variants WHERE id = $1 FOR UPDATE`,
          [planItem.variant.id],
        );
        guard(
          lockedVar.render_status === "rendered" &&
            lockedVar.qa_status === "qa_approved" &&
            lockedVar.candidate_sha256 === planItem.variant.candidate_sha256 &&
            lockedVar.candidate_storage_object_id === planItem.variant.candidate_storage_object_id,
          "REPORT_QA_DRIFT_DETECTED",
          "Variant state or candidate hash changed concurrently before commit.",
          409,
        );
        const activeReview = (
          await db.query<{ id: string }>(
            `SELECT q.id FROM report_qa_reviews q
             JOIN report_review_artifact_reads seen ON seen.render_artifact_id=q.render_artifact_id
               AND seen.reviewer_id=q.reviewer_id AND seen.output_sha256=q.candidate_sha256
             WHERE q.id=$1 AND q.variant_id=$2 AND q.decision='approve' AND q.invalidated_at IS NULL
               AND q.render_artifact_id=$3 AND q.candidate_sha256=$4 FOR UPDATE OF q`,
            [planItem.qaReviewId, lockedVar.id,planItem.artifact.id,lockedVar.candidate_sha256],
          )
        ).rows[0];
        guard(
          activeReview,
          "REPORT_QA_DRIFT_DETECTED",
          "QA approval was invalidated concurrently before publish commit.",
          409,
        );
        if (!lockedVar.published_at) {
          const pubVar = await one<Record<string, unknown>>(
            db,
            `UPDATE report_language_variants
             SET published_storage_object_id = candidate_storage_object_id,
                 published_sha256 = candidate_sha256,
                 published_at = now(),
                 updated_at = now()
             WHERE id = $1
             RETURNING *`,
            [lockedVar.id],
          );
          updatedVariants.push(pubVar);
        } else {
          const fullVar = await one<Record<string, unknown>>(
            db,
            `SELECT * FROM report_language_variants WHERE id = $1`,
            [lockedVar.id],
          );
          updatedVariants.push(fullVar);
        }
      }

      if (prep.businessReport.report_kind === "sample_comparison") {
        assertSampleComparisonPublishable(prep.currentFact.facts);
      } else if (prep.businessReport.report_kind === "golden_sample_matching") {
        assertGoldenMatchingPublishable(prep.currentFact.facts);
      }

      if (opts?.simulateFailureStage === "db_commit") {
        throw new Error("Simulated atomic DB commit failure");
      }

      guard(!(await db.query(`select 1 from report_qa_return_items ri where ${pendingQaReturnSql("$1")}
          and (ri.locale is null or ri.locale=any($2::text[])) limit 1`,
        [prep.currentFact.id,prep.targetLocales])).rowCount,
        "REPORT_QA_RETURNS_OPEN","A targeted QA return is awaiting resolution or verification.",409);
      await applyReinspectionRelease(db,actor,prep.businessReport.id,prep.currentFact.facts,prep.releaseKind);
      if (prep.releaseKind === "initial_delivery") {
        // A newly compiled or reopened task may not inherit a prior candidate's approval.
        const frozenTasks = Array.isArray(prep.currentFact.facts.tasks)
          ? (prep.currentFact.facts.tasks as Array<{id:string}>).map(t=>t.id) : [];
        const actualTasks = (await db.query<{id:string;state:string}>(`SELECT id,state FROM inspection_tasks
          WHERE order_line_id=$1 AND ($2::uuid IS NULL OR compiled_batch_id=$2) AND state<>'VOID'
          ORDER BY id FOR UPDATE`, [prep.businessReport.order_line_id, prep.businessReport.compiled_batch_id])).rows;
        const reviewed = new Set(frozenTasks);
        guard(actualTasks.length>0 && actualTasks.length===reviewed.size &&
          actualTasks.every(t=>reviewed.has(t.id) && (t.state==="SUBMITTED"||t.state==="QA_APPROVED")),
          "REPORT_SCOPE_CHANGED","Inspection scope changed. Refresh the facts and review the new candidate.",409);
        // Move SUBMITTED inspection tasks on this order line (or batch) to QA_APPROVED & release reference reservations.
        if (prep.businessReport.compiled_batch_id) {
          await db.query(
            `UPDATE inspection_tasks
             SET state = 'QA_APPROVED', revision = revision + 1
             WHERE order_line_id = $1 AND compiled_batch_id = $2 AND state = 'SUBMITTED'`,
            [prep.businessReport.order_line_id, prep.businessReport.compiled_batch_id],
          );
        } else {
          await db.query(
            `UPDATE inspection_tasks
             SET state = 'QA_APPROVED', revision = revision + 1
             WHERE order_line_id = $1 AND state = 'SUBMITTED'`,
            [prep.businessReport.order_line_id],
          );
        }
        await db.query(
          `UPDATE reference_reservations r
           SET released_at = now()
           FROM inspection_groups g
           WHERE r.group_id = g.id AND g.order_line_id = $1 AND r.released_at IS NULL`,
          [prep.businessReport.order_line_id],
        );

      }
      const storage = prep.releaseKind === "initial_delivery"
        ? await prepareReportStorage(db, { orgId: prep.order.org_id, orderId: lockedOrder.id,
            orderLineId: prep.businessReport.order_line_id, compiledBatchId: prep.businessReport.compiled_batch_id })
        : null;
      const policyInfo = {
        free_days: storage?.terms?.free_days ?? null,
        timezone: storage?.terms?.timezone ?? null,
        policy_source: storage?.source ?? "unchanged",
        raw_snapshot: storage?.terms ?? {},
      };
      const freeStorageUntil = storage?.until ?? null;
      const freeStorageStartedAt = storage?.until ? storage.startedAt : null;
      const freeStorageItems = storage && freeStorageUntil
        ? storage.items.map(item => ({id: item.id, storage_until: freeStorageUntil})) : [];

      const releaseId = uuid();
      const relCode = releaseCode("REL");
      const eventType =
        prep.releaseKind === "initial_delivery"
          ? "report.business_published"
          : prep.releaseKind === "supplemental_locale"
            ? "report.supplemental_locale_published"
            : "report.amended";

      const outboxRow = await one<{ id: string }>(
        db,
        `INSERT INTO outbox_events (type, payload)
         VALUES ($1, $2::jsonb)
         RETURNING id::text AS id`,
        [
          eventType,
          JSON.stringify({
            release_id: releaseId,
            release_code: relCode,
            order_id: lockedOrder.id,
            business_report_id: prep.businessReport.id,
            fact_version_id: prep.currentFact.id,
            fact_version: prep.currentFact.fact_version,
            fact_hash: prep.currentFact.fact_hash,
            bundle_sha256: bundleSha256,
            delivered_locales: prep.targetLocales,
          }),
        ],
      );

      const releaseRow = await one<Record<string, unknown>>(
        db,
        `INSERT INTO report_publish_releases (
           id, org_id, business_report_id, fact_version_id, order_id, release_code, release_kind,
           delivered_locales, delivered_locale_key, fact_hash, bundle_sha256,
           published_variants_manifest, storage_policy_snapshot,
           free_storage_started_at, free_storage_until, free_storage_item_ids,
           outbox_event_id, published_by, notes
         ) VALUES (
           $1,$2,$3,$4,$5,$6,$7,$8::text[],$9,$10,$11,$12::jsonb,$13::jsonb,$14,$15,$16::uuid[],$17::bigint,$18,$19
         )
         RETURNING *`,
        [
          releaseId,
          prep.order.org_id,
          prep.businessReport.id,
          prep.currentFact.id,
          lockedOrder.id,
          relCode,
          prep.releaseKind,
          prep.targetLocales,
          prep.deliveredLocaleKey,
          prep.currentFact.fact_hash,
          bundleSha256,
          canonicalJson(verifiedManifest),
          canonicalJson(policyInfo),
          freeStorageStartedAt,
          freeStorageUntil,
          freeStorageItems.map((i) => i.id),
          outboxRow.id,
          actor.id,
          input.notes ?? null,
        ],
      );

      // Automatically fulfill matching customer supplemental locale requests delivered by this release.
      await db.query(
        `UPDATE customer_report_locale_requests
         SET status = 'fulfilled',
             fulfilled_release_id = $3,
             fulfilled_at = now(),
             handled_by = $4,
             updated_at = now()
         WHERE business_report_id = $1
           AND status IN ('requested', 'in_progress')
           AND requested_locale = ANY($2::text[])`,
        [prep.businessReport.id, prep.targetLocales, releaseId, actor.id],
      );

      if (storage) {
        await startPostReportStorageClockForRelease(db, storage, {
          businessReportId: prep.businessReport.id, releaseId, actorId: actor.id,
        });
      }

      if (prep.releaseKind === "initial_delivery") {
        // Transition order to report_ready only when ALL order lines, active compiled batches,
        // business reports, and non-VOID inspection tasks on the order are completed & published!
        const pendingScopeCount =
          (
            await db.query<{ count: number }>(
              `SELECT (
                 (SELECT count(*) FROM report_business_reports br
                  WHERE br.order_id = $1
                    AND NOT EXISTS (
                      SELECT 1 FROM report_publish_releases rel
                      WHERE rel.business_report_id = br.id AND rel.release_kind = 'initial_delivery'
                    ))
                 +
                 (SELECT count(*) FROM order_lines ol
                  WHERE ol.order_id = $1
                    AND NOT EXISTS (
                      SELECT 1 FROM report_business_reports br
                      JOIN report_publish_releases rel ON rel.business_report_id = br.id AND rel.release_kind = 'initial_delivery'
                      WHERE br.order_line_id = ol.id
                    ))
                 +
                 (SELECT count(*) FROM compiled_task_batches ctb
                  WHERE ctb.order_id = $1 AND ctb.status <> 'cancelled'
                    AND NOT EXISTS (
                      SELECT 1 FROM report_business_reports br
                      JOIN report_publish_releases rel ON rel.business_report_id = br.id AND rel.release_kind = 'initial_delivery'
                      JOIN report_fact_versions fv ON fv.id=rel.fact_version_id AND fv.business_report_id=br.id
                      WHERE br.order_line_id=ctb.order_line_id AND br.org_id=ctb.org_id AND
                        (br.compiled_batch_id=ctb.id OR (br.compiled_batch_id IS NULL
                          AND EXISTS (SELECT 1 FROM inspection_tasks t WHERE t.compiled_batch_id=ctb.id AND t.state<>'VOID')
                          AND NOT EXISTS (
                            SELECT 1 FROM inspection_tasks t WHERE t.compiled_batch_id=ctb.id AND t.state<>'VOID'
                              AND NOT EXISTS (SELECT 1 FROM jsonb_array_elements(fv.facts->'tasks') snap WHERE snap->>'id'=t.id::text)
                          )))
                    ))
                 +
                 (SELECT count(*) FROM inspection_tasks t
                  JOIN order_lines ol ON ol.id = t.order_line_id
                  WHERE ol.order_id = $1 AND t.state NOT IN ('QA_APPROVED', 'VOID'))
               )::int AS count`,
              [lockedOrder.id],
            )
          ).rows[0]?.count ?? 0;

        if (pendingScopeCount === 0) {
          await db.query(
            `UPDATE orders
             SET state = CASE WHEN state IN ('closed','cancelled','action_pending','report_ready') THEN state ELSE 'report_ready' END,
                 report_published_at = COALESCE(report_published_at, now()),
                 revision = revision + 1
             WHERE id = $1`,
            [lockedOrder.id],
          );
        }
      }

      await db.query(
        `INSERT INTO report_publish_attempts (
           id, org_id, business_report_id, fact_version_id, release_kind, target_locales,
           status, release_id, attempted_by
         ) VALUES ($1,$2,$3,$4,$5,$6::text[],'succeeded',$7,$8)`,
        [
          uuid(),
          prep.order.org_id,
          prep.businessReport.id,
          prep.currentFact.id,
          prep.releaseKind,
          prep.targetLocales,
          releaseId,
          actor.id,
        ],
      );

      await audit(db, actor, "report_business_release_published", "report_publish_releases", releaseId, {
        release_code: relCode,
        release_kind: prep.releaseKind,
        delivered_locales: prep.targetLocales,
        fact_version: prep.currentFact.fact_version,
        bundle_sha256: bundleSha256,
        free_storage_item_count: freeStorageItems.length,
        outbox_event_id: outboxRow.id,
      });

      return {
        already_published: false,
        release: releaseRow,
        variants: updatedVariants,
        free_storage_started_items: freeStorageItems,
      };
    });
  } catch (err) {
    const code = err && typeof err === "object" && "code" in err ? String((err as { code: unknown }).code) : "REPORT_PUBLISH_DB_COMMIT_FAILED";
    const msg = err instanceof Error ? err.message : "Database publish commit failed.";
    await recordPublishAttemptSafe({
      org_id: prep.businessReport.org_id,
      business_report_id: prep.businessReport.id,
      fact_version_id: prep.currentFact.id,
      release_kind: prep.releaseKind,
      target_locales: prep.targetLocales,
      status: "failed",
      failure_stage: "db_commit",
      error_code: code,
      error_message: msg,
      attempted_by: actor.id,
    });
    throw err;
  }

  return committed;
}

export { createHash };
