import { z } from "zod";
import type { DB } from "../db";
import { verifySemanticFactIntegrity } from "./ai-semantic-guard";
import { audit, code, guard, lock, one, Problem, uuid, type Actor } from "./common";
import { resolveRecipientLocale } from "./communications";
import { assertWarehouseAccess } from "./label-templates";
import { businessDeadline } from "./orders";
import {
  appendInstructionVersion,
  detectOrderInstructionExecutionStage,
  INSTRUCTION_TARGET_SCOPES,
  isHighRiskInstruction,
  validateOwnedAttachments,
  validateScopeTargetsAndComputeSpecDiff,
  type InstructionTargetScope,
} from "./order-instructions";
import { requireStaffPermission } from "./rbac-admin";
import { resolveCalendarParams } from "./sampling-compiler";

const uuidSchema = z.string().uuid();

export const applyInstructionSchema = z
  .object({
    expected_instruction_revision: z.number().int().min(1),
    expected_version: z.number().int().min(1).optional(),
    application_mode: z
      .enum([
        "auto",
        "in_place_task_update",
        "retest_attempt_required",
        "post_publish_revision_queue",
      ])
      .default("auto"),
    task_bindings: z
      .array(
        z
          .object({
            task_id: uuidSchema,
            expected_task_revision: z.number().int().min(1),
          })
          .strict(),
      )
      .min(1)
      .max(200)
      .optional(),
    note: z.string().trim().max(1000).optional(),
  })
  .strict();

export const acknowledgeTaskInstructionSchema = z
  .object({
    expected_task_revision: z.number().int().min(1).optional(),
    note: z.string().trim().max(500).optional(),
  })
  .strict();

export const proposeStaffInstructionSchema = z
  .object({
    category: z.enum(["paid_scope_change", "spec_correction", "platform_correction"]),
    target_scope_type: z.enum(INSTRUCTION_TARGET_SCOPES).default("order"),
    service_group_id: uuidSchema.nullable().optional(),
    order_line_id: uuidSchema.nullable().optional(),
    expected_item_id: uuidSchema.nullable().optional(),
    target_sku_ref: z.string().trim().max(120).nullable().optional(),
    target_module_code: z.string().trim().max(120).nullable().optional(),
    measurement_spec_version_id: uuidSchema.nullable().optional(),
    responsibility_party: z
      .enum(["customer_requested", "platform_error", "shared_clarification"])
      .default("customer_requested"),
    fee_delta_cents: z.number().int().min(-10_000_000).max(10_000_000),
    sla_impact_business_days: z.number().int().min(0).max(30).default(0),
    proposed_scope_delta: z.record(z.string(), z.unknown()).default({}),
    original_text_en: z.string().trim().min(4).max(4000),
    staff_note_zh: z.string().trim().min(2).max(4000),
    assessment_note_en: z.string().trim().min(2).max(2000).optional(),
    assessment_note_zh: z.string().trim().min(2).max(2000).optional(),
    quote_valid_hours: z.number().int().min(1).max(720).default(72),
    high_risk_flags: z.array(z.string().trim().min(2).max(80)).default([]),
    retest_required: z.boolean().default(false),
    attachment_media_ids: z.array(uuidSchema).max(12).default([]),
  })
  .strict();

export type BindingMode =
  | "in_place_pre_inspection"
  | "in_progress_append_only"
  | "retest_attempt_required"
  | "post_publish_revision_pending";

interface ScopedTaskCandidate {
  task_id: string;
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

function taskMatchesInstructionScope(
  task: ScopedTaskCandidate,
  instr: {
    target_scope_type: string;
    service_group_id: string | null;
    order_line_id: string | null;
    expected_item_id: string | null;
    target_sku_ref: string | null;
    target_module_code: string | null;
  },
): boolean {
  let scopeMatch = false;
  switch (instr.target_scope_type) {
    case "order":
      scopeMatch = true;
      break;
    case "service_group":
      scopeMatch = Boolean(
        instr.service_group_id &&
          (task.line_service_group_id === instr.service_group_id ||
            task.item_service_group_id === instr.service_group_id ||
            task.batch_service_group_id === instr.service_group_id),
      );
      break;
    case "order_line":
      scopeMatch = Boolean(instr.order_line_id && task.order_line_id === instr.order_line_id);
      break;
    case "expected_item":
      scopeMatch = Boolean(
        instr.expected_item_id &&
          (task.expected_item_id === instr.expected_item_id ||
            task.member_expected_item_ids.includes(instr.expected_item_id)),
      );
      break;
    case "comparison_group":
      scopeMatch = Boolean(
        task.group_id && (!instr.order_line_id || task.order_line_id === instr.order_line_id),
      );
      break;
    case "module":
      if (instr.target_module_code && instr.target_module_code.trim()) {
        scopeMatch =
          task.compiled_modules.includes(instr.target_module_code.trim()) &&
          (!instr.order_line_id || task.order_line_id === instr.order_line_id);
      } else {
        scopeMatch = !instr.order_line_id || task.order_line_id === instr.order_line_id;
      }
      break;
    default:
      scopeMatch = false;
  }

  if (!scopeMatch) return false;

  if (instr.target_sku_ref && instr.target_sku_ref.trim()) {
    const targetSku = normSku(instr.target_sku_ref);
    const taskSkus = [
      normSku(task.actual_sku_code),
      normSku(task.declared_sku_code),
      ...task.member_sku_codes.map(normSku),
    ].filter(Boolean);
    if (!taskSkus.includes(targetSku)) {
      return false;
    }
  }

  return true;
}

function chooseBindingMode(params: {
  taskState: string;
  hasPublishedReport: boolean;
  postPublishRequired: boolean;
  category: string;
  retestRequired: boolean;
  applicationMode: string;
}): {
  mode: BindingMode;
  requiresRetestAttempt: boolean;
} {
  if (params.hasPublishedReport || params.postPublishRequired) {
    return {
      mode: "post_publish_revision_pending",
      requiresRetestAttempt: true,
    };
  }
  if (["PENDING", "READY", "ASSIGNED"].includes(params.taskState)) {
    if (params.applicationMode === "retest_attempt_required") {
      return {
        mode: "retest_attempt_required",
        requiresRetestAttempt: true,
      };
    }
    return {
      mode: "in_place_pre_inspection",
      requiresRetestAttempt: false,
    };
  }
  const appendOnlyAllowed =
    params.taskState === "IN_PROGRESS" &&
    ["general_note", "material_supplement"].includes(params.category) &&
    !params.retestRequired &&
    params.applicationMode !== "retest_attempt_required";
  if (appendOnlyAllowed) {
    return {
      mode: "in_progress_append_only",
      requiresRetestAttempt: false,
    };
  }
  return {
    mode: "retest_attempt_required",
    requiresRetestAttempt: true,
  };
}

async function resolveOrderWarehouseIds(
  db: DB,
  orderId: string,
  tasks: readonly ScopedTaskCandidate[],
): Promise<string[]> {
  const wids = new Set<string>();
  for (const t of tasks) {
    if (t.warehouse_id) wids.add(t.warehouse_id);
    for (const mw of t.member_warehouse_ids) {
      if (mw) wids.add(mw);
    }
  }
  const extraRows = (
    await db.query<{ wid: string }>(
      `SELECT DISTINCT wid FROM (
         SELECT p.warehouse_id AS wid
         FROM advice_orders ao
         JOIN packages p ON p.advice_id = ao.advice_id
         WHERE ao.order_id = $1 AND p.warehouse_id IS NOT NULL
         UNION
         SELECT cb.warehouse_id AS wid
         FROM compiled_task_batches cb
         WHERE cb.order_id = $1 AND cb.warehouse_id IS NOT NULL
         UNION
         SELECT COALESCE(p.warehouse_id, sl.warehouse_id) AS wid
         FROM order_lines ol
         JOIN order_line_item_links olil ON olil.order_line_id = ol.id AND olil.unlinked_at IS NULL
         JOIN warehouse_items wi ON wi.id = olil.item_id
         JOIN packages p ON p.id = wi.package_id
         LEFT JOIN storage_locations sl ON sl.id = wi.location_id
         WHERE ol.order_id = $1
       ) s WHERE wid IS NOT NULL`,
      [orderId],
    )
  ).rows;
  for (const r of extraRows) wids.add(r.wid);
  return [...wids];
}

async function loadScopedOrderTasks(
  db: DB,
  orderId: string,
  forUpdate = false,
): Promise<ScopedTaskCandidate[]> {
  const lockSql = forUpdate ? " FOR UPDATE OF t" : "";
  const rows = (
    await db.query<Record<string, any>>(
      `SELECT t.id AS task_id,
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
              t.batch_sla_due_at,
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
       LEFT JOIN compiled_task_batches cb ON cb.id = t.compiled_batch_id
       LEFT JOIN order_line_item_links olil ON olil.id = t.assignment_id AND olil.unlinked_at IS NULL
       LEFT JOIN warehouse_items w ON w.id = olil.item_id
       LEFT JOIN packages pkg ON pkg.id = w.package_id
       LEFT JOIN storage_locations sl ON sl.id = w.location_id
       LEFT JOIN expected_items ei ON ei.id = olil.expected_item_id
       WHERE ol.order_id = $1
         AND t.state <> 'VOID'
       ORDER BY t.id ASC${lockSql}`,
      [orderId],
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
      task_id: String(r.task_id),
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

async function loadLatestPublishedReportVersion(db: DB, orderId: string) {
  return (
    await db.query<{ id: string; version: number; published_at: string | null }>(
      `SELECT rv.id, rv.version, rv.published_at
       FROM reports r
       JOIN report_versions rv ON rv.report_id = r.id
       WHERE r.order_id = $1 AND rv.state = 'published'
       ORDER BY rv.version DESC
       LIMIT 1`,
      [orderId],
    )
  ).rows[0] ?? null;
}

export async function previewInstructionApplication(
  db: DB,
  actor: Actor,
  instructionId: string,
) {
  await requireStaffPermission(db, actor, "orders.instructions_apply");

  const instr = (
    await db.query<Record<string, any>>(
      `SELECT i.*, o.public_no AS order_public_no, o.state AS order_state, o.sla_due_at
       FROM order_inspection_instructions i
       JOIN orders o ON o.id = i.order_id
       WHERE i.id = $1`,
      [instructionId],
    )
  ).rows[0];
  guard(instr, "INSTRUCTION_NOT_FOUND", "Inspection instruction not found.", 404);

  const allTasks = await loadScopedOrderTasks(db, String(instr.order_id), false);
  const wids = await resolveOrderWarehouseIds(db, String(instr.order_id), allTasks);
  for (const wid of wids) {
    await assertWarehouseAccess(db, actor, wid);
  }

  const eligibleTasks = allTasks.filter((t) =>
    taskMatchesInstructionScope(t, {
      target_scope_type: String(instr.target_scope_type),
      service_group_id: instr.service_group_id ? String(instr.service_group_id) : null,
      order_line_id: instr.order_line_id ? String(instr.order_line_id) : null,
      expected_item_id: instr.expected_item_id ? String(instr.expected_item_id) : null,
      target_sku_ref: instr.target_sku_ref ? String(instr.target_sku_ref) : null,
      target_module_code: instr.target_module_code ? String(instr.target_module_code) : null,
    }),
  );

  const publishedReport = await loadLatestPublishedReportVersion(db, String(instr.order_id));
  const liveStage = await detectOrderInstructionExecutionStage(
    db,
    String(instr.order_id),
    String(instr.order_state),
    {
      target_scope_type: instr.target_scope_type,
      order_line_id: instr.order_line_id,
      expected_item_id: instr.expected_item_id,
    },
  );
  const hasPublished = Boolean(publishedReport) || String(instr.order_state) === "report_ready";

  const blockers: string[] = [];
  if (instr.status === "applied") blockers.push("INSTRUCTION_ALREADY_APPLIED");
  else if (instr.status !== "approved" || !instr.approved_at) blockers.push("INSTRUCTION_NOT_APPLICABLE");
  if (Number(instr.fee_delta_cents ?? 0) > 0 && (!instr.paid_payment_id || !instr.payment_confirmed_at)) {
    blockers.push("INSTRUCTION_PAYMENT_REQUIRED");
  }
  if (eligibleTasks.length === 0) blockers.push("NO_TARGET_TASKS_COMPILED");

  const highRisk = isHighRiskInstruction({
    category: String(instr.category),
    fee_delta_cents: Number(instr.fee_delta_cents ?? 0),
    destructive_test_risk: Boolean(instr.destructive_test_risk),
    objective_measurement_only: Boolean(instr.objective_measurement_only),
    retest_required: Boolean(instr.retest_required),
    post_publish_revision_required: Boolean(instr.post_publish_revision_required),
    high_risk_flags: Array.isArray(instr.high_risk_flags) ? instr.high_risk_flags : [],
  });
  if (highRisk && instr.staff_translation_status !== "same_locale" && !instr.staff_translation_confirmed_at) {
    blockers.push("HIGH_RISK_TRANSLATION_UNCONFIRMED");
  }

  return {
    instruction: {
      id: String(instr.id),
      public_no: String(instr.public_no),
      order_id: String(instr.order_id),
      order_public_no: String(instr.order_public_no),
      order_state: String(instr.order_state),
      status: String(instr.status),
      category: String(instr.category),
      target_scope_type: String(instr.target_scope_type),
      version: Number(instr.version),
      revision: Number(instr.revision),
      approved_at: instr.approved_at,
      fee_delta_cents: Number(instr.fee_delta_cents ?? 0),
      supplemental_charge_item_id: instr.supplemental_charge_item_id ?? null,
      paid_payment_id: instr.paid_payment_id ?? null,
      retest_required: Boolean(instr.retest_required),
      post_publish_revision_required: Boolean(instr.post_publish_revision_required) || hasPublished,
      responsibility_party: String(instr.responsibility_party),
      original_locale: String(instr.original_locale),
      original_text: String(instr.original_text),
      staff_translation_locale: instr.staff_translation_locale ?? null,
      staff_translation_text: instr.staff_translation_text ?? null,
      staff_translation_status: String(instr.staff_translation_status),
    },
    live_execution_stage: liveStage,
    published_report_version: publishedReport,
    blockers,
    target_tasks: eligibleTasks.map((t) => {
      const rec = chooseBindingMode({
        taskState: t.state,
        hasPublishedReport: hasPublished,
        postPublishRequired: Boolean(instr.post_publish_revision_required),
        category: String(instr.category),
        retestRequired: Boolean(instr.retest_required),
        applicationMode: "auto",
      });
      return {
        task_id: t.task_id,
        state: t.state,
        revision: t.revision,
        instruction_generation: t.instruction_generation,
        order_line_id: t.order_line_id,
        item_code: t.item_code,
        sku_code: t.actual_sku_code ?? t.declared_sku_code ?? null,
        warehouse_id: t.warehouse_id ?? t.member_warehouse_ids[0] ?? null,
        recommended_binding_mode: rec.mode,
        requires_retest_attempt: rec.requiresRetestAttempt,
      };
    }),
  };
}

export async function applyOrderInstructionToTasks(
  db: DB,
  actor: Actor,
  instructionId: string,
  rawInput: unknown,
) {
  await requireStaffPermission(db, actor, "orders.instructions_apply");
  const input = applyInstructionSchema.parse(rawInput);

  const meta = (
    await db.query<{ org_id: string }>(
      `SELECT org_id FROM order_inspection_instructions WHERE id = $1`,
      [instructionId],
    )
  ).rows[0];
  guard(meta, "INSTRUCTION_NOT_FOUND", "Inspection instruction not found.", 404);

  await lock(db, "org:" + meta.org_id);
  await lock(db, "order_instruction:" + instructionId);

  const instr = (
    await db.query<Record<string, any>>(
      `SELECT * FROM order_inspection_instructions WHERE id = $1 FOR UPDATE`,
      [instructionId],
    )
  ).rows[0];
  guard(instr, "INSTRUCTION_NOT_FOUND", "Inspection instruction not found.", 404);

  const order = await one<{
    id: string;
    org_id: string;
    public_no: string;
    state: string;
    revision: number;
    paid_at: string | null;
    sla_due_at: string | null;
  }>(
    db,
    `SELECT id, org_id, public_no, state, revision, paid_at, sla_due_at
     FROM orders WHERE id = $1 FOR UPDATE`,
    [instr.order_id],
  );

  // Lock all non-VOID tasks & enforce warehouse scope BEFORE status/revision checks to prevent cross-warehouse probing
  const allOrderTasks = await loadScopedOrderTasks(db, order.id, true);
  const wids = await resolveOrderWarehouseIds(db, order.id, allOrderTasks);
  for (const wid of wids) {
    await assertWarehouseAccess(db, actor, wid);
  }

  if (instr.status === "applied") {
    throw new Problem(
      "INSTRUCTION_ALREADY_APPLIED",
      "This instruction has already been bound and applied to target inspection tasks.",
      409,
    );
  }
  guard(
    instr.status === "approved" && Boolean(instr.approved_at),
    "INSTRUCTION_NOT_APPLICABLE",
    `Instruction in status '${String(instr.status)}' cannot be applied to tasks; it must be approved first.`,
    409,
  );
  if (Number(instr.revision) !== input.expected_instruction_revision) {
    throw new Problem(
      "INSTRUCTION_VERSION_STALE",
      "The instruction revision changed concurrently. Reload before applying to tasks.",
      409,
    );
  }
  if (input.expected_version !== undefined && Number(instr.version) !== input.expected_version) {
    throw new Problem(
      "INSTRUCTION_VERSION_STALE",
      "The instruction content version does not match the current approved version.",
      409,
    );
  }

  guard(
    !["cancelled", "closed"].includes(order.state),
    "ORDER_NOT_ACTIONABLE",
    `Cannot bind instructions to tasks on an order in state '${order.state}'.`,
    409,
  );

  // Verify financial authorization & payment settlement for positive supplemental fees
  const feeDeltaCents = Number(instr.fee_delta_cents ?? 0);
  if (instr.responsibility_party === "platform_error") {
    guard(
      feeDeltaCents <= 0,
      "VALIDATION_FAILED",
      "Platform-error corrections cannot require an additional customer charge.",
      422,
    );
  }
  let verifiedObligationId: string | null = instr.supplemental_charge_item_id
    ? String(instr.supplemental_charge_item_id)
    : null;
  let verifiedPaymentId: string | null = instr.paid_payment_id ? String(instr.paid_payment_id) : null;

  if (feeDeltaCents > 0) {
    guard(
      verifiedObligationId && verifiedPaymentId && instr.payment_confirmed_at,
      "INSTRUCTION_PAYMENT_REQUIRED",
      "Supplemental payment obligation must be settled and confirmed before applying this instruction.",
      409,
    );
    const chargeCheck = (
      await db.query<{ id: string; voided_at: string | null; applied_payment_id: string | null }>(
        `SELECT id, voided_at, applied_payment_id
         FROM charge_items
         WHERE id = $1 AND org_id = $2`,
        [verifiedObligationId, instr.org_id],
      )
    ).rows[0];
    guard(
      chargeCheck && !chargeCheck.voided_at && chargeCheck.applied_payment_id === verifiedPaymentId,
      "INSTRUCTION_PAYMENT_REQUIRED",
      "Associated supplemental charge item is missing, voided, or lacks a settled payment.",
      409,
    );
    const openBlock = (
      await db.query(
        `SELECT 1 FROM order_blocks
         WHERE order_id = $1 AND reason = 'instruction_payment_pending' AND object_key = $2 AND resolved_at IS NULL
         LIMIT 1`,
        [order.id, instructionId],
      )
    ).rowCount;
    guard(
      !openBlock,
      "INSTRUCTION_PAYMENT_REQUIRED",
      "Order still has an unresolved instruction payment pending block.",
      409,
    );
  }

  const highRisk = isHighRiskInstruction({
    category: String(instr.category),
    fee_delta_cents: feeDeltaCents,
    destructive_test_risk: Boolean(instr.destructive_test_risk),
    objective_measurement_only: Boolean(instr.objective_measurement_only),
    retest_required: Boolean(instr.retest_required),
    post_publish_revision_required: Boolean(instr.post_publish_revision_required),
    high_risk_flags: Array.isArray(instr.high_risk_flags) ? instr.high_risk_flags : [],
  });
  if (highRisk && instr.staff_translation_status !== "same_locale" && !instr.staff_translation_confirmed_at) {
    throw new Problem(
      "HIGH_RISK_TRANSLATION_UNCONFIRMED",
      "Staff translation of this high-risk instruction must be confirmed before binding to tasks.",
      409,
    );
  }

  const scopedTasks = allOrderTasks.filter((t) =>
    taskMatchesInstructionScope(t, {
      target_scope_type: String(instr.target_scope_type),
      service_group_id: instr.service_group_id ? String(instr.service_group_id) : null,
      order_line_id: instr.order_line_id ? String(instr.order_line_id) : null,
      expected_item_id: instr.expected_item_id ? String(instr.expected_item_id) : null,
      target_sku_ref: instr.target_sku_ref ? String(instr.target_sku_ref) : null,
      target_module_code: instr.target_module_code ? String(instr.target_module_code) : null,
    }),
  );

  guard(
    scopedTasks.length > 0,
    "NO_TARGET_TASKS_COMPILED",
    "No compiled non-void inspection tasks exist yet matching this instruction's target scope.",
    409,
  );

  const scopedMap = new Map(scopedTasks.map((t) => [t.task_id, t]));
  let selectedTasks: ScopedTaskCandidate[];

  if (input.task_bindings && input.task_bindings.length > 0) {
    const seen = new Set<string>();
    selectedTasks = [];
    for (const tb of input.task_bindings) {
      guard(
        !seen.has(tb.task_id),
        "VALIDATION_FAILED",
        "Duplicate task_id in task_bindings payload.",
        422,
      );
      seen.add(tb.task_id);
      const target = scopedMap.get(tb.task_id);
      guard(
        target,
        "TASK_OUT_OF_INSTRUCTION_SCOPE",
        `Task '${tb.task_id}' does not belong to this instruction's authorized order/SKU/line scope.`,
        409,
      );
      guard(
        target.revision === tb.expected_task_revision,
        "TASK_VERSION_CONFLICT",
        `Task '${tb.task_id}' revision changed concurrently (expected ${tb.expected_task_revision}, current ${target.revision}).`,
        409,
      );
      selectedTasks.push(target);
    }
    guard(
      selectedTasks.length === scopedTasks.length,
      "TASK_OUT_OF_INSTRUCTION_SCOPE",
      "task_bindings must include every compiled task matching this instruction's authorized scope so no scoped task is skipped.",
      409,
    );
  } else {
    selectedTasks = scopedTasks;
  }

  const publishedReport = await loadLatestPublishedReportVersion(db, order.id);
  const hasPublished = Boolean(publishedReport) || order.state === "report_ready";
  if (
    (hasPublished || Boolean(instr.post_publish_revision_required)) &&
    input.application_mode !== "post_publish_revision_queue"
  ) {
    throw new Problem(
      "REPORT_ALREADY_PUBLISHED_USE_REVISION",
      "A published report exists for this order; binding requires explicit post_publish_revision_queue mode rather than mutating published execution tasks.",
      409,
    );
  }
  if (!hasPublished && !instr.post_publish_revision_required && input.application_mode === "post_publish_revision_queue") {
    throw new Problem(
      "VALIDATION_FAILED",
      "post_publish_revision_queue mode can only be used after a report version has been published.",
      422,
    );
  }
  if (input.application_mode === "in_place_task_update") {
    const conflictsWithInPlace = selectedTasks.some((t) => {
      const check = chooseBindingMode({
        taskState: t.state,
        hasPublishedReport: hasPublished,
        postPublishRequired: Boolean(instr.post_publish_revision_required),
        category: String(instr.category),
        retestRequired: Boolean(instr.retest_required),
        applicationMode: input.application_mode,
      });
      return check.mode === "retest_attempt_required";
    });
    guard(
      !conflictsWithInPlace,
      "INSTRUCTION_NOT_APPLICABLE",
      "in_place_task_update mode cannot be used on tasks that require a non-overwriting retest attempt; select 'auto' or 'retest_attempt_required'.",
      409,
    );
  }

  const slaImpactDays = Number(instr.sla_impact_business_days ?? 0);
  const { holidays, extraWorkdays } = slaImpactDays > 0 ? await resolveCalendarParams(db) : { holidays: [], extraWorkdays: [] };
  const addModules: string[] = Array.isArray(instr.proposed_scope_delta?.add_modules)
    ? (instr.proposed_scope_delta.add_modules as unknown[]).map(String).filter(Boolean)
    : [];
  const measurementSpecId = instr.measurement_spec_version_id
    ? String(instr.measurement_spec_version_id)
    : null;
  const attachmentMediaIds: string[] = Array.isArray(instr.attachment_media_ids)
    ? instr.attachment_media_ids.map(String)
    : [];

  const sourceVersionRow = (
    await db.query<{ v: number }>(
      `SELECT COALESCE(MIN(version), 1)::int AS v
       FROM order_instruction_versions
       WHERE instruction_id = $1`,
      [instructionId],
    )
  ).rows[0];
  const sourceVersion = Number(sourceVersionRow?.v ?? 1);
  const approvedVersion = Number(instr.version ?? 1);

  const approvedScopeSnapshot = {
    category: instr.category,
    target_scope_type: instr.target_scope_type,
    service_group_id: instr.service_group_id ?? null,
    order_line_id: instr.order_line_id ?? null,
    expected_item_id: instr.expected_item_id ?? null,
    target_sku_ref: instr.target_sku_ref ?? null,
    target_module_code: instr.target_module_code ?? null,
    fee_delta_cents: feeDeltaCents,
    responsibility_party: instr.responsibility_party,
    sla_impact_business_days: slaImpactDays,
    objective_measurement_only: Boolean(instr.objective_measurement_only),
    destructive_test_risk: Boolean(instr.destructive_test_risk),
    retest_required: Boolean(instr.retest_required),
    post_publish_revision_required: Boolean(instr.post_publish_revision_required) || hasPublished,
    proposed_scope_delta: instr.proposed_scope_delta ?? {},
    spec_diff_summary: instr.spec_diff_summary ?? {},
  };

  const insertedBindings: Array<Record<string, any>> = [];

  for (const task of selectedTasks) {
    const { mode, requiresRetestAttempt } = chooseBindingMode({
      taskState: task.state,
      hasPublishedReport: hasPublished,
      postPublishRequired: Boolean(instr.post_publish_revision_required),
      category: String(instr.category),
      retestRequired: Boolean(instr.retest_required),
      applicationMode: input.application_mode,
    });

    const revBefore = task.revision;
    let revAfter = revBefore;

    if (mode !== "post_publish_revision_pending") {
      const nextModules = [...new Set([...task.compiled_modules, ...addModules])];
      const nextActiveInstrIds = [...new Set([...task.active_instruction_ids, instructionId])];
      let nextBatchSlaDueAt = task.batch_sla_due_at;
      if (slaImpactDays > 0 && task.batch_sla_due_at) {
        nextBatchSlaDueAt = businessDeadline(
          new Date(task.batch_sla_due_at),
          slaImpactDays,
          holidays,
          extraWorkdays,
        ).toISOString();
      }

      if (task.state === "QA_APPROVED") {
        // Preserve QA_APPROVED result state and task revision; record generation & retest binding cleanly
        await db.query(
          `UPDATE inspection_tasks
           SET instruction_generation = instruction_generation + 1,
               active_instruction_ids = $2::uuid[]
           WHERE id = $1`,
          [task.task_id, nextActiveInstrIds],
        );
      } else {
        const updatedTask = await one<{ revision: number }>(
          db,
          `UPDATE inspection_tasks
           SET revision = revision + 1,
               instruction_generation = instruction_generation + 1,
               active_instruction_ids = $2::uuid[],
               compiled_modules = $3::text[],
               applied_measurement_spec_version_id = COALESCE($4::uuid, applied_measurement_spec_version_id),
               batch_sla_due_at = COALESCE($5::timestamptz, batch_sla_due_at)
           WHERE id = $1
           RETURNING revision`,
          [
            task.task_id,
            nextActiveInstrIds,
            nextModules,
            measurementSpecId,
            nextBatchSlaDueAt,
          ],
        );
        revAfter = Number(updatedTask.revision);
      }
    }

    const bindingWarehouseId = task.warehouse_id ?? task.member_warehouse_ids[0] ?? wids[0] ?? null;

    const inserted = await one<Record<string, any>>(
      db,
      `INSERT INTO order_instruction_task_bindings (
         instruction_id, org_id, order_id, order_line_id, task_id, warehouse_id,
         source_version, approved_version, task_revision_before, task_revision_after,
         binding_mode, requires_retest_attempt, retest_responsibility, published_report_version_id,
         obligation_id, paid_payment_id, approved_scope_snapshot,
         original_locale, original_text, staff_translation_locale, staff_translation_text,
         staff_translation_source, staff_translation_confirmed_at,
         measurement_spec_version_id, attachment_media_ids, applied_by
       ) VALUES (
         $1, $2, $3, $4, $5, $6,
         $7, $8, $9, $10,
         $11, $12, $13, $14,
         $15, $16, $17::jsonb,
         $18, $19, $20, $21,
         $22, $23,
         $24, $25::uuid[], $26
       )
       RETURNING *`,
      [
        instructionId,
        instr.org_id,
        order.id,
        task.order_line_id,
        task.task_id,
        bindingWarehouseId,
        sourceVersion,
        approvedVersion,
        revBefore,
        revAfter,
        mode,
        requiresRetestAttempt,
        requiresRetestAttempt ? String(instr.responsibility_party) : null,
        hasPublished ? (publishedReport?.id ?? null) : null,
        verifiedObligationId,
        verifiedPaymentId,
        JSON.stringify(approvedScopeSnapshot),
        instr.original_locale,
        instr.original_text,
        instr.staff_translation_locale ?? null,
        instr.staff_translation_text ?? null,
        instr.staff_translation_source ?? null,
        instr.staff_translation_confirmed_at ?? null,
        measurementSpecId,
        attachmentMediaIds,
        actor.id,
      ],
    );
    insertedBindings.push(inserted);
  }

  const nowIso = new Date().toISOString();
  const firstBinding = insertedBindings[0]!;
  const bindingSnapshot = {
    task_id: String(firstBinding.task_id),
    task_revision: Number(firstBinding.task_revision_after),
    source_version: sourceVersion,
    approved_version: approvedVersion,
    binding_mode: String(firstBinding.binding_mode),
    obligation_id: verifiedObligationId,
    paid_payment_id: verifiedPaymentId,
    published_report_version_id: hasPublished ? (publishedReport?.id ?? null) : null,
    approved_scope: approvedScopeSnapshot,
    task_bindings: insertedBindings.map((b) => ({
      binding_id: String(b.id),
      task_id: String(b.task_id),
      order_line_id: String(b.order_line_id),
      task_revision_before: Number(b.task_revision_before),
      task_revision_after: Number(b.task_revision_after),
      binding_mode: String(b.binding_mode),
      requires_retest_attempt: Boolean(b.requires_retest_attempt),
      published_report_version_id: b.published_report_version_id ?? null,
    })),
    applied_by: actor.id,
    applied_at: nowIso,
    note: input.note ?? null,
  };

  await db.query(
    `UPDATE order_inspection_instructions
     SET status = 'applied',
         applied_by = $2,
         applied_at = now(),
         applied_obligation_id = $3,
         applied_binding_snapshot = $4::jsonb,
         revision = revision + 1,
         updated_at = now()
     WHERE id = $1`,
    [instructionId, actor.id, verifiedObligationId, JSON.stringify(bindingSnapshot)],
  );

  if (slaImpactDays > 0 && order.sla_due_at && !hasPublished) {
    const extendedOrderSla = businessDeadline(
      new Date(order.sla_due_at),
      slaImpactDays,
      holidays,
      extraWorkdays,
    );
    await db.query(
      `UPDATE orders SET sla_due_at = $2, revision = revision + 1 WHERE id = $1`,
      [order.id, extendedOrderSla.toISOString()],
    );
  }

  await appendInstructionVersion(
    db,
    instructionId,
    String(instr.org_id),
    "applied_to_tasks",
    "applied",
    actor,
    bindingSnapshot,
  );

  await audit(
    db,
    actor,
    "instruction_applied_to_tasks",
    "order_inspection_instructions",
    instructionId,
    {
      order_id: order.id,
      bound_task_count: insertedBindings.length,
      binding_mode: firstBinding.binding_mode,
      obligation_id: verifiedObligationId,
    },
  );

  return {
    id: instructionId,
    status: "applied" as const,
    applied_at: nowIso,
    applied_by: actor.id,
    obligation_id: verifiedObligationId,
    published_report_version_id: publishedReport?.id ?? null,
    task_bindings: insertedBindings,
  };
}

export async function acknowledgeTaskInstruction(
  db: DB,
  actor: Actor,
  taskId: string,
  bindingId: string,
  rawInput: unknown,
) {
  await requireStaffPermission(db, actor, "qc.instruction_acknowledge");
  const input = acknowledgeTaskInstructionSchema.parse(rawInput ?? {});

  const taskRow = (
    await db.query<{
      id: string;
      org_id: string;
      order_id: string;
      state: string;
      revision: number;
      assignee_id: string | null;
      warehouse_id: string | null;
    }>(
      `SELECT t.id, ol.org_id, ol.order_id, t.state, t.revision, t.assignee_id,
              COALESCE(cb.warehouse_id, pkg.warehouse_id, sl.warehouse_id) AS warehouse_id
       FROM inspection_tasks t
       JOIN order_lines ol ON ol.id = t.order_line_id
       LEFT JOIN compiled_task_batches cb ON cb.id = t.compiled_batch_id
       LEFT JOIN order_line_item_links olil ON olil.id = t.assignment_id AND olil.unlinked_at IS NULL
       LEFT JOIN warehouse_items w ON w.id = olil.item_id
       LEFT JOIN packages pkg ON pkg.id = w.package_id
       LEFT JOIN storage_locations sl ON sl.id = w.location_id
       WHERE t.id = $1
       FOR UPDATE OF t`,
      [taskId],
    )
  ).rows[0];
  guard(taskRow, "NOT_FOUND", "Inspection task not found.", 404);
  guard(taskRow.state !== "VOID", "TASK_UNAVAILABLE", "Cannot acknowledge instructions on a void task.", 409);

  if (taskRow.warehouse_id) {
    await assertWarehouseAccess(db, actor, taskRow.warehouse_id);
  } else {
    const orderWids = await resolveOrderWarehouseIds(db, taskRow.order_id, []);
    for (const wid of orderWids) {
      await assertWarehouseAccess(db, actor, wid);
    }
  }

  const isSupervisor = actor.roles.some((r) =>
    ["reviewer", "warehouse_admin", "super_admin"].includes(r),
  );
  if (!isSupervisor && taskRow.assignee_id && taskRow.assignee_id !== actor.id) {
    throw new Problem(
      "TASK_ASSIGNED_TO_OTHER",
      "Only the assigned inspector or an authorized supervisor can acknowledge instructions for this task.",
      403,
    );
  }

  if (input.expected_task_revision !== undefined && Number(taskRow.revision) !== input.expected_task_revision) {
    throw new Problem(
      "TASK_VERSION_CONFLICT",
      `Task revision mismatch (expected ${input.expected_task_revision}, current ${taskRow.revision}).`,
      409,
    );
  }

  const binding = (
    await db.query<Record<string, any>>(
      `SELECT * FROM order_instruction_task_bindings WHERE id = $1 AND task_id = $2 FOR UPDATE`,
      [bindingId, taskId],
    )
  ).rows[0];
  guard(binding, "NOT_FOUND", "Task instruction binding not found.", 404);

  if (binding.acknowledged_at) {
    return {
      acknowledged: true,
      already_acknowledged: true,
      binding,
    };
  }

  const updated = await one<Record<string, any>>(
    db,
    `UPDATE order_instruction_task_bindings
     SET acknowledged_by = $2,
         acknowledged_at = now(),
         acknowledged_task_revision = $3
     WHERE id = $1
     RETURNING *`,
    [bindingId, actor.id, Number(taskRow.revision)],
  );

  await audit(db, actor, "task_instruction_acknowledged", "inspection_tasks", taskId, {
    binding_id: bindingId,
    instruction_id: binding.instruction_id,
    task_revision: Number(taskRow.revision),
    note: input.note ?? null,
  });

  return {
    acknowledged: true,
    already_acknowledged: false,
    binding: updated,
  };
}

export async function proposeStaffOrderInstruction(
  db: DB,
  actor: Actor,
  orderId: string,
  rawInput: unknown,
) {
  await requireStaffPermission(db, actor, "orders.instructions_propose");
  const input = proposeStaffInstructionSchema.parse(rawInput);

  await lock(db, "order:" + orderId);
  const order = (
    await db.query<{
      id: string;
      org_id: string;
      public_no: string;
      state: string;
      created_by: string;
      paid_at: string | null;
      revision: number;
    }>(
      `SELECT id, org_id, public_no, state, created_by, paid_at, revision
       FROM orders WHERE id = $1 FOR UPDATE`,
      [orderId],
    )
  ).rows[0];
  guard(order, "NOT_FOUND", "Order not found.", 404);
  guard(
    !["cancelled", "closed"].includes(order.state),
    "ORDER_NOT_ACTIONABLE",
    `Cannot propose supplemental instructions on an order in state '${order.state}'.`,
    409,
  );

  const wids = await resolveOrderWarehouseIds(db, order.id, []);
  for (const wid of wids) {
    await assertWarehouseAccess(db, actor, wid);
  }

  const effectiveResponsibility =
    input.category === "platform_correction" ? "platform_error" : input.responsibility_party;

  if (effectiveResponsibility === "platform_error" || input.category === "platform_correction") {
    guard(
      input.fee_delta_cents <= 0,
      "VALIDATION_FAILED",
      "Platform-error corrections cannot charge an additional fee to the customer.",
      422,
    );
  }
  if (input.fee_delta_cents !== 0) {
    guard(
      order.paid_at,
      "ORDER_NOT_PAID",
      "Base order payment must be settled before proposing a paid complexity or scope adjustment.",
      409,
    );
  }

  const orgId = order.org_id;
  const mediaIds = await validateOwnedAttachments(db, orgId, input.attachment_media_ids);
  const { resolvedLineId, previousSpecId, specDiffSummary } =
    await validateScopeTargetsAndComputeSpecDiff(db, orgId, order.id, {
      target_scope_type: input.target_scope_type as InstructionTargetScope,
      service_group_id: input.service_group_id ?? null,
      order_line_id: input.order_line_id ?? null,
      expected_item_id: input.expected_item_id ?? null,
      measurement_spec_version_id: input.measurement_spec_version_id ?? null,
    });

  const liveStage = await detectOrderInstructionExecutionStage(db, order.id, order.state, {
    target_scope_type: input.target_scope_type,
    order_line_id: resolvedLineId,
    expected_item_id: input.expected_item_id ?? null,
  });

  const postPublishRequired = liveStage === "report_published";
  const retestRequired =
    input.retest_required || liveStage === "inspection_started" || liveStage === "qa_submitted";
  const executability = postPublishRequired
    ? "post_publish_revision_only"
    : input.fee_delta_cents > 0
      ? "executable_with_fee"
      : retestRequired
        ? "requires_new_retest"
        : "executable_as_is";

  const highRiskFlags = [
    ...new Set([
      ...input.high_risk_flags,
      ...(input.fee_delta_cents > 0 ? ["additional_charge"] : []),
      ...(input.fee_delta_cents < 0 ? ["refund_adjustment"] : []),
      ...(retestRequired ? ["execution_already_underway"] : []),
      ...(postPublishRequired ? ["report_already_published"] : []),
    ]),
  ];

  const instructionId = uuid();
  const publicNo = code("INS-");
  const ticketId = uuid();
  const quoteExpiresAt = new Date(Date.now() + input.quote_valid_hours * 3600 * 1000).toISOString();
  const noteEn = input.assessment_note_en ?? input.original_text_en;
  const noteZh = input.assessment_note_zh ?? input.staff_note_zh;

  const staffFactCheck = verifySemanticFactIntegrity({
    sourceText: input.original_text_en,
    candidateText: input.staff_note_zh,
  });
  guard(
    staffFactCheck.ok,
    "TRANSLATION_FACT_INTEGRITY_FAILED",
    `Staff translation failed semantic fact protection: ${staffFactCheck.violations.map((v) => v.message).join("; ")}`,
    422,
  );
  if (noteZh !== input.staff_note_zh || noteEn !== input.original_text_en) {
    const assessFactCheck = verifySemanticFactIntegrity({
      sourceText: noteEn,
      candidateText: noteZh,
    });
    guard(
      assessFactCheck.ok,
      "TRANSLATION_FACT_INTEGRITY_FAILED",
      `Assessment translation failed semantic fact protection: ${assessFactCheck.violations.map((v) => v.message).join("; ")}`,
      422,
    );
  }

  const customerLocale = await resolveRecipientLocale(db, order.created_by, "customer");
  const custAssessLocale = customerLocale === "zh-CN" ? "zh-CN" : "en-US";
  const custAssessTranslation = customerLocale === "zh-CN" ? noteZh : null;
  const custAssessStatus = customerLocale === "zh-CN" ? "confirmed" : "same_locale";

  await db.query(
    `INSERT INTO tickets (
       id, public_no, org_id, order_id, category, subject,
       next_action_at, state, details, original_locale, source_channel
     ) VALUES (
       $1, $2, $3, $4, 'non_standard_quote', $5,
       $6, 'waiting_customer', $7::jsonb, 'en-US', 'portal'
     )`,
    [
      ticketId,
      code("C-"),
      orgId,
      order.id,
      `[${publicNo}] Supplemental proposal: ${input.category}`,
      quoteExpiresAt,
      JSON.stringify({
        instruction_id: instructionId,
        instruction_public_no: publicNo,
        initiated_by_side: "staff",
        fee_delta_cents: input.fee_delta_cents,
      }),
    ],
  );

  await db.query(
    `INSERT INTO order_inspection_instructions (
       id, public_no, org_id, order_id, ticket_id,
       category, target_scope_type, service_group_id, order_line_id, expected_item_id,
       target_sku_ref, target_module_code,
       previous_measurement_spec_version_id, measurement_spec_version_id, spec_diff_summary,
       attachment_media_ids,
       original_text, original_locale,
       staff_translation_locale, staff_translation_text, staff_translation_source,
       staff_translation_status, staff_translation_confirmed_by, staff_translation_confirmed_at,
       customer_assessment_locale, customer_assessment_translation, customer_assessment_translation_status,
       customer_assessment_translation_confirmed_by, customer_assessment_translation_confirmed_at,
       status, initiated_by_side, execution_stage_at_assessment, executable_assessment,
       responsibility_party, retest_required, post_publish_revision_required,
       proposed_scope_delta, fee_delta_cents, sla_impact_business_days,
       high_risk_flags, assessment_note_en, assessment_note_zh, quote_expires_at,
       assessed_by, assessed_at, version, created_by
     ) VALUES (
       $1, $2, $3, $4, $5,
       $6, $7, $8, $9, $10,
       $11, $12,
       $13, $14, $15::jsonb,
       $16::uuid[],
       $17, 'en-US',
       'zh-CN', $18, 'manual',
       'confirmed', $19, now(),
       $20, $21, $22,
       $19, now(),
       'awaiting_acceptance', 'staff', $23, $24,
       $25, $26, $27,
       $28::jsonb, $29, $30,
       $31::text[], $32, $33, $34,
       $19, now(), 2, $19
     )`,
    [
      instructionId,
      publicNo,
      orgId,
      order.id,
      ticketId,
      input.category,
      input.target_scope_type,
      input.service_group_id ?? null,
      resolvedLineId,
      input.expected_item_id ?? null,
      input.target_sku_ref ?? null,
      input.target_module_code ?? null,
      previousSpecId,
      input.measurement_spec_version_id ?? null,
      JSON.stringify(specDiffSummary),
      mediaIds,
      input.original_text_en,
      input.staff_note_zh,
      actor.id,
      custAssessLocale,
      custAssessTranslation,
      custAssessStatus,
      liveStage,
      executability,
      effectiveResponsibility,
      retestRequired,
      postPublishRequired,
      JSON.stringify(input.proposed_scope_delta),
      input.fee_delta_cents,
      input.sla_impact_business_days,
      highRiskFlags,
      noteEn,
      noteZh,
      quoteExpiresAt,
    ],
  );

  await db.query(
    `INSERT INTO order_instruction_translations (
       instruction_id, org_id, direction, source_version,
       source_locale, target_locale, source_text, translated_text,
       translation_source, fact_check_passed, high_risk, confirmed_by, confirmed_at, created_by
     ) VALUES ($1, $2, 'customer_to_staff', 1, 'en-US', 'zh-CN', $3, $4, 'manual', true, true, $5, now(), $5)`,
    [instructionId, orgId, input.original_text_en, input.staff_note_zh, actor.id],
  );

  await appendInstructionVersion(
    db,
    instructionId,
    orgId,
    "staff_supplemental_proposal",
    "awaiting_acceptance",
    actor,
    {
      category: input.category,
      fee_delta_cents: input.fee_delta_cents,
      responsibility_party: effectiveResponsibility,
      execution_stage: liveStage,
      quote_expires_at: quoteExpiresAt,
    },
  );

  await audit(
    db,
    actor,
    "staff_instruction_proposed",
    "order_inspection_instructions",
    instructionId,
    {
      order_id: order.id,
      category: input.category,
      fee_delta_cents: input.fee_delta_cents,
      ticket_id: ticketId,
    },
  );

  return {
    id: instructionId,
    public_no: publicNo,
    ticket_id: ticketId,
    status: "awaiting_acceptance" as const,
    initiated_by_side: "staff" as const,
    version: 2,
    revision: 1,
    fee_delta_cents: input.fee_delta_cents,
    executable_assessment: executability,
    quote_expires_at: quoteExpiresAt,
  };
}
