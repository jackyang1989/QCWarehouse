import { hydratePaidTask } from "./paid-scope-recovery";
import { evaluateBenchmarkMeasurement, purchasedMeasurement, type BenchmarkComparison } from "./measurement-execution";
import { createHash } from "node:crypto";
import { z } from "zod";
import type { DB } from "../db";
import type { StaffScopeContext } from "./authz-contract";
import { audit, guard, one, Problem, role, uuid, type Actor } from "./common";
import { approveCandidateBenchmark, assertBenchmarkCallableForMatching, sealApprovedBenchmark, type GoldenBenchmarkContract } from "./golden-sample-contract";
import { goldenBenchmarkSiteSql, goldenItemSiteSql, resolveBenchmarkWarehouseId, syncReferenceSampleFromBenchmark } from "./golden-custody";
import { assertAllowedWording, executionTemplate, roundMetric } from "./inspection";
import { resolveTaskWarehouseId } from "./inspection-workbench";
import { assertWarehouseAccess, resolveScopedWarehouses } from "./label-templates";
import { facilityScope, requireFacilities } from "./facility-scope";
import { requireStaffPermission } from "./rbac-admin";
import { assertItemNotFrozen, assertItemsOutsideQuarantine, assertZonePurpose } from "./storage";

function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map((v) => canonicalJson(v)).join(",")}]`;
  const entries = Object.entries(value as Record<string, unknown>).sort(([a], [b]) => a.localeCompare(b));
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v)}`).join(",")}}`;
}

function sha256Hex(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

function toContract(row: Record<string, any>): GoldenBenchmarkContract {
  return {
    benchmarkId: String(row.id),
    version: Number(row.version),
    orgId: String(row.org_id),
    itemId: String(row.item_id),
    categorySlug: String(row.category_slug),
    proposedBy: String(row.proposed_by),
    qaApprovedBy: row.qa_approved_by ? String(row.qa_approved_by) : null,
    state: row.state,
    custodyContractId: row.custody_contract_id ? String(row.custody_contract_id) : null,
    custodyReceivableSettled: Boolean(row.custody_receivable_settled),
    expiresAt: row.expires_at ? new Date(row.expires_at).toISOString() : null,
    frozenReason: row.frozen_reason ? String(row.frozen_reason) : null,
    reservedCallsCount: row.active_callout_task_id ? 1 : 0,
    archivedMeasurementSpecHash: String(row.archived_measurement_spec_hash),
    parentOrderClosed: false,
  };
}

async function resolveItemWarehouseId(db: DB, itemId: string): Promise<string | null> {
  const row = (
    await db.query<{ warehouse_id: string | null }>(
      `SELECT COALESCE(sl.warehouse_id, sl_pkg.warehouse_id) AS warehouse_id
       FROM warehouse_items w
       LEFT JOIN storage_locations sl ON sl.id = w.location_id
       LEFT JOIN packages pkg ON pkg.id = w.package_id
       LEFT JOIN storage_locations sl_pkg ON sl_pkg.id = pkg.location_id
       WHERE w.id = $1`,
      [itemId],
    )
  ).rows[0];
  return row?.warehouse_id ?? null;
}

async function resolveCompareTaskWarehouseId(
  db: DB,
  taskId: string,
  groupId: string | null,
): Promise<string | null> {
  const fromTask = await resolveTaskWarehouseId(db, taskId);
  if (fromTask) return fromTask;
  if (!groupId) return null;
  const row = (
    await db.query<{ warehouse_id: string | null }>(
      `SELECT COALESCE(sl.warehouse_id, sl_pkg.warehouse_id) AS warehouse_id
       FROM group_members gm
       JOIN order_line_item_links a ON a.id = gm.assignment_id AND a.unlinked_at IS NULL
       JOIN warehouse_items w ON w.id = a.item_id
       LEFT JOIN storage_locations sl ON sl.id = w.location_id
       LEFT JOIN packages pkg ON pkg.id = w.package_id
       LEFT JOIN storage_locations sl_pkg ON sl_pkg.id = pkg.location_id
       WHERE gm.group_id = $1
         AND COALESCE(sl.warehouse_id, sl_pkg.warehouse_id) IS NOT NULL
       ORDER BY COALESCE(sl.warehouse_id, sl_pkg.warehouse_id)
       LIMIT 1`,
      [groupId],
    )
  ).rows[0];
  return row?.warehouse_id ?? null;
}

async function assertLocationSpaceAndWeight(
  db: DB,
  loc: { id: string; code: string; active: boolean; frozen: boolean; capacity: number | null; max_weight_g: number | null; reserved_units: number },
  itemId: string,
  effectiveWeightG: number,
  options: { checkCapacity: boolean; reservationUnitsConsumed?: number } = { checkCapacity: true },
) {
  guard(loc.active && !loc.frozen, "LOCATION_UNAVAILABLE", `Storage location '${loc.code}' is disabled or frozen.`, 409);
  if (options.checkCapacity && loc.capacity !== null) {
    const occRow = await one<{ n: number }>(
      db,
      `SELECT count(*)::int AS n FROM warehouse_items WHERE location_id = $1 AND custody_state IN ('received','stored')`,
      [loc.id],
    );
    const consumed = options.reservationUnitsConsumed ?? 0;
    const otherReserved = Math.max(0, Number(loc.reserved_units) - consumed);
    guard(
      occRow.n + otherReserved + 1 <= loc.capacity,
      "LOCATION_CAPACITY_EXCEEDED",
      `Location '${loc.code}' capacity (${loc.capacity}) exceeded by occupied (${occRow.n}) + reserved (${otherReserved}).`,
      409,
    );
  }
  if (loc.max_weight_g !== null && effectiveWeightG > 0) {
    const wtRow = await one<{ total_g: number }>(
      db,
      `SELECT COALESCE(sum(measured_weight_g), 0)::int AS total_g
       FROM warehouse_items
       WHERE location_id = $1 AND custody_state IN ('received','stored') AND id <> $2`,
      [loc.id, itemId],
    );
    guard(
      wtRow.total_g + effectiveWeightG <= loc.max_weight_g,
      "LOCATION_WEIGHT_EXCEEDED",
      `Location '${loc.code}' max weight (${loc.max_weight_g}g) exceeded (${wtRow.total_g + effectiveWeightG}g).`,
      409,
    );
  }
}

export async function listComparisonAndGoldenQueue(db: DB, actor: Actor) {
  role(actor, "inspector", "reviewer", "warehouse_admin", "super_admin");
  const scopedWh = await resolveScopedWarehouses(db, actor);

  const tasks = (
    await db.query<Record<string, unknown>>(
      `SELECT t.id, t.state, t.revision, t.group_id, g.purpose AS group_purpose, g.reference_id,
              o.id AS order_id, o.public_no, o.state AS order_state,
              so.title AS service_title, cat.slug AS category_slug,
              u.display_name AS assignee_name,
              ca.comparability_status,
              COALESCE(
                (SELECT osc.warehouse_id FROM order_sla_commitments osc WHERE osc.order_id = o.id AND osc.warehouse_id IS NOT NULL ORDER BY osc.created_at DESC LIMIT 1),
                (SELECT sl.warehouse_id FROM group_members gm
                 JOIN order_line_item_links a ON a.id = gm.assignment_id
                 LEFT JOIN warehouse_items w ON w.id = a.item_id
                 LEFT JOIN storage_locations sl ON sl.id = w.location_id
                 WHERE gm.group_id = g.id AND sl.warehouse_id IS NOT NULL LIMIT 1)
              ) AS warehouse_id,
              (SELECT count(*)::int FROM group_members gm WHERE gm.group_id = g.id) AS member_count
       FROM inspection_tasks t
       JOIN inspection_groups g ON g.id = t.group_id
       JOIN order_lines l ON l.id = t.order_line_id
       JOIN service_offers so ON so.id = l.offer_id
       JOIN categories cat ON cat.id = l.category_id
       JOIN orders o ON o.id = l.order_id
       LEFT JOIN users u ON u.id = t.assignee_id
       LEFT JOIN comparison_assessments ca ON ca.task_id = t.id
       WHERE t.group_id IS NOT NULL
         AND t.state <> 'VOID'
         AND (
           $1::uuid[] IS NULL
           OR COALESCE(
                (SELECT osc.warehouse_id FROM order_sla_commitments osc WHERE osc.order_id = o.id AND osc.warehouse_id IS NOT NULL ORDER BY osc.created_at DESC LIMIT 1),
                (SELECT sl.warehouse_id FROM group_members gm
                 JOIN order_line_item_links a ON a.id = gm.assignment_id
                 LEFT JOIN warehouse_items w ON w.id = a.item_id
                 LEFT JOIN storage_locations sl ON sl.id = w.location_id
                 WHERE gm.group_id = g.id AND sl.warehouse_id IS NOT NULL LIMIT 1)
              ) = ANY($1::uuid[])
         )
       ORDER BY t.id DESC
       LIMIT 100`,
      [scopedWh],
    )
  ).rows;

  const benchmarks = (
    await db.query<Record<string, unknown>>(
      `SELECT b.*, w.code AS item_code, sl.code AS vault_location_code,
              pu.display_name AS proposed_by_name, qau.display_name AS qa_approved_by_name, su.display_name AS sealed_by_name
       FROM golden_sample_benchmarks b
       JOIN warehouse_items w ON w.id = b.item_id
       LEFT JOIN storage_locations sl ON sl.id = COALESCE(b.vault_location_id, w.location_id)
       LEFT JOIN users pu ON pu.id = b.proposed_by
       LEFT JOIN users qau ON qau.id = b.qa_approved_by
       LEFT JOIN users su ON su.id = b.sealed_by
       WHERE ($1::text[] IS NULL OR ${goldenBenchmarkSiteSql}::text = ANY($1))
       ORDER BY b.created_at DESC, b.version DESC
       LIMIT 100`,
      [await facilityScope(db, actor)],
    )
  ).rows;

  return {
    comparison_tasks: tasks,
    golden_benchmarks: benchmarks,
  };
}

export async function getComparisonDesk(db: DB, actor: Actor, taskId: string) {
  role(actor, "inspector", "reviewer", "warehouse_admin", "super_admin");
  const t = await one<Record<string, any>>(
    db,
    `SELECT t.id, t.state, t.revision, t.order_line_id, t.assignee_id, t.group_id,t.compiled_modules,
            l.attributes line_attributes,o.commerce_cart_id,o.commercial_snapshot,o.paid_at,
            l.quantity AS line_quantity,
            (SELECT count(*)::int FROM expected_items ei WHERE ei.order_line_id = l.id AND ei.in_scope) AS in_scope_expected_count,
            v.content, o.id AS order_id, o.public_no, o.org_id, o.state AS order_state,
            cat.slug AS category_slug, cat.labels AS category_labels,
            g.purpose AS group_purpose, g.reference_id
     FROM inspection_tasks t
     JOIN template_versions v ON v.id = t.template_version_id
     JOIN order_lines l ON l.id = t.order_line_id
     JOIN categories cat ON cat.id = l.category_id
     JOIN orders o ON o.id = l.order_id
     LEFT JOIN inspection_groups g ON g.id = t.group_id
     WHERE t.id = $1`,
    [taskId],
  );
  const warehouseId = await resolveCompareTaskWarehouseId(db, taskId, t.group_id ? String(t.group_id) : null);
  await assertWarehouseAccess(db, actor, warehouseId);
  guard(t.group_id, "NOT_A_GROUP_TASK", "This inspection task is not a comparison or reference group task.", 422);

  const memberRows = (
    await db.query<Record<string, any>>(
      `SELECT gm.assignment_id, e.id AS expected_item_id, e.position, e.declared_fields,
              w.id AS item_id, w.code AS item_code, w.identity_state, w.condition_state, w.custody_state,
              w.label_readback_required, w.label_readback_verified_at, w.actual_attributes,
              sl.code AS location_code, sl.warehouse_id
       FROM group_members gm
       JOIN order_line_item_links a ON a.id = gm.assignment_id AND a.unlinked_at IS NULL
       LEFT JOIN expected_items e ON e.id = a.expected_item_id
       LEFT JOIN warehouse_items w ON w.id = a.item_id
       LEFT JOIN storage_locations sl ON sl.id = w.location_id
       WHERE gm.group_id = $1
       ORDER BY e.position NULLS LAST, w.code NULLS LAST, gm.assignment_id`,
      [t.group_id],
    )
  ).rows;

  const lineCat = String(t.category_slug ?? "apparel");
  const rawMemberItemIds = memberRows.map((m) => m.item_id).filter((x): x is string => Boolean(x));
  const photosByItemId = new Map<string, Array<{ id: string; kind: string; object_key: string }>>();
  if (rawMemberItemIds.length > 0) {
    const assetRows = (
      await db.query<{ id: string; item_id: string; kind: string; object_key: string }>(
        `SELECT id, item_id, kind, object_key
         FROM media_assets
         WHERE item_id = ANY($1::uuid[]) AND status = 'ready'
         ORDER BY id ASC`,
        [rawMemberItemIds],
      )
    ).rows;
    for (const a of assetRows) {
      const list = photosByItemId.get(String(a.item_id)) ?? [];
      list.push({ id: String(a.id), kind: String(a.kind), object_key: String(a.object_key) });
      photosByItemId.set(String(a.item_id), list);
    }
  }

  const members = memberRows.map((m) => {
    const decl = (m.declared_fields && typeof m.declared_fields === "object" ? m.declared_fields : {}) as Record<string, unknown>;
    const attr = (m.actual_attributes && typeof m.actual_attributes === "object" ? m.actual_attributes : {}) as Record<string, unknown>;
    const memberCat = String(attr.category_slug ?? decl.category_slug ?? lineCat).trim() || lineCat;
    const readbackVerified = !m.label_readback_required || Boolean(m.label_readback_verified_at);
    const ready =
      Boolean(m.item_id) &&
      m.identity_state === "identified" &&
      m.condition_state !== "restricted" &&
      ["received", "stored"].includes(String(m.custody_state ?? "")) &&
      readbackVerified;
    const itemIdStr = m.item_id ? String(m.item_id) : null;
    return {
      assignment_id: String(m.assignment_id),
      component_key: String(m.item_code ?? `member_${m.assignment_id}`),
      item_id: itemIdStr,
      item_code: m.item_code ? String(m.item_code) : null,
      position: m.position ?? null,
      supplier_alias: String(attr.supplier_alias ?? attr.supplier ?? decl.supplier_alias ?? decl.supplier ?? "") || null,
      product_name: String(attr.product_name ?? decl.name ?? decl.product_name ?? "") || null,
      sku_code: String(attr.sku_code ?? decl.sku_code ?? decl.sku ?? "") || null,
      color_label: String(attr.color_label ?? attr.color ?? decl.color_declared ?? decl.color ?? "") || null,
      size_label: String(attr.size_label ?? attr.size ?? decl.size_label ?? decl.size ?? "") || null,
      category_slug: memberCat,
      identity_state: m.identity_state ?? "missing",
      custody_state: m.custody_state ?? "missing",
      readback_verified: readbackVerified,
      location_code: m.location_code ?? null,
      member_photos: itemIdStr ? (photosByItemId.get(itemIdStr) ?? []) : [],
      ready,
      is_reference: false,
    };
  });

  const referenceRows = t.reference_id
    ? (
        await db.query<Record<string, any>>(
          `SELECT r.id AS reference_id, r.state, r.authorization_snapshot,
                  w.id AS item_id, w.code AS item_code, w.actual_attributes,
                  sl.code AS location_code
           FROM reference_samples r
           JOIN warehouse_items w ON w.id = r.item_id
           LEFT JOIN storage_locations sl ON sl.id = w.location_id
           WHERE r.id = $1`,
          [t.reference_id],
        )
      ).rows
    : [];

  let refMember: (typeof members)[number] | null = null;
  if (referenceRows[0]) {
    const rs = referenceRows[0];
    const attr = (rs.actual_attributes && typeof rs.actual_attributes === "object" ? rs.actual_attributes : {}) as Record<string, unknown>;
    refMember = {
      assignment_id: String(rs.reference_id),
      component_key: String(rs.item_code),
      item_id: String(rs.item_id),
      item_code: String(rs.item_code),
      position: 0,
      supplier_alias: null,
      product_name: String(attr.product_name ?? "") || null,
      sku_code: String(attr.sku_code ?? attr.sku ?? "") || null,
      color_label: String(attr.color_label ?? attr.color ?? "") || null,
      size_label: String(attr.size_label ?? attr.size ?? "") || null,
      category_slug: String(attr.category_slug ?? lineCat).trim() || lineCat,
      identity_state: "identified",
      custody_state: "stored",
      readback_verified: true,
      location_code: rs.location_code ?? null,
      member_photos: [],
      ready: rs.state === "active",
      is_reference: true,
    };
  }

  const allDisplayMembers = refMember ? [refMember, ...members] : members;
  const distinctCategories = new Set(allDisplayMembers.map((m) => m.category_slug));
  const crossCategoryDetected = distinctCategories.size > 1;
  const distinctSizes = new Set(
    allDisplayMembers.map((m) => m.size_label?.trim().toUpperCase()).filter((s): s is string => Boolean(s)),
  );
  const crossSizeDetected = distinctSizes.size > 1;
  const minExpected =
    t.group_purpose === "compare"
      ? Math.max(2, Number(t.line_quantity ?? 2), Number(t.in_scope_expected_count ?? 2), members.length)
      : Math.max(1, members.length);
  const readyMemberCount = members.filter((m) => m.ready).length;
  const isCompleteSet = members.length >= minExpected && readyMemberCount === members.length && (!t.reference_id || Boolean(refMember?.ready));

  // Build authoritative diff matrix preferring is_final = true per (component, item_key)
  const results = (
    await db.query<Record<string, any>>(
      `SELECT r.* FROM inspection_results r WHERE r.task_id = $1 ORDER BY r.item_key, r.component, r.attempt`,
      [taskId],
    )
  ).rows;

  const latestByCompKey = new Map<string, Record<string, any>>();
  for (const r of results) {
    const k = `${String(r.component)}::${String(r.item_key)}`;
    const prev = latestByCompKey.get(k);
    if (!prev) latestByCompKey.set(k, r);
    else if (Boolean(r.is_final) && !Boolean(prev.is_final)) latestByCompKey.set(k, r);
    else if (Boolean(r.is_final) === Boolean(prev.is_final) && Number(r.attempt) >= Number(prev.attempt)) latestByCompKey.set(k, r);
  }

  await hydratePaidTask(db,t);
  const purchase = t.commerce_cart_id ? purchasedMeasurement(t.line_attributes,t.commercial_snapshot) : undefined;
  const checks = purchase ? executionTemplate(t).checks :
    Array.isArray(t.content?.checks) ? (t.content.checks as Array<Record<string, any>>) : [];
  const diffMatrix = checks
    .filter((c) => c.type === "number")
    .map((c) => {
      const checkKey = String(c.key);
      const valuesByMember: Record<string, number | null> = {};
      const numericVals: number[] = [];
      const deviationsFromBaseline: Record<string, number | null> = {};
      const comparisons: Record<string, BenchmarkComparison> = {};
      const reference = purchase?.reference && purchase.points.some(point => point.point_id === checkKey)
        ? purchase.reference : undefined;
      const baseline = reference?.points?.[checkKey] ?? reference?.values[checkKey];
      const converted = reference ? evaluateBenchmarkMeasurement({
        baseline, actual: null, actualUnit: c.unit, actualMethod: c.method,
      }) : null;
      for (const m of allDisplayMembers) {
        const resRow = latestByCompKey.get(`${m.component_key}::${checkKey}`) ?? latestByCompKey.get(`${m.item_id ?? ""}::${checkKey}`);
        const recorded = resRow && resRow.status === "RECORDED" && typeof resRow.typed_value === "number" ? Number(resRow.typed_value) : null;
        const val = m.is_reference && converted ? converted.baseline_value : !purchase || resRow?.is_final ? recorded : null;
        if (!m.is_reference && reference && val !== null) {
          const comparison = evaluateBenchmarkMeasurement({
            baseline, actual: val, actualUnit: resRow?.unit, actualMethod: resRow?.method,
          });
          comparisons[m.component_key] = comparison;
          deviationsFromBaseline[m.component_key] = comparison.delta;
          // A row with an incompatible method must not influence a numerical spread either.
          if (comparison.comparison_status === "review_required" || comparison.unit !== c.unit) {
            valuesByMember[m.component_key] = null;
            continue;
          }
        }
        valuesByMember[m.component_key] = val;
        if (val !== null) numericVals.push(val);
      }
      const baselineValue = refMember ? valuesByMember[refMember.component_key] ?? null : null;
      if (baselineValue !== null && !reference) {
        for (const m of members) {
          const mv = valuesByMember[m.component_key];
          deviationsFromBaseline[m.component_key] = mv !== null && mv !== undefined ? roundMetric(mv - baselineValue) : null;
        }
      }
      const minVal = numericVals.length > 0 ? Math.min(...numericVals) : null;
      const maxVal = numericVals.length > 0 ? Math.max(...numericVals) : null;
      const spread = numericVals.length >= 2 && minVal !== null && maxVal !== null ? roundMetric(maxVal - minVal) : null;
      return {
        item_key: checkKey,
        label: String(c.label ?? checkKey),
        zh: String(c.zh ?? c.label ?? checkKey),
        unit: c.unit ? String(c.unit) : "cm",
        values_by_member: valuesByMember,
        min_val: minVal,
        max_val: maxVal,
        spread,
        baseline_value: baselineValue,
        deviations_from_baseline: deviationsFromBaseline,
        ...(converted ? {
          original_baseline_value: converted.original_baseline_value,
          baseline_unit: converted.baseline_unit,
          baseline_method: converted.baseline_method,
          tolerance_plus: converted.tolerance_plus,
          tolerance_minus: converted.tolerance_minus,
          baseline_review_reason: converted.baseline_value === null ? converted.review_reason : null,
          comparisons_by_member: comparisons,
          requires_review: converted.baseline_value === null ||
            Object.values(comparisons).some(item => item.comparison_status === "review_required"),
        } : {}),
        natural_size_variance: crossSizeDetected,
      };
    });

  const assessment = (
    await db.query<Record<string, unknown>>(`SELECT * FROM comparison_assessments WHERE task_id = $1`, [taskId])
  ).rows[0] ?? null;

  const sideBySideEvidence = (
    await db.query<Record<string, unknown>>(
      `SELECT e.*, m.object_key, u.display_name AS recorded_by_name
       FROM comparison_side_by_side_evidence e
       JOIN media_assets m ON m.id = e.media_asset_id
       LEFT JOIN users u ON u.id = e.recorded_by
       WHERE e.task_id = $1
       ORDER BY e.recorded_at DESC, e.id DESC`,
      [taskId],
    )
  ).rows;

  const itemIds = allDisplayMembers.map((m) => m.item_id).filter((x): x is string => Boolean(x));
  const linkedGoldenBenchmarks = itemIds.length
    ? (
        await db.query<Record<string, unknown>>(
          `SELECT * FROM golden_sample_benchmarks WHERE item_id = ANY($1::uuid[]) ORDER BY version DESC, created_at DESC`,
          [itemIds],
        )
      ).rows
    : [];

  return {
    task: {
      id: t.id,
      state: t.state,
      revision: t.revision,
      group_id: t.group_id,
      group_purpose: t.group_purpose,
      order_id: t.order_id,
      public_no: t.public_no,
      category_slug: lineCat,
    },
    members: allDisplayMembers,
    expected_member_count: minExpected,
    ready_member_count: readyMemberCount,
    is_complete_set: isCompleteSet,
    cross_category_detected: crossCategoryDetected,
    cross_size_detected: crossSizeDetected,
    diff_matrix: diffMatrix,
    assessment,
    side_by_side_evidence: sideBySideEvidence,
    linked_golden_benchmarks: linkedGoldenBenchmarks,
  };
}

export const saveComparisonAssessmentSchema = z.object({
  same_lighting: z.boolean(),
  same_table_surface: z.boolean(),
  same_tape_calibration: z.boolean(),
  same_category_verified: z.boolean(),
  size_variance_mode: z.enum(["same_size", "cross_size_natural_variance_noted", "blocked_incomparable"]),
  comparability_status: z.enum(["comparable", "comparable_with_size_note", "incomparable_blocked"]),
  incomparability_reason: z.string().trim().max(1000).nullable().optional(),
  notes_zh: z.string().trim().max(2000).nullable().optional(),
  notes_en: z.string().trim().max(2000).nullable().optional(),
});

export async function saveComparisonAssessment(
  db: DB,
  actor: Actor,
  taskId: string,
  rawBody: Record<string, unknown>,
) {
  await requireStaffPermission(db, actor, "qc.compare_assess");
  const input = saveComparisonAssessmentSchema.parse(rawBody);
  const t = await one<{ id: string; group_id: string | null; assignee_id: string | null; org_id: string; order_id: string }>(
    db,
    `SELECT t.id, t.group_id, t.assignee_id, o.org_id, o.id AS order_id
     FROM inspection_tasks t
     JOIN order_lines l ON l.id = t.order_line_id
     JOIN orders o ON o.id = l.order_id
     WHERE t.id = $1 FOR UPDATE OF t`,
    [taskId],
  );
  const warehouseId = await resolveCompareTaskWarehouseId(db, taskId, t.group_id ? String(t.group_id) : null);
  await assertWarehouseAccess(db, actor, warehouseId);
  guard(t.group_id, "NOT_A_GROUP_TASK", "This inspection task is not a comparison or reference group task.", 422);
  guard(
    !t.assignee_id || t.assignee_id === actor.id || actor.roles.includes("super_admin") || actor.roles.includes("warehouse_admin") || actor.roles.includes("reviewer"),
    "TASK_ASSIGNED_TO_OTHER",
    "Only the assigned inspector or reviewing staff can update comparison assessments.",
    403,
  );

  const desk = await getComparisonDesk(db, actor, taskId);
  if (input.comparability_status !== "incomparable_blocked") {
    guard(!desk.diff_matrix.some(point => point.requires_review), "MEASUREMENT_SCOPE_UNAVAILABLE",
      "Resolve the archived measurement units, methods or tolerances before confirming comparability.", 422);
    guard(
      !desk.cross_category_detected && input.same_category_verified,
      "CROSS_CATEGORY_COMPARISON_FORBIDDEN",
      "Cross-category comparison or unverified category parity is forbidden.",
      422,
    );
    guard(
      desk.is_complete_set,
      "COMPARISON_GROUP_INCOMPLETE",
      `All comparison group members must be identified and readback-verified (${desk.ready_member_count}/${desk.expected_member_count} ready).`,
      409,
    );
    guard(
      input.size_variance_mode !== "blocked_incomparable",
      "INVALID_REQUEST",
      "Comparable status cannot use size_variance_mode = 'blocked_incomparable'.",
      422,
    );
    guard(
      input.same_lighting && input.same_table_surface && input.same_tape_calibration,
      "INVALID_REQUEST",
      "Comparable status requires confirming identical lighting, inspection surface, and calibrated tape conditions.",
      422,
    );
    if (desk.cross_size_detected) {
      guard(
        input.size_variance_mode === "cross_size_natural_variance_noted" &&
          input.comparability_status === "comparable_with_size_note",
        "COMPARISON_SIZE_VARIANCE_UNNOTED",
        "Samples of different sizes require explicit cross_size_natural_variance_noted and comparable_with_size_note assessment.",
        422,
      );
    }
  } else {
    guard(
      Boolean(input.incomparability_reason?.trim()),
      "INVALID_REQUEST",
      "Provide an objective reason when marking a comparison group incomparable_blocked.",
      422,
    );
  }

  if (input.notes_en) assertAllowedWording(input.notes_en);

  const saved = await one<Record<string, unknown>>(
    db,
    `INSERT INTO comparison_assessments (
       task_id, group_id, org_id, order_id, warehouse_id,
       same_lighting, same_table_surface, same_tape_calibration, same_category_verified,
       size_variance_mode, comparability_status, incomparability_reason,
       member_count_expected, member_count_ready, notes_zh, notes_en, assessed_by
     ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17)
     ON CONFLICT (task_id) DO UPDATE SET
       same_lighting = EXCLUDED.same_lighting,
       same_table_surface = EXCLUDED.same_table_surface,
       same_tape_calibration = EXCLUDED.same_tape_calibration,
       same_category_verified = EXCLUDED.same_category_verified,
       size_variance_mode = EXCLUDED.size_variance_mode,
       comparability_status = EXCLUDED.comparability_status,
       incomparability_reason = EXCLUDED.incomparability_reason,
       member_count_expected = EXCLUDED.member_count_expected,
       member_count_ready = EXCLUDED.member_count_ready,
       notes_zh = EXCLUDED.notes_zh,
       notes_en = EXCLUDED.notes_en,
       assessed_by = EXCLUDED.assessed_by,
       updated_at = now()
     RETURNING *`,
    [
      taskId,
      t.group_id,
      t.org_id,
      t.order_id,
      warehouseId,
      input.same_lighting,
      input.same_table_surface,
      input.same_tape_calibration,
      input.same_category_verified,
      input.size_variance_mode,
      input.comparability_status,
      input.incomparability_reason ?? null,
      desk.expected_member_count,
      desk.ready_member_count,
      input.notes_zh ?? null,
      input.notes_en ?? null,
      actor.id,
    ],
  );

  await audit(db, actor, "comparison_assessment_saved", "comparison_assessments", String(saved.id), {
    task_id: taskId,
    comparability_status: input.comparability_status,
  });

  return saved;
}

export const recordSideBySideEvidenceSchema = z.object({
  media_asset_id: z.string().uuid(),
  member_item_ids: z.array(z.string().uuid()).min(2).max(10),
  check_key: z.string().trim().max(120).nullable().optional(),
  diff_summary_zh: z.string().trim().min(2).max(2000),
  diff_summary_en: z.string().trim().max(2000).nullable().optional(),
  severity: z.enum(["attention", "material_issue", "uncertain"]).default("attention"),
});

export async function recordSideBySideEvidence(
  db: DB,
  actor: Actor,
  taskId: string,
  rawBody: Record<string, unknown>,
) {
  await requireStaffPermission(db, actor, "qc.compare_assess");
  const input = recordSideBySideEvidenceSchema.parse(rawBody);
  const t = await one<{ id: string; group_id: string | null; assignee_id: string | null; org_id: string; order_id: string }>(
    db,
    `SELECT t.id, t.group_id, t.assignee_id, o.org_id, o.id AS order_id
     FROM inspection_tasks t
     JOIN order_lines l ON l.id = t.order_line_id
     JOIN orders o ON o.id = l.order_id
     WHERE t.id = $1 FOR UPDATE OF t`,
    [taskId],
  );
  const warehouseId = await resolveCompareTaskWarehouseId(db, taskId, t.group_id ? String(t.group_id) : null);
  await assertWarehouseAccess(db, actor, warehouseId);
  guard(t.group_id, "NOT_A_GROUP_TASK", "This inspection task is not a comparison or reference group task.", 422);
  guard(
    !t.assignee_id || t.assignee_id === actor.id || actor.roles.includes("super_admin") || actor.roles.includes("warehouse_admin") || actor.roles.includes("reviewer"),
    "TASK_ASSIGNED_TO_OTHER",
    "Only the assigned inspector or reviewing staff can attach comparison evidence.",
    403,
  );

  const mediaCheck = await db.query<{ id: string }>(
    `SELECT id FROM media_assets
     WHERE id = $1 AND status = 'ready'
       AND (task_id = $2 OR (task_id IS NULL AND order_id = $3))`,
    [input.media_asset_id, taskId, t.order_id],
  );
  guard(
    mediaCheck.rowCount === 1,
    "INVALID_EVIDENCE_MEDIA",
    "Side-by-side evidence media must be ready and belong to this task or order.",
    422,
  );

  const uniqueMembers = [...new Set(input.member_item_ids)];
  guard(uniqueMembers.length >= 2, "INVALID_COMPARISON_MEMBERS", "At least two distinct comparison members must be selected.", 422);
  const groupItemRows = (
    await db.query<{ item_id: string }>(
      `SELECT a.item_id FROM group_members gm
       JOIN order_line_item_links a ON a.id = gm.assignment_id AND a.unlinked_at IS NULL
       WHERE gm.group_id = $1 AND a.item_id IS NOT NULL`,
      [t.group_id],
    )
  ).rows;
  const groupItemSet = new Set(groupItemRows.map((r) => r.item_id));
  const refRow = (
    await db.query<{ item_id: string }>(
      `SELECT rs.item_id FROM inspection_groups g
       JOIN reference_samples rs ON rs.id = g.reference_id
       WHERE g.id = $1`,
      [t.group_id],
    )
  ).rows[0];
  if (refRow?.item_id) groupItemSet.add(refRow.item_id);

  for (const mid of uniqueMembers) {
    guard(
      groupItemSet.has(mid),
      "INVALID_COMPARISON_MEMBERS",
      `Warehouse item '${mid}' is not a member of this comparison group.`,
      422,
    );
  }

  if (input.diff_summary_en) assertAllowedWording(input.diff_summary_en);

  const inserted = await one<Record<string, unknown>>(
    db,
    `INSERT INTO comparison_side_by_side_evidence (
       task_id, group_id, org_id, media_asset_id, member_item_ids, check_key,
       diff_summary_zh, diff_summary_en, severity, recorded_by
     ) VALUES ($1, $2, $3, $4, $5::uuid[], $6, $7, $8, $9, $10)
     RETURNING *`,
    [
      taskId,
      t.group_id,
      t.org_id,
      input.media_asset_id,
      uniqueMembers,
      input.check_key ?? null,
      input.diff_summary_zh,
      input.diff_summary_en ?? null,
      input.severity,
      actor.id,
    ],
  );

  await audit(db, actor, "comparison_evidence_recorded", "comparison_side_by_side_evidence", String(inserted.id), {
    task_id: taskId,
    media_asset_id: input.media_asset_id,
    member_item_ids: uniqueMembers,
  });

  return inserted;
}

export const proposeGoldenCandidateSchema = z.object({
  item_id: z.string().uuid(),
  task_id: z.string().uuid().optional(),
  category_slug: z.string().trim().min(2).max(60).optional(),
  measurement_snapshot: z.record(z.string(), z.unknown()).default({}),
  note: z.string().trim().max(1000).optional(),
});

export async function proposeGoldenBenchmarkCandidate(
  db: DB,
  actor: Actor,
  rawBody: Record<string, unknown>,
) {
  await requireStaffPermission(db, actor, "golden.candidate_manage");
  const input = proposeGoldenCandidateSchema.parse(rawBody);

  const item = await one<{
    id: string;
    code: string;
    org_id: string | null;
    identity_state: string;
    custody_state: string;
    label_readback_required: boolean;
    label_readback_verified_at: Date | null;
    actual_attributes: Record<string, unknown> | null;
  }>(
    db,
    `SELECT id, code, org_id, identity_state, custody_state, label_readback_required, label_readback_verified_at, actual_attributes
     FROM warehouse_items WHERE id = $1 FOR UPDATE`,
    [input.item_id],
  );
  const {warehouse_id: warehouseId} = await one<{warehouse_id:string | null}>(
    db, `SELECT ${goldenItemSiteSql} AS warehouse_id FROM warehouse_items w WHERE w.id = $1`, [item.id],
  );
  await requireFacilities(db, actor, warehouseId);
  guard(item.org_id, "UNOWNED_ITEM", "Golden sample candidates must belong to a verified customer organization.", 422);
  guard(
    item.identity_state === "identified" && ["received", "stored"].includes(item.custody_state),
    "INVALID_ITEM_STATE",
    "Item must be identified and currently in warehouse custody.",
    422,
  );
  guard(
    !item.label_readback_required || Boolean(item.label_readback_verified_at),
    "LABEL_READBACK_REQUIRED_BEFORE_INSPECTION",
    "Physical barcode readback verification must complete before proposing a Golden Sample candidate.",
    422,
  );
  await assertItemsOutsideQuarantine(db, [item.id], "ITEM_QUARANTINED");
  await assertItemNotFrozen(db, [item.id]);

  const linkedOrder = (
    await db.query<{ order_id: string; category_slug: string }>(
      `SELECT l.order_id, cat.slug AS category_slug
       FROM order_line_item_links a
       JOIN order_lines l ON l.id = a.order_line_id
       JOIN categories cat ON cat.id = l.category_id
       WHERE a.item_id = $1 AND a.unlinked_at IS NULL
       ORDER BY a.linked_at DESC LIMIT 1`,
      [item.id],
    )
  ).rows[0];

  const categorySlug =
    input.category_slug ||
    (item.actual_attributes && typeof item.actual_attributes.category_slug === "string" ? item.actual_attributes.category_slug : "") ||
    linkedOrder?.category_slug ||
    "apparel";

  const mvRow = (
    await db.query<{ mv: number }>(`SELECT COALESCE(max(version), 0)::int AS mv FROM golden_sample_benchmarks WHERE item_id = $1`, [
      item.id,
    ])
  ).rows[0];
  const nextVersion = Number(mvRow?.mv ?? 0) + 1;

  const snapshot = {
    ...(input.measurement_snapshot ?? {}),
    item_id: item.id,
    item_code: item.code,
    category_slug: categorySlug,
    ...(input.note ? { note: input.note } : {}),
  };
  const specHash = sha256Hex(canonicalJson(snapshot));
  const id = uuid();
  const benchmarkCode = `GSB-${item.code.replace(/[^A-Z0-9]/gi, "").slice(-6).toUpperCase()}-V${nextVersion}-${id.slice(0, 4).toUpperCase()}`;

  const created = await one<Record<string, unknown>>(
    db,
    `INSERT INTO golden_sample_benchmarks (
       id, benchmark_code, org_id, item_id, order_id, task_id, warehouse_id,
       category_slug, version, state, archived_measurement_spec_hash, measurement_snapshot, proposed_by
     ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, 'candidate', $10, $11::jsonb, $12)
     RETURNING *`,
    [
      id,
      benchmarkCode,
      item.org_id,
      item.id,
      linkedOrder?.order_id ?? null,
      input.task_id ?? null,
      warehouseId,
      categorySlug,
      nextVersion,
      specHash,
      JSON.stringify(snapshot),
      actor.id,
    ],
  );

  await audit(db, actor, "golden_candidate_proposed", "golden_sample_benchmarks", id, {
    benchmark_code: benchmarkCode,
    item_id: item.id,
    version: nextVersion,
  });

  return created;
}

export async function approveGoldenBenchmarkCandidate(
  db: DB,
  actor: Actor,
  benchmarkId: string,
  _rawBody: Record<string, unknown>,
) {
  const row = await one<Record<string, any>>(db, `SELECT * FROM golden_sample_benchmarks WHERE id = $1 FOR UPDATE`, [benchmarkId]);
  const warehouseId = await resolveBenchmarkWarehouseId(db, row);
  await requireFacilities(db, actor, warehouseId);

  const scoped = await facilityScope(db, actor);
  const scope: StaffScopeContext = {
    accountStatus: "active",
    allowedWarehouseIds: scoped === null ? "ALL" : scoped,
  };
  // Enforces qc.qa_approve RBAC + strict Separation of Duties (qa_approved_by !== proposed_by)
  const approved = approveCandidateBenchmark(actor, scope, toContract(row));

  const updated = await one<Record<string, unknown>>(
    db,
    `UPDATE golden_sample_benchmarks
     SET state = $2,
         qa_approved_by = $3,
         qa_approved_at = now(),
         updated_at = now()
     WHERE id = $1
     RETURNING *`,
    [benchmarkId, approved.state, approved.qaApprovedBy],
  );

  await audit(db, actor, "golden_candidate_qa_approved", "golden_sample_benchmarks", benchmarkId, {
    benchmark_code: row.benchmark_code,
    qa_approved_by: actor.id,
  });

  return updated;
}

export const sealGoldenBenchmarkSchema = z.object({
  benchmark_id: z.string().uuid(),
  vault_location_id: z.string().uuid(),
  seal_code: z.string().trim().min(3).max(80).optional(),
  seal_photo_media_id: z.string().uuid(),
  note: z.string().trim().max(500).optional(),
});

export async function sealGoldenBenchmarkToVault(
  db: DB,
  actor: Actor,
  rawBody: Record<string, unknown>,
) {
  await requireStaffPermission(db, actor, "golden.vault_seal");
  const input = sealGoldenBenchmarkSchema.parse(rawBody);

  const row = await one<Record<string, any>>(
    db,
    `SELECT * FROM golden_sample_benchmarks WHERE id = $1 FOR UPDATE`,
    [input.benchmark_id],
  );
  const item = await one<{
    id: string;
    code: string;
    org_id: string;
    location_id: string | null;
    measured_weight_g: number | null;
    custody_state: string;
  }>(
    db,
    `SELECT id, code, org_id, location_id, measured_weight_g, custody_state FROM warehouse_items WHERE id = $1 FOR UPDATE`,
    [row.item_id],
  );
  const loc = await one<{
    id: string;
    code: string;
    zone: string;
    active: boolean;
    frozen: boolean;
    capacity: number | null;
    max_weight_g: number | null;
    reserved_units: number;
    warehouse_id: string | null;
  }>(
    db,
    `SELECT id, code, zone, active, frozen, capacity, max_weight_g, reserved_units, warehouse_id FROM storage_locations WHERE id = $1 FOR UPDATE`,
    [input.vault_location_id],
  );

  const itemWh = await resolveBenchmarkWarehouseId(db, row);
  await requireFacilities(db, actor, itemWh, loc.warehouse_id);
  guard(
    !itemWh || !loc.warehouse_id || itemWh === loc.warehouse_id,
    "CROSS_WAREHOUSE_MOVE_FORBIDDEN",
    "Golden sample vault sealing cannot span different physical warehouses.",
    409,
  );
  guard(
    ["received", "stored"].includes(item.custody_state),
    "ITEM_UNAVAILABLE",
    "Golden Sample item must be in warehouse custody (received/stored) before vault sealing.",
    409,
  );
  await assertItemsOutsideQuarantine(db, [item.id], "ITEM_UNAVAILABLE");
  guard(
    loc.active && !loc.frozen && loc.zone === "reference",
    "LOCATION_UNAVAILABLE",
    "Golden sample vault sealing requires an active, unfrozen storage location in the 'reference' zone.",
    422,
  );

  // Validates qa_approved state & QA attribution without ever activating unpaid custody
  const sealedContract = sealApprovedBenchmark(toContract(row));
  await assertItemNotFrozen(db, [item.id]);
  if (item.location_id !== loc.id) {
    await assertLocationSpaceAndWeight(db, loc, item.id, item.measured_weight_g ?? 0, { checkCapacity: true });
  }

  const mediaCheck = await db.query<{ id: string }>(
    `SELECT id FROM media_assets
     WHERE id = $1 AND status = 'ready'
       AND (
         item_id = $2
         OR (task_id IS NULL AND order_id IS NOT NULL AND order_id = $3)
         OR (task_id IS NULL AND order_id IS NULL AND org_id = $4)
       )`,
    [input.seal_photo_media_id, item.id, row.order_id ?? null, row.org_id],
  );
  guard(
    mediaCheck.rowCount === 1,
    "INVALID_EVIDENCE_MEDIA",
    "Vault seal photo must be ready and belong to this Golden Sample item, order, or organization.",
    422,
  );

  const sealCode =
    input.seal_code?.trim() ||
    `GS-${new Date().toISOString().slice(0, 10).replace(/-/g, "")}-${item.code.replace(/[^A-Z0-9]/gi, "").slice(-6).toUpperCase()}-${uuid().slice(0, 4).toUpperCase()}`;

  if (item.location_id !== loc.id) {
    await db.query(
      `UPDATE warehouse_items SET location_id = $2, custody_state = 'stored', revision = revision + 1 WHERE id = $1`,
      [item.id, loc.id],
    );
    await db.query(
      `INSERT INTO storage_events (item_id, from_location_id, to_location_id, action, operator_id)
       VALUES ($1, $2, $3, 'seal_golden_sample', $4)`,
      [item.id, item.location_id, loc.id, actor.id],
    );
  }

  const updated = await one<Record<string, unknown>>(
    db,
    `UPDATE golden_sample_benchmarks
     SET state = $2,
         vault_location_id = $3,
         warehouse_id = COALESCE(warehouse_id, $4),
         seal_code = $5,
         seal_photo_media_id = $6,
         sealed_by = $7,
         sealed_at = now(),
         custody_receivable_settled = false,
         updated_at = now()
     WHERE id = $1
     RETURNING *`,
    [row.id, sealedContract.state, loc.id, loc.warehouse_id, sealCode, input.seal_photo_media_id, actor.id],
  );

  await syncReferenceSampleFromBenchmark(db, String(row.id));

  await audit(db, actor, "golden_benchmark_sealed", "golden_sample_benchmarks", String(row.id), {
    benchmark_code: row.benchmark_code,
    seal_code: sealCode,
    vault_location_code: loc.code,
    state: "sealed",
    custody_receivable_settled: false,
  });

  return updated;
}

export const calloutGoldenSchema = z.object({
  task_id: z.string().uuid(),
  note: z.string().trim().max(500).optional(),
});

export async function calloutGoldenBenchmarkForTask(
  db: DB,
  actor: Actor,
  benchmarkId: string,
  rawBody: Record<string, unknown>,
) {
  await requireStaffPermission(db, actor, "golden.callout_manage");
  const input = calloutGoldenSchema.parse(rawBody);

  const row = await one<Record<string, any>>(
    db,
    `SELECT * FROM golden_sample_benchmarks WHERE id = $1 FOR UPDATE`,
    [benchmarkId],
  );
  const warehouseId = await resolveBenchmarkWarehouseId(db, row);
  await requireFacilities(db, actor, warehouseId);

  const taskRow = await one<{ id: string; state: string; org_id: string; category_slug: string }>(
    db,
    `SELECT t.id, t.state, o.org_id, cat.slug AS category_slug
     FROM inspection_tasks t
     JOIN order_lines l ON l.id = t.order_line_id
     JOIN categories cat ON cat.id = l.category_id
     JOIN orders o ON o.id = l.order_id
     WHERE t.id = $1`,
    [input.task_id],
  );
  guard(taskRow.state !== "VOID", "INVALID_TASK_STATE", "Cannot call out a benchmark to a VOID inspection task.", 422);

  if (row.state === "frozen" && String(row.frozen_reason ?? "").startsWith("report_correction:")) {
    throw new Problem(
      "BENCHMARK_FROZEN_BY_CORRECTION",
      "Golden sample benchmark is frozen pending post-publish report correction review.",
      409,
    );
  }

  // Uses canonical contract gate (blocks candidate/qa_approved/sealed/unpaid/frozen/expired/cross-org/cross-category)
  assertBenchmarkCallableForMatching(toContract(row), taskRow.org_id, taskRow.category_slug);

  guard(
    !row.active_callout_task_id,
    "BENCHMARK_IN_USE",
    "Golden sample benchmark is currently checked out to another active task and must be resealed first.",
    409,
  );

  const updated = await one<Record<string, unknown>>(
    db,
    `UPDATE golden_sample_benchmarks
     SET active_callout_task_id = $2,
         active_callout_at = now(),
         usage_count = usage_count + 1,
         updated_at = now()
     WHERE id = $1
     RETURNING *`,
    [benchmarkId, input.task_id],
  );

  await db.query(
    `INSERT INTO golden_sample_callout_events (
       benchmark_id, org_id, warehouse_id, task_id, event_type,
       seal_code_before, vault_location_id, note, actor_id
     ) VALUES ($1, $2, $3, $4, 'callout_checked_out', $5, $6, $7, $8)`,
    [
      benchmarkId,
      row.org_id,
      warehouseId,
      input.task_id,
      row.seal_code ?? null,
      row.vault_location_id ?? null,
      input.note ?? "Checked out from golden vault for comparison matching.",
      actor.id,
    ],
  );

  await audit(db, actor, "golden_benchmark_callout", "golden_sample_benchmarks", benchmarkId, {
    task_id: input.task_id,
    seal_code: row.seal_code,
  });

  return updated;
}

export const resealGoldenSchema = z.object({
  reseal_code: z.string().trim().min(3).max(80),
  evidence_media_id: z.string().uuid().optional(),
  note: z.string().trim().max(500).optional(),
});

export async function resealGoldenBenchmarkToVault(
  db: DB,
  actor: Actor,
  benchmarkId: string,
  rawBody: Record<string, unknown>,
) {
  await requireStaffPermission(db, actor, "golden.callout_manage");
  const input = resealGoldenSchema.parse(rawBody);

  const row = await one<Record<string, any>>(
    db,
    `SELECT * FROM golden_sample_benchmarks WHERE id = $1 FOR UPDATE`,
    [benchmarkId],
  );
  const warehouseId = await resolveBenchmarkWarehouseId(db, row);
  await requireFacilities(db, actor, warehouseId);
  guard(row.active_callout_task_id, "BENCHMARK_NOT_CHECKED_OUT", "This benchmark is not currently checked out for callout.", 409);
  guard(
    input.reseal_code !== row.seal_code,
    "INVALID_REQUEST",
    "Resealing to the golden vault requires recording the new tamper-evident seal code.",
    422,
  );

  if (input.evidence_media_id) {
    const mediaCheck = await db.query<{ id: string }>(
      `SELECT id FROM media_assets
       WHERE id = $1 AND status = 'ready'
         AND (
           item_id = $2
           OR task_id = $3
           OR (task_id IS NULL AND order_id IS NULL AND org_id = $4)
         )`,
      [input.evidence_media_id, row.item_id, row.active_callout_task_id, row.org_id],
    );
    guard(
      mediaCheck.rowCount === 1,
      "INVALID_EVIDENCE_MEDIA",
      "Reseal evidence photo must be ready and belong to this benchmark item, callout task, or organization.",
      422,
    );
  }

  const prevTaskId = String(row.active_callout_task_id);
  const prevSealCode = row.seal_code ? String(row.seal_code) : null;

  if (row.vault_location_id) {
    const item = await one<{ id: string; location_id: string | null }>(
      db,
      `SELECT id, location_id FROM warehouse_items WHERE id = $1 FOR UPDATE`,
      [row.item_id],
    );
    if (item.location_id !== row.vault_location_id) {
      await db.query(`UPDATE warehouse_items SET location_id = $2, custody_state = 'stored' WHERE id = $1`, [
        item.id,
        row.vault_location_id,
      ]);
      await db.query(
        `INSERT INTO storage_events (item_id, from_location_id, to_location_id, action, operator_id)
         VALUES ($1, $2, $3, 'reseal_golden_sample', $4)`,
        [item.id, item.location_id, row.vault_location_id, actor.id],
      );
    }
  }

  const updated = await one<Record<string, unknown>>(
    db,
    `UPDATE golden_sample_benchmarks
     SET seal_code = $2,
         active_callout_task_id = NULL,
         active_callout_at = NULL,
         updated_at = now()
     WHERE id = $1
     RETURNING *`,
    [benchmarkId, input.reseal_code, ],
  );

  await db.query(
    `INSERT INTO golden_sample_callout_events (
       benchmark_id, org_id, warehouse_id, task_id, event_type,
       seal_code_before, seal_code_after, vault_location_id, evidence_media_id, note, actor_id
     ) VALUES ($1, $2, $3, $4, 'resealed_to_vault', $5, $6, $7, $8, $9, $10)`,
    [
      benchmarkId,
      row.org_id,
      warehouseId,
      prevTaskId,
      prevSealCode,
      input.reseal_code,
      row.vault_location_id ?? null,
      input.evidence_media_id ?? null,
      input.note ?? "Resealed back into golden sample vault.",
      actor.id,
    ],
  );

  await audit(db, actor, "golden_benchmark_resealed", "golden_sample_benchmarks", benchmarkId, {
    seal_code_before: prevSealCode,
    seal_code_after: input.reseal_code,
    callout_task_id: prevTaskId,
  });

  return updated;
}

export async function getPutawayWorkbenchContext(db: DB, actor: Actor, warehouseId?: string) {
  role(actor, "receiver", "inspector", "warehouse_admin", "super_admin");
  if (warehouseId) await assertWarehouseAccess(db, actor, warehouseId);
  const scopedWh = await resolveScopedWarehouses(db, actor);

  const locations = (
    await db.query<Record<string, unknown>>(
      `SELECT l.id, l.code, l.zone, l.active, l.frozen, l.capacity, l.max_weight_g, l.reserved_units, l.warehouse_id,
              wh.warehouse_code, wh.name_zh AS warehouse_name_zh,
              (SELECT count(*)::int FROM warehouse_items w WHERE w.location_id = l.id AND w.custody_state IN ('received','stored')) AS occupied_units,
              (SELECT COALESCE(sum(w.measured_weight_g), 0)::int FROM warehouse_items w WHERE w.location_id = l.id AND w.custody_state IN ('received','stored')) AS current_weight_g
       FROM storage_locations l
       LEFT JOIN warehouses wh ON wh.id = l.warehouse_id
       WHERE ($1::uuid IS NULL OR l.warehouse_id = $1::uuid)
         AND ($2::uuid[] IS NULL OR l.warehouse_id IS NULL OR l.warehouse_id = ANY($2::uuid[]))
       ORDER BY l.zone, l.code`,
      [warehouseId ?? null, scopedWh],
    )
  ).rows;

  const containers = (
    await db.query<Record<string, unknown>>(
      `SELECT id, warehouse_id, container_code, container_type, location_id, capacity_units, occupied_units, status
       FROM warehouse_containers
       WHERE status = 'active'
         AND ($1::uuid IS NULL OR warehouse_id = $1::uuid)
         AND ($2::uuid[] IS NULL OR warehouse_id = ANY($2::uuid[]))
       ORDER BY container_code`,
      [warehouseId ?? null, scopedWh],
    )
  ).rows;

  const stocktakes = (
    await db.query<Record<string, unknown>>(
      `SELECT s.id, s.state, COALESCE(s.scope->>'zone', 'all') AS zone, s.snapshot_at AS created_at,
              s.scope,
              count(si.id)::int AS item_count,
              count(*) FILTER (WHERE si.state = 'investigating')::int AS investigating_count
       FROM stocktakes s
       LEFT JOIN stocktake_items si ON si.stocktake_id = s.id
       WHERE s.state IN ('in_progress', 'submitted')
         AND ($1::text IS NULL OR s.scope->>'warehouse_id' IS NULL OR s.scope->>'warehouse_id' = $1)
         AND ($2::text[] IS NULL OR s.scope->>'warehouse_id' IS NULL OR (s.scope->>'warehouse_id') = ANY($2::text[]))
       GROUP BY s.id
       ORDER BY s.snapshot_at DESC
       LIMIT 20`,
      [warehouseId ?? null, scopedWh ? scopedWh.map(String) : null],
    )
  ).rows;

  const recentMoves = (
    await db.query<Record<string, unknown>>(
      `SELECT e.id, e.action, e.created_at, w.code AS item_code,
              fl.code AS from_location_code, tl.code AS to_location_code,
              u.display_name AS operator_name
       FROM storage_events e
       JOIN warehouse_items w ON w.id = e.item_id
       LEFT JOIN storage_locations fl ON fl.id = e.from_location_id
       LEFT JOIN storage_locations tl ON tl.id = e.to_location_id
       LEFT JOIN users u ON u.id = e.operator_id
       WHERE ($1::uuid[] IS NULL OR COALESCE(tl.warehouse_id, fl.warehouse_id) IS NULL OR COALESCE(tl.warehouse_id, fl.warehouse_id) = ANY($1::uuid[]))
       ORDER BY e.created_at DESC, e.id DESC
       LIMIT 30`,
      [scopedWh],
    )
  ).rows;

  const goldenBenchmarks = (
    await db.query<Record<string, unknown>>(
      `SELECT b.id, b.benchmark_code, b.state, b.seal_code, b.warehouse_id, b.vault_location_id,
              w.code AS item_code, sl.code AS vault_location_code
       FROM golden_sample_benchmarks b
       JOIN warehouse_items w ON w.id = b.item_id
       LEFT JOIN storage_locations sl ON sl.id = b.vault_location_id
       WHERE ($1::text[] IS NULL OR ${goldenBenchmarkSiteSql}::text = ANY($1))
         AND ($2::uuid IS NULL OR ${goldenBenchmarkSiteSql} = $2)
       ORDER BY b.created_at DESC
       LIMIT 40`,
      [await facilityScope(db, actor), warehouseId ?? null],
    )
  ).rows;

  return {
    locations,
    containers,
    stocktakes,
    recent_moves: recentMoves,
    golden_benchmarks: goldenBenchmarks,
  };
}

export const executePutawayMoveSchema = z
  .object({
    item_id: z.string().uuid().optional(),
    item_code: z.string().trim().min(2).max(80).optional(),
    location_id: z.string().uuid().optional(),
    location_code: z.string().trim().min(1).max(80).optional(),
    container_id: z.string().uuid().nullable().optional(),
    reservation_id: z.string().uuid().optional(),
    weight_g: z.number().int().min(1).max(500000).optional(),
    action_label: z.enum(["putaway", "move"]).default("putaway"),
  })
  .refine((v) => Boolean(v.item_id || v.item_code), "item_id or item_code is required.")
  .refine((v) => Boolean(v.location_id || v.location_code), "location_id or location_code is required.");

export async function executePutawayMove(
  db: DB,
  actor: Actor,
  rawBody: Record<string, unknown>,
) {
  await requireStaffPermission(db, actor, "warehouse.move");
  const input = executePutawayMoveSchema.parse(rawBody);

  const item = await one<{
    id: string;
    code: string;
    org_id: string | null;
    location_id: string | null;
    container_id: string | null;
    measured_weight_g: number | null;
    custody_state: string;
    identity_state: string;
    condition_state: string;
  }>(
    db,
    input.item_id
      ? `SELECT id, code, org_id, location_id, container_id, measured_weight_g, custody_state, identity_state, condition_state FROM warehouse_items WHERE id = $1 FOR UPDATE`
      : `SELECT id, code, org_id, location_id, container_id, measured_weight_g, custody_state, identity_state, condition_state FROM warehouse_items WHERE upper(code) = $1 FOR UPDATE`,
    [input.item_id ? input.item_id : input.item_code!.toUpperCase()],
  );
  const loc = await one<{
    id: string;
    code: string;
    zone: string;
    active: boolean;
    frozen: boolean;
    capacity: number | null;
    max_weight_g: number | null;
    reserved_units: number;
    warehouse_id: string | null;
  }>(
    db,
    input.location_id
      ? `SELECT id, code, zone, active, frozen, capacity, max_weight_g, reserved_units, warehouse_id FROM storage_locations WHERE id = $1 FOR UPDATE`
      : `SELECT id, code, zone, active, frozen, capacity, max_weight_g, reserved_units, warehouse_id FROM storage_locations WHERE upper(code) = $1 FOR UPDATE`,
    [input.location_id ? input.location_id : input.location_code!.toUpperCase()],
  );

  const itemWh = await resolveItemWarehouseId(db, item.id);
  await assertWarehouseAccess(db, actor, itemWh);
  await assertWarehouseAccess(db, actor, loc.warehouse_id);
  guard(
    !itemWh || !loc.warehouse_id || itemWh === loc.warehouse_id,
    "CROSS_WAREHOUSE_MOVE_FORBIDDEN",
    "Items cannot be put away directly across separate physical warehouses; use transfer workflows.",
    409,
  );

  guard(
    ["received", "stored"].includes(item.custody_state),
    "ITEM_UNAVAILABLE",
    "Only items currently in warehouse custody (received/stored) can be put away or moved.",
    409,
  );
  await assertItemNotFrozen(db, [item.id]);
  guard(loc.active && !loc.frozen, "LOCATION_UNAVAILABLE", `Storage location '${loc.code}' is disabled or frozen.`, 409);

  await assertZonePurpose(db, loc.id, {
    hasOwner: Boolean(item.org_id),
    quarantined: item.identity_state === "quarantined" || item.condition_state === "restricted",
    allowReferenceZone: true,
  });

  const benchmarkRows = (
    await db.query<{ state: string }>(
      `SELECT state FROM golden_sample_benchmarks WHERE item_id = $1 AND state IN ('qa_approved','sealed','active')
       UNION ALL
       SELECT state FROM reference_samples WHERE item_id = $1 AND state IN ('active','pending_safe_storage')`,
      [item.id],
    )
  ).rows;
  if (loc.zone === "reference") {
    guard(
      benchmarkRows.length > 0,
      "GOLDEN_VAULT_REQUIRES_BENCHMARK",
      "Only QA-approved or sealed Golden Sample items may be stored in a 'reference' zone location.",
      422,
    );
  } else if (benchmarkRows.some((b) => b.state === "sealed" || b.state === "active")) {
    guard(
      false,
      "ITEM_UNAVAILABLE",
      "Sealed or active Golden Sample items cannot be moved out of the 'reference' vault onto regular shelves.",
      409,
    );
  }

  // Idempotent repeat scan check (no double events or double capacity debit)
  const targetContainerId = input.container_id !== undefined ? input.container_id : item.container_id;
  if (item.location_id === loc.id && targetContainerId === item.container_id && input.weight_g === undefined) {
    return {
      ok: true,
      idempotent: true,
      item_id: item.id,
      item_code: item.code,
      location_id: loc.id,
      location_code: loc.code,
      container_id: item.container_id,
    };
  }

  // Lock & validate optional reservation (each physical unit move consumes 1 reserved unit)
  let reservationConsumed = false;
  let reservationQty = 0;
  if (input.reservation_id) {
    guard(
      item.location_id !== loc.id,
      "RESERVATION_INVALID",
      "Cannot consume a storage reservation when the item is already at the target location.",
      409,
    );
    const resRow = await one<{ id: string; location_id: string; status: string; quantity: number; expired: boolean }>(
      db,
      `SELECT id, location_id, status, quantity, (expires_at IS NOT NULL AND expires_at <= now()) AS expired
       FROM location_reservations WHERE id = $1 FOR UPDATE`,
      [input.reservation_id],
    );
    guard(
      resRow.location_id === loc.id && resRow.status === "active" && !resRow.expired && Number(resRow.quantity) > 0,
      "RESERVATION_INVALID",
      "Location reservation is inactive, expired, depleted, or targets a different location.",
      409,
    );
    reservationConsumed = true;
    reservationQty = Number(resRow.quantity);
  }

  // Bin unit capacity, reservation & physical weight conservation check (WH-03)
  const effectiveWeightG = input.weight_g ?? item.measured_weight_g ?? 0;
  await assertLocationSpaceAndWeight(db, loc, item.id, effectiveWeightG, {
    checkCapacity: item.location_id !== loc.id,
    reservationUnitsConsumed: reservationConsumed ? 1 : 0,
  });

  // Container capacity & warehouse conservation check
  if (targetContainerId !== item.container_id) {
    if (targetContainerId) {
      const cont = await one<{ id: string; warehouse_id: string; capacity_units: number; occupied_units: number; status: string }>(
        db,
        `SELECT id, warehouse_id, capacity_units, occupied_units, status FROM warehouse_containers WHERE id = $1 FOR UPDATE`,
        [targetContainerId],
      );
      guard(cont.status === "active", "CONTAINER_INACTIVE", "Target container is not active.", 409);
      guard(
        !loc.warehouse_id || cont.warehouse_id === loc.warehouse_id,
        "CROSS_WAREHOUSE_MOVE_FORBIDDEN",
        "Container belongs to a different warehouse than the target storage location.",
        409,
      );
      guard(
        cont.occupied_units + 1 <= cont.capacity_units,
        "CONTAINER_CAPACITY_EXCEEDED",
        `Container is full (${cont.occupied_units}/${cont.capacity_units}).`,
        409,
      );
      await db.query(
        `UPDATE warehouse_containers SET occupied_units = occupied_units + 1, location_id = $2, updated_at = now() WHERE id = $1`,
        [cont.id, loc.id],
      );
    }
    if (item.container_id) {
      await db.query(
        `UPDATE warehouse_containers SET occupied_units = GREATEST(0, occupied_units - 1), updated_at = now() WHERE id = $1`,
        [item.container_id],
      );
    }
  }

  if (reservationConsumed && input.reservation_id) {
    if (reservationQty <= 1) {
      await db.query(
        `UPDATE location_reservations SET status = 'consumed', released_at = now() WHERE id = $1`,
        [input.reservation_id],
      );
    } else {
      await db.query(
        `UPDATE location_reservations SET quantity = quantity - 1 WHERE id = $1`,
        [input.reservation_id],
      );
    }
    await db.query(
      `UPDATE storage_locations SET reserved_units = GREATEST(0, reserved_units - 1) WHERE id = $1`,
      [loc.id],
    );
  }

  await db.query(
    `UPDATE warehouse_items
     SET location_id = $2,
         container_id = $3,
         measured_weight_g = COALESCE($4, measured_weight_g),
         custody_state = CASE WHEN custody_state = 'received' THEN 'stored' ELSE custody_state END,
         revision = revision + 1
     WHERE id = $1`,
    [item.id, loc.id, targetContainerId ?? null, input.weight_g ?? null],
  );

  if (item.location_id !== loc.id) {
    await db.query(
      `INSERT INTO storage_events (item_id, from_location_id, to_location_id, action, operator_id)
       VALUES ($1, $2, $3, $4, $5)`,
      [item.id, item.location_id, loc.id, input.action_label, actor.id],
    );
  }

  await audit(db, actor, "putaway_move", "warehouse_items", item.id, {
    item_code: item.code,
    from_location_id: item.location_id,
    to_location_id: loc.id,
    to_location_code: loc.code,
    container_id: targetContainerId ?? null,
    reservation_consumed: reservationConsumed,
    weight_g: effectiveWeightG || null,
  });

  return {
    ok: true,
    idempotent: false,
    item_id: item.id,
    item_code: item.code,
    from_location_id: item.location_id,
    location_id: loc.id,
    location_code: loc.code,
    container_id: targetContainerId ?? null,
    measured_weight_g: effectiveWeightG || null,
  };
}
