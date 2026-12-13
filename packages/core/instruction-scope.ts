import type { DB } from "../db";

export interface InstructionScope {
  target_scope_type: string;
  service_group_id?: string | null;
  order_line_id?: string | null;
  expected_item_id?: string | null;
  target_sku_ref?: string | null;
  target_module_code?: string | null;
}

// A deleted FK (ON DELETE SET NULL) must never turn a narrow request into
// permission for the whole order. Reject conflicting selectors rather than
// silently discarding the more restrictive one.
export function hasInstructionTarget(scope: InstructionScope): boolean {
  if (scope.target_scope_type !== "module" && scope.target_module_code) return false;
  if (scope.target_scope_type !== "expected_item" && scope.expected_item_id) return false;
  switch (scope.target_scope_type) {
    case "order": return !scope.order_line_id && !scope.service_group_id;
    case "service_group": return !!scope.service_group_id;
    case "expected_item": return !!scope.expected_item_id;
    case "order_line":
    case "comparison_group": return !!scope.order_line_id;
    case "module": return !!scope.order_line_id && !!scope.target_module_code?.trim();
    default: return false;
  }
}

export function instructionModules(attributes: Record<string, unknown> | null | undefined): string[] {
  const coverages = attributes?.module_coverages;
  if (!Array.isArray(coverages)) return [];
  return [...new Set<string>(coverages.flatMap((entry) =>
    typeof entry?.module_code === "string" && entry.module_code.trim() && Number(entry.coverage_qty) > 0
      ? [entry.module_code.trim()] : []))];
}

export interface ScopedTaskCandidate {
  order_id: string;
  task_id: string;
  can_add_checks: boolean;
  state: string;
  revision: number;
  order_line_id: string;
  group_id: string | null;
  assignee_id: string | null;
  template_version_id: string;
  measurement_template_version_id: string | null;
  instruction_generation: number;
  applied_measurement_spec_version_id: string | null;
  active_instruction_ids: string[];
  compiled_modules: string[];
  compiled_batch_id: string | null;
  batch_sla_due_at: string | null;
  batch_sla_unverified: boolean;
  line_service_group_id: string | null;
  expected_item_id: string | null;
  item_id: string | null;
  item_code: string | null;
  item_service_group_id: string | null;
  batch_service_group_id: string | null;
  actual_sku_code: string | null;
  declared_sku_code: string | null;
  warehouse_id: string | null;
  member_expected_item_ids: string[];
  member_sku_codes: string[];
  member_warehouse_ids: string[];
}

function normSku(v: string | null | undefined): string {
  return String(v ?? "")
    .trim()
    .toUpperCase();
}

export function taskMatchesInstructionScope(task: ScopedTaskCandidate, scope: InstructionScope): boolean {
  if (!hasInstructionTarget(scope)) return false;
  if (scope.order_line_id && task.order_line_id !== scope.order_line_id) return false;
  if (scope.service_group_id) {
    const groups = [task.line_service_group_id, task.item_service_group_id, task.batch_service_group_id]
      .filter(Boolean);
    if (!groups.length || groups.some((id) => id !== scope.service_group_id)) return false;
  }
  if (scope.target_scope_type === "comparison_group" && !task.group_id) return false;
  if (scope.target_scope_type === "expected_item" && task.expected_item_id !== scope.expected_item_id &&
      !task.member_expected_item_ids.includes(scope.expected_item_id!)) return false;
  if (scope.target_scope_type === "module" && !task.compiled_modules.includes(scope.target_module_code!.trim())) return false;
  const sku = normSku(scope.target_sku_ref);
  return !sku || [task.actual_sku_code, task.declared_sku_code, ...task.member_sku_codes].some(code => normSku(code) === sku);
}

export async function loadScopedOrderTasks(
  db: DB,
  orderId: string | string[],
  forUpdate = false,
  taskId?: string,
): Promise<ScopedTaskCandidate[]> {
  const lockSql = forUpdate ? " FOR UPDATE OF t" : "";
  const rows = (
    await db.query<Record<string, any>>(
      `SELECT ol.order_id, t.id AS task_id,
              (ei.in_scope AND t.carton_package_id IS NULL AND t.reinspection_case_id IS NULL AND
               olil.order_line_id=ol.id AND ei.order_line_id=ol.id AND olil.org_id=ol.org_id AND w.org_id=ol.org_id) can_add_checks,
              t.state,
              t.revision,
              t.order_line_id,
              t.group_id,
              t.assignee_id,
              t.template_version_id,
              t.measurement_template_version_id,
              t.instruction_generation,
              t.applied_measurement_spec_version_id,
              t.active_instruction_ids,
              t.compiled_modules,
              t.compiled_batch_id,
              case when t.compiled_batch_id is not null and cb.batch_sla_days is null
                then coalesce(t.batch_sla_due_at,cb.batch_sla_due_at) else t.batch_sla_due_at end AS batch_sla_due_at,
              (t.compiled_batch_id is not null and cb.batch_sla_days is null) AS batch_sla_unverified,
              ol.options->>'service_group_id' AS line_service_group_id,
              olil.expected_item_id,
              w.id AS item_id,
              w.code AS item_code,
              w.service_group_id AS item_service_group_id,
              cb.service_group_id AS batch_service_group_id,
              w.actual_attributes->>'sku_code' AS actual_sku_code,
              ei.declared_fields->>'sku_code' AS declared_sku_code,
              COALESCE(cb.warehouse_id, pkg.warehouse_id, sl.warehouse_id) AS warehouse_id
       FROM inspection_tasks t
       JOIN order_lines ol ON ol.id = t.order_line_id
       LEFT JOIN compiled_task_batches cb ON cb.id = t.compiled_batch_id AND cb.org_id=ol.org_id
       LEFT JOIN order_line_item_links olil ON olil.id = t.assignment_id AND olil.unlinked_at IS NULL
       LEFT JOIN warehouse_items w ON w.id = olil.item_id
       LEFT JOIN packages pkg ON pkg.id = w.package_id
       LEFT JOIN storage_locations sl ON sl.id = w.location_id
       LEFT JOIN expected_items ei ON ei.id = olil.expected_item_id
       WHERE ol.order_id = ANY($1::uuid[])
         AND t.state <> 'VOID' AND ($2::uuid IS NULL OR t.id = $2)
       ORDER BY t.id ASC${lockSql}`,
      [Array.isArray(orderId) ? orderId : [orderId], taskId ?? null],
    )
  ).rows;

  const groupIds = [
    ...new Set(rows.map((r) => r.group_id).filter((g): g is string => typeof g === "string")),
  ];
  const memberInfoByGroup = new Map<
    string,
    { expectedIds: string[]; skus: string[]; warehouseIds: string[] }
  >();
  if (groupIds.length > 0) {
    const memberRows = (
      await db.query<Record<string, any>>(
        `SELECT gm.group_id,
                gl.expected_item_id,
                gw.actual_attributes->>'sku_code' AS actual_sku_code,
                ge.declared_fields->>'sku_code' AS declared_sku_code,
                COALESCE(gp.warehouse_id, gsl.warehouse_id) AS warehouse_id
         FROM group_members gm
         JOIN order_line_item_links gl ON gl.id = gm.assignment_id AND gl.unlinked_at IS NULL
         LEFT JOIN warehouse_items gw ON gw.id = gl.item_id
         LEFT JOIN packages gp ON gp.id = gw.package_id
         LEFT JOIN storage_locations gsl ON gsl.id = gw.location_id
         LEFT JOIN expected_items ge ON ge.id = gl.expected_item_id
         WHERE gm.group_id = ANY($1::uuid[])`,
        [groupIds],
      )
    ).rows;
    for (const mr of memberRows) {
      const gid = String(mr.group_id);
      const entry = memberInfoByGroup.get(gid) ?? {
        expectedIds: [],
        skus: [],
        warehouseIds: [],
      };
      if (mr.expected_item_id) entry.expectedIds.push(String(mr.expected_item_id));
      if (mr.actual_sku_code) entry.skus.push(String(mr.actual_sku_code));
      if (mr.declared_sku_code) entry.skus.push(String(mr.declared_sku_code));
      if (mr.warehouse_id) entry.warehouseIds.push(String(mr.warehouse_id));
      memberInfoByGroup.set(gid, entry);
    }
  }

  return rows.map((r) => {
    const mInfo = r.group_id ? memberInfoByGroup.get(String(r.group_id)) : undefined;
    return {
      order_id: String(r.order_id),
      task_id: String(r.task_id),
      can_add_checks: r.can_add_checks===true,
      state: String(r.state),
      revision: Number(r.revision),
      order_line_id: String(r.order_line_id),
      group_id: r.group_id ? String(r.group_id) : null,
      assignee_id: r.assignee_id ? String(r.assignee_id) : null,
      template_version_id: String(r.template_version_id),
      measurement_template_version_id: r.measurement_template_version_id
        ? String(r.measurement_template_version_id)
        : null,
      instruction_generation: Number(r.instruction_generation ?? 0),
      applied_measurement_spec_version_id: r.applied_measurement_spec_version_id
        ? String(r.applied_measurement_spec_version_id)
        : null,
      active_instruction_ids: Array.isArray(r.active_instruction_ids)
        ? r.active_instruction_ids.map(String)
        : [],
      compiled_modules: Array.isArray(r.compiled_modules) ? r.compiled_modules.map(String) : [],
      compiled_batch_id: r.compiled_batch_id ? String(r.compiled_batch_id) : null,
      batch_sla_unverified: Boolean(r.batch_sla_unverified),
      batch_sla_due_at:
        r.batch_sla_due_at instanceof Date
          ? r.batch_sla_due_at.toISOString()
          : r.batch_sla_due_at
            ? String(r.batch_sla_due_at)
            : null,
      line_service_group_id: r.line_service_group_id ? String(r.line_service_group_id) : null,
      expected_item_id: r.expected_item_id ? String(r.expected_item_id) : null,
      item_id: r.item_id ? String(r.item_id) : null,
      item_code: r.item_code ? String(r.item_code) : null,
      item_service_group_id: r.item_service_group_id ? String(r.item_service_group_id) : null,
      batch_service_group_id: r.batch_service_group_id ? String(r.batch_service_group_id) : null,
      actual_sku_code: r.actual_sku_code ? String(r.actual_sku_code) : null,
      declared_sku_code: r.declared_sku_code ? String(r.declared_sku_code) : null,
      warehouse_id: r.warehouse_id ? String(r.warehouse_id) : null,
      member_expected_item_ids: mInfo?.expectedIds ?? [],
      member_sku_codes: mInfo?.skus ?? [],
      member_warehouse_ids: mInfo?.warehouseIds ?? [],
    };
  });
}

// The chart row is immutable. Resolve its owning order from the converted
// cart only when all explicit links agree, never from an order's SKU or org.
export function sizeChartOrderSql(orderParam: string) {
  return `((s.order_id = ${orderParam} and s.service_group_id is null)
    or ((s.order_id is null or s.order_id = ${orderParam}) and exists (
      select 1 from commerce_service_groups g
      join orders o on o.id=g.converted_order_id and o.org_id=g.org_id and o.commerce_cart_id=g.cart_id
      where g.id=s.service_group_id and g.org_id=s.org_id and o.id=${orderParam}
        and exists(select 1 from order_lines l where l.org_id=o.org_id and l.order_id=o.id
          and l.options->>'service_group_id'=g.id::text)
    )))`;
}

type SpecRow = Record<string, unknown>;
const pointName = (r: SpecRow) => String(r.point_code ?? r.pom_code ?? r.label_en ?? r.label ?? r.name ?? "").trim();
const pointKey = (r: SpecRow) => JSON.stringify([
  pointName(r), String(r.sku_ref ?? "").trim(), String(r.size_label ?? "").trim(), r.item_index ?? null,
]);

function pointValues(row: SpecRow) {
  // Row numbering and OCR metadata are not execution criteria.
  const metadata = new Set(["row_id", "confidence", "human_verified", "semantic_conflict_flag", "low_confidence_flag", "conflict_reason"]);
  return JSON.stringify(Object.entries(row).filter(([key]) => !metadata.has(key)).sort(([a], [b]) => a.localeCompare(b)));
}

export function measurementPointChanges(previous: SpecRow[], next: SpecRow[]) {
  const changes: SpecRow[] = [];
  const remaining = new Map<string, SpecRow[]>();
  for (const row of previous) {
    const key = pointKey(row);
    const bucket = remaining.get(key) ?? [];
    bucket.push(row);
    remaining.set(key, bucket);
  }
  for (const row of next) {
    const prior = remaining.get(pointKey(row))?.shift();
    const point = pointName(row);
    if (!prior) changes.push({ point, change: "added", next: row });
    else if (pointValues(prior) !== pointValues(row)) changes.push({ point, change: "modified", previous: prior, next: row });
  }
  for (const bucket of remaining.values()) {
    for (const row of bucket) changes.push({ point: pointName(row), change: "removed", previous: row });
  }
  return changes;
}
