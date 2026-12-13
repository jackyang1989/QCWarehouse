import { instructionDeltaSchema, planInstructionDelta, requirePreInspectionDelta, reserveInstructionPlan, validateProcedureTerms, verifyInstructionPlan } from "./instruction-delta";
import {
  hasInstructionTarget, instructionModules, loadScopedOrderTasks, measurementPointChanges,
  sizeChartOrderSql, taskMatchesInstructionScope, type InstructionScope,
} from "./instruction-scope";
import { z } from "zod";
import type { DB } from "../db";
import { verifySemanticFactIntegrity, type SemanticViolation } from "./ai-semantic-guard";
import { enqueueTranslationJob } from "./ai-translation-service";
import { requireStaffMfa } from "./auth";
import { instructionChargeJoins, instructionPaymentSql } from "./customer-order-actions";
import { audit, code, event, guard, lock, one, organization, Problem, revision as assertRevision, role, uuid, type Actor } from "./common";
const id = z.uuid();
import { resolveFrozenMerchantBinding } from "./commerce-checkout";
import { emitCommunicationEvent, resolveRecipientLocale } from "./communications";
import { normalizeLocaleTag, type EnabledLocale } from "./locale-contract";
import { requireStaffPermission } from "./rbac-admin";
import { staffAccess } from "./staff-access";
import { operationNoteLimit } from "./order-note-limits";

export const INSTRUCTION_CATEGORIES = [
  "general_note",
  "material_supplement",
  "spec_correction",
  "paid_scope_change",
  "benchmark_change",
  "platform_correction",
] as const;
export type InstructionCategory = (typeof INSTRUCTION_CATEGORIES)[number];

export const INSTRUCTION_TARGET_SCOPES = [
  "order",
  "service_group",
  "order_line",
  "expected_item",
  "comparison_group",
  "module",
] as const;
export type InstructionTargetScope = (typeof INSTRUCTION_TARGET_SCOPES)[number];

export const INSTRUCTION_DECLINE_EXITS = [
  "keep_original_scope",
  "cancel_affected_scope",
  "request_return_exit",
  "withdraw_request",
] as const;

export const INSTRUCTION_EXECUTABILITY = [
  "executable_as_is",
  "executable_with_fee",
  "requires_new_retest",
  "post_publish_revision_only",
  "not_executable_out_of_capability",
] as const;

export const createOrderInstructionSchema = z
  .object({
    body: z.string().trim().min(2).max(2000),
    category: z.enum(INSTRUCTION_CATEGORIES).default("general_note"),
    target_scope_type: z.enum(INSTRUCTION_TARGET_SCOPES).default("order"),
    service_group_id: id.nullable().optional(),
    order_line_id: id.nullable().optional(),
    expected_item_id: id.nullable().optional(),
    target_sku_ref: z.string().trim().max(120).nullable().optional(),
    target_module_code: z.string().trim().max(120).nullable().optional(),
    measurement_spec_version_id: id.nullable().optional(),
    attachment_media_ids: z.array(id).max(12).default([]),
    source_locale: z.enum(["en-US", "zh-CN"]).optional(),
    objective_measurement_only: z.boolean().default(false),
    destructive_test_risk: z.boolean().default(false),
  })
  .strict();

export const clarifyInstructionSchema = z
  .object({
    expected_revision: z.number().int().min(1).optional(),
    response_text: z.string().trim().min(2).max(2000),
    source_locale: z.enum(["en-US", "zh-CN"]).optional(),
    measurement_spec_version_id: id.nullable().optional(),
    attachment_media_ids: z.array(id).max(12).default([]),
    objective_measurement_only: z.boolean().optional(),
    destructive_test_risk: z.boolean().optional(),
  })
  .strict();

export const authorizeInstructionSchema = z
  .object({
    decision: z.enum(["accept", "decline"]),
    expected_version: z.number().int().min(1),
    confirm_high_risk: z.boolean().default(false),
    confirm_destructive: z.boolean().default(false),
    confirm_objective_only: z.boolean().default(false),
    confirm_post_publish_revision: z.boolean().default(false),
    exit_action: z.enum(INSTRUCTION_DECLINE_EXITS).optional(),
    decline_reason: z.string().trim().max(1000).optional(),
  })
  .strict();

export const cancelInstructionSchema = z
  .object({
    expected_revision: z.number().int().min(1).optional(),
    reason: z.string().trim().max(500).optional(),
  })
  .strict();

export const staffSaveTranslationSchema = z
  .object({
    direction: z.enum(["customer_to_staff", "staff_to_customer"]).default("customer_to_staff"),
    translated_text: z.string().trim().min(1).max(4000),
    target_locale: z.enum(["en-US", "zh-CN"]).optional(),
    confirm_translation: z.boolean().default(true),
  })
  .strict();

export const staffClarificationSchema = z
  .object({
    expected_revision: z.number().int().min(1).optional(),
    reasons: z.array(z.string().trim().min(2).max(80)).min(1).max(8),
    prompt_en: z.string().trim().min(2).max(2000),
    prompt_zh: z.string().trim().min(2).max(2000).optional(),
    offer_objective_measurement_only: z.boolean().default(false),
  })
  .strict();

export const staffAssessInstructionSchema = z
  .object({
    expected_revision: z.number().int().min(1).optional(),
    action: z.enum(["approve_now", "send_for_customer_authorization", "reject"]),
    category: z.enum(INSTRUCTION_CATEGORIES).optional(),
    executable_assessment: z.enum(INSTRUCTION_EXECUTABILITY),
    responsibility_party: z.enum(["customer_requested", "platform_error", "shared_clarification"]).default("customer_requested"),
    fee_delta_cents: z.number().int().min(-10_000_000).max(10_000_000).default(0),
    fee_waiver_approved: z.boolean().default(false),
    fee_waiver_reason: z.string().trim().max(500).optional(),
    sla_impact_business_days: z.number().int().min(-30).max(90).default(0),
    retest_required: z.boolean().default(false),
    objective_measurement_only: z.boolean().optional(),
    destructive_test_risk: z.boolean().optional(),
    high_risk_flags: z.array(z.string().trim().min(2).max(80)).default([]),
    risk_summary_en: z.string().trim().max(1500).nullable().optional(),
    risk_summary_zh: z.string().trim().max(1500).nullable().optional(),
    assessment_note_en: z.string().trim().min(2).max(2000),
    assessment_note_zh: z.string().trim().max(2000).optional(),
    proposed_scope_delta: instructionDeltaSchema.default({}),
    quote_expires_in_hours: z.number().int().min(1).max(720).default(72),
  })
  .strict();

export const staffSupersedeInstructionSchema = z
  .object({
    expected_revision: z.number().int().min(1).optional(),
    reason: z.string().trim().min(2).max(1000),
    new_body: z.string().trim().min(2).max(2000).optional(),
  })
  .strict();

function inferTextLocale(text: string, hint?: string | null): EnabledLocale {
  const norm = normalizeLocaleTag(hint);
  if (norm === "zh-CN") return "zh-CN";
  if (norm === "en-US") return "en-US";
  return /[\u4e00-\u9fff]/.test(text) ? "zh-CN" : "en-US";
}

export function isHighRiskInstruction(row: {
  category: string;
  fee_delta_cents: number;
  destructive_test_risk: boolean;
  objective_measurement_only: boolean;
  retest_required: boolean;
  post_publish_revision_required: boolean;
  high_risk_flags?: string[];
}): boolean {
  return (
    ["paid_scope_change", "benchmark_change", "spec_correction"].includes(row.category) ||
    Number(row.fee_delta_cents ?? 0) !== 0 ||
    Boolean(row.destructive_test_risk) ||
    Boolean(row.objective_measurement_only) ||
    Boolean(row.retest_required) ||
    Boolean(row.post_publish_revision_required) ||
    (Array.isArray(row.high_risk_flags) && row.high_risk_flags.length > 0)
  );
}

async function supportQueueRecipients(db: DB) {
  const { rows } = await db.query<{ user_id: string }>(
    `SELECT distinct sr.user_id
     FROM staff_roles sr
     JOIN users u ON u.id = sr.user_id
     WHERE sr.role IN ('support', 'super_admin') AND u.status = 'active'`,
  );
  return rows.map((r) => ({ userId: r.user_id, kind: "staff" as const }));
}

export async function validateOwnedAttachments(db: DB, orgId: string, mediaIds: readonly string[]) {
  if (!mediaIds.length) return [];
  const deduped = [...new Set(mediaIds)];
  const rows = (
    await db.query<{ id: string }>(
      `SELECT id FROM media_assets WHERE id = ANY($1::uuid[]) AND org_id = $2 AND status = 'ready'`,
      [deduped, orgId],
    )
  ).rows;
  guard(
    rows.length === deduped.length,
    "MEDIA_NOT_FOUND",
    "One or more attachment media assets are missing, unready, or do not belong to your organization.",
    404,
  );
  return deduped;
}

export async function validateScopeTargetsAndComputeSpecDiff(
  db: DB,
  orgId: string,
  orderId: string,
  input: InstructionScope & {
    target_scope_type: InstructionTargetScope;
    measurement_spec_version_id?: string | null;
  },
) {
  guard(hasInstructionTarget(input), "VALIDATION_FAILED", "Select the exact target for this instruction.", 422);
  let resolvedLineId = input.order_line_id ?? null;
  if (input.expected_item_id) {
    const item = (await db.query<{ order_line_id: string }>(
      `select e.order_line_id from expected_items e join order_lines l on l.id=e.order_line_id
       where e.id=$1 and e.in_scope and l.order_id=$2 and l.org_id=$3`,
      [input.expected_item_id, orderId, orgId],
    )).rows[0];
    guard(item, "NOT_FOUND", "Expected item is unavailable for this order.", 404);
    guard(!resolvedLineId || resolvedLineId === item.order_line_id,
      "VALIDATION_FAILED", "This item does not belong to the selected order line.", 422);
    resolvedLineId = item.order_line_id;
  }

  let groupId: string | null = null;
  let frozenSpecId: string | null = null;
  if (resolvedLineId || input.service_group_id) {
    const lines = (await db.query<{
      id: string; service: string; group_id: string | null; frozen_spec_id: string | null;
      attributes: Record<string, unknown>;
    }>(
      `select l.id, st.code service, g.id group_id, l.options->>'measurement_spec_version_id' frozen_spec_id,
              l.attributes
       from order_lines l join orders o on o.id=l.order_id and o.org_id=l.org_id
       join service_offers so on so.id=l.offer_id join service_types st on st.id=so.service_type_id
       left join commerce_service_groups g on g.id::text=l.options->>'service_group_id'
         and g.org_id=o.org_id and g.converted_order_id=o.id and g.cart_id=o.commerce_cart_id
       where l.order_id=$1 and l.org_id=$2 and ($3::uuid is null or l.id=$3)
         and ($4::uuid is null or g.id=$4)`,
      [orderId, orgId, resolvedLineId, input.service_group_id ?? null],
    )).rows;
    guard(lines.length === 1, "NOT_FOUND", "No matching order line or converted service group.", 404);
    const line = lines[0];
    resolvedLineId = line.id;
    groupId = line.group_id;
    frozenSpecId = line.frozen_spec_id;
    if (input.target_scope_type === "comparison_group") {
      guard(["compare", "reference_match"].includes(line.service),
        "VALIDATION_FAILED", "Choose a comparison or reference matching line.", 422);
    }
    if (input.target_scope_type === "module") {
      guard(instructionModules(line.attributes).includes(input.target_module_code!),
        "VALIDATION_FAILED", "Choose a module purchased for this order line.", 422);
    }
  }
  if (input.target_sku_ref) {
    const found = await db.query(
      `select 1 from order_lines l join expected_items e on e.order_line_id=l.id and e.in_scope
       left join order_line_item_links a on a.expected_item_id=e.id and a.org_id=l.org_id and a.unlinked_at is null
       left join warehouse_items w on w.id=a.item_id and w.org_id=l.org_id
       where l.order_id=$1 and l.org_id=$2 and ($3::uuid is null or l.id=$3) and ($4::uuid is null or e.id=$4)
         and upper(trim($5::text)) in (upper(trim(e.declared_fields->>'sku_code')),upper(trim(w.actual_attributes->>'sku_code')))
       limit 1`, [orderId, orgId, resolvedLineId, input.expected_item_id ?? null, input.target_sku_ref],
    );
    guard(found.rows.length, "VALIDATION_FAILED", "The selected SKU is not in this scope.", 422);
  }

  let previousSpecId: string | null = null;
  let specDiffSummary: Record<string, unknown> = {};
  if (input.measurement_spec_version_id) {
    const nextSpec = (
      await db.query<{
        id: string;
        spec_code: string;
        version_no: number;
        status: string;
        unit: string;
        measurement_basis: string;
        evaluation_mode: string;
        parent_spec_version_id: string | null;
        rows: Array<Record<string, unknown>>;
      }>(
        `SELECT id, spec_code, version_no, status, unit, measurement_basis, evaluation_mode, parent_spec_version_id, rows
         FROM measurement_spec_versions s
         WHERE s.id = $1 AND s.org_id = $2 AND ${sizeChartOrderSql("$3")}
           AND (s.service_group_id IS NULL OR s.service_group_id = $4::uuid)
         FOR SHARE OF s`,
        [input.measurement_spec_version_id, orgId, orderId, groupId],
      )
    ).rows[0];
    guard(nextSpec, "NOT_FOUND", "Measurement specification version not found.", 404);
    guard(
      nextSpec.status === "confirmed",
      "VALIDATION_FAILED",
      "Only confirmed measurement specification versions can be attached to an instruction.",
      422,
    );

    if (nextSpec.parent_spec_version_id) {
      previousSpecId = nextSpec.parent_spec_version_id;
    } else if (frozenSpecId && frozenSpecId !== nextSpec.id) {
      previousSpecId = frozenSpecId;
    }

    if (previousSpecId) {
      const prevSpec = (
        await db.query<{
          id: string;
          spec_code: string;
          version_no: number;
          unit: string;
          measurement_basis: string;
          evaluation_mode: string;
          rows: Array<Record<string, unknown>>;
        }>(
          `SELECT id, spec_code, version_no, unit, measurement_basis, evaluation_mode, rows
           FROM measurement_spec_versions WHERE id = $1 AND org_id = $2`,
          [previousSpecId, orgId],
        )
      ).rows[0];

      if (prevSpec) {
        const changedPoints = measurementPointChanges(
          Array.isArray(prevSpec.rows) ? prevSpec.rows : [],
          Array.isArray(nextSpec.rows) ? nextSpec.rows : [],
        );
        specDiffSummary = {
          previous_spec_id: prevSpec.id,
          previous_version_no: prevSpec.version_no,
          next_spec_id: nextSpec.id,
          next_version_no: nextSpec.version_no,
          unit_changed: prevSpec.unit !== nextSpec.unit ? { from: prevSpec.unit, to: nextSpec.unit } : null,
          basis_changed:
            prevSpec.measurement_basis !== nextSpec.measurement_basis
              ? { from: prevSpec.measurement_basis, to: nextSpec.measurement_basis }
              : null,
          evaluation_mode_changed:
            prevSpec.evaluation_mode !== nextSpec.evaluation_mode
              ? { from: prevSpec.evaluation_mode, to: nextSpec.evaluation_mode }
              : null,
          changed_points: changedPoints,
        };
      }
    } else {
      specDiffSummary = {
        next_spec_id: nextSpec.id,
        next_version_no: nextSpec.version_no,
        spec_code: nextSpec.spec_code,
        unit: nextSpec.unit,
        point_count: Array.isArray(nextSpec.rows) ? nextSpec.rows.length : 0,
      };
    }
  }

  return { resolvedLineId, previousSpecId, specDiffSummary };
}

export async function detectOrderInstructionExecutionStage(
  db: DB,
  orderId: string,
  orderState: string,
  scope: InstructionScope,
): Promise<"pre_inspection" | "inspection_started" | "qa_submitted" | "report_published"> {
  const publishedReport = (
    await db.query<{ id: string }>(
      `SELECT r.id
       FROM reports r
       LEFT JOIN report_versions rv ON rv.report_id = r.id
       WHERE r.order_id = $1 AND (r.published_version IS NOT NULL OR rv.state = 'published')
       LIMIT 1`,
      [orderId],
    )
  ).rows[0];
  if (publishedReport || ["report_published", "completed", "closed"].includes(orderState)) {
    return "report_published";
  }

  const scopedTasks = (await loadScopedOrderTasks(db, orderId)).filter(task => taskMatchesInstructionScope(task, scope));

  if (scopedTasks.some((t) => t.state === "SUBMITTED" || t.state === "QA_APPROVED")) {
    return "qa_submitted";
  }
  if (scopedTasks.some((t) => t.state === "ASSIGNED" || t.state === "IN_PROGRESS")) {
    return "inspection_started";
  }
  return "pre_inspection";
}

export async function appendInstructionVersion(
  db: DB,
  instructionId: string,
  orgId: string,
  eventType: string,
  statusSnapshot: string,
  actor: Actor | null,
  snapshot: Record<string, unknown>,
) {
  const nextVer = (
    await db.query<{ v: number }>(
      `SELECT coalesce(max(version), 0)::int + 1 AS v
       FROM order_instruction_versions
       WHERE instruction_id = $1`,
      [instructionId],
    )
  ).rows[0]!.v;

  await db.query(
    `INSERT INTO order_instruction_versions
       (instruction_id, org_id, version, event_type, status_snapshot, actor_id, actor_role, snapshot)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8::jsonb)`,
    [
      instructionId,
      orgId,
      nextVer,
      eventType,
      statusSnapshot,
      actor?.id ?? null,
      actor ? (actor.kind === "customer" ? "customer" : actor.roles.join(",")) : "system",
      JSON.stringify(snapshot),
    ],
  );
  return nextVer;
}

async function tryNonBlockingAiTranslation(
  db: DB,
  actor: Actor,
  params: {
    instructionId: string;
    orgId: string;
    purposeCode: "INSPECTION_REQUIREMENT_TRANSLATE" | "SUPPORT_OUTBOUND_TRANSLATE";
    sourceText: string;
    sourceLocale: EnabledLocale;
    targetLocale: EnabledLocale;
    idempotencySuffix: string;
  },
): Promise<{ status: "same_locale" | "pending" | "manual_required"; jobId: string | null }> {
  if (params.sourceLocale === params.targetLocale) {
    return { status: "same_locale", jobId: null };
  }
  const sp = `sp_instr_tr_${uuid().replace(/-/g, "").slice(0, 12)}`;
  await db.query(`SAVEPOINT ${sp}`);
  try {
    const res = await enqueueTranslationJob(db, actor, {
      idempotency_key: `instr:${params.instructionId}:${params.idempotencySuffix}`,
      purpose_code: params.purposeCode,
      tenant_scope_key: `org:${params.orgId}`,
      entity_type: "order_inspection_instructions",
      entity_id: params.instructionId,
      source_locale: params.sourceLocale,
      target_locale: params.targetLocale,
      cost_center: "order",
      cost_attribution_id: params.instructionId,
      items: [
        {
          field_id: params.purposeCode === "INSPECTION_REQUIREMENT_TRANSLATE" ? "original_text" : "assessment_note",
          source_revision: 1,
          source_text: params.sourceText,
          placeholders: [],
        },
      ],
    });
    await db.query(`RELEASE SAVEPOINT ${sp}`);
    return { status: "pending", jobId: String(res.job.id) };
  } catch {
    await db.query(`ROLLBACK TO SAVEPOINT ${sp}`);
    await db.query(`RELEASE SAVEPOINT ${sp}`);
    return { status: "manual_required", jobId: null };
  }
}

export async function submitOrderInstruction(
  db: DB,
  actor: Actor,
  orderId: string,
  rawInput: unknown,
  options?: { allowBlankLegacyCompat?: boolean },
) {
  const input = createOrderInstructionSchema.parse(rawInput);
  void options;
  const orgId = organization(actor);
  await lock(db, "org:" + orgId);

  const order = (
    await db.query<{
      id: string;
      public_no: string;
      org_id: string;
      state: string;
      revision: number;
      price_cents: number | null;
      currency: string;
      created_by: string;
      merchant_instance_id: string | null;
      legal_entity_id: string | null;
    }>(
      `SELECT id, public_no, org_id, state, revision, price_cents, currency, created_by,
              merchant_instance_id, legal_entity_id
       FROM orders WHERE id = $1 AND org_id = $2 FOR UPDATE`,
      [orderId, orgId],
    )
  ).rows[0];
  guard(order, "NOT_FOUND", "Order not found.", 404);
  guard(
    !["draft", "closed", "cancelled"].includes(order.state),
    "ORDER_INSTRUCTION_UNAVAILABLE",
    "This order is unavailable for inspection instruction requests.",
    409,
  );

  const mediaIds = await validateOwnedAttachments(db, orgId, input.attachment_media_ids);
  const { resolvedLineId, previousSpecId, specDiffSummary } = await validateScopeTargetsAndComputeSpecDiff(
    db,
    orgId,
    orderId,
    input,
  );
  const executionStage = await detectOrderInstructionExecutionStage(db, orderId, order.state, {
    ...input,
    order_line_id: resolvedLineId,
  });

  const origLocale = inferTextLocale(input.body, input.source_locale);
  const staffLocale: EnabledLocale = "zh-CN";
  const ticketId = uuid();
  const ticketPublicNo = code("C-");
  const instructionId = uuid();
  const instructionPublicNo = code("INS-");

  const ticketRow = await one<{ id: string; public_no: string; state: string }>(
    db,
    `INSERT INTO tickets
       (id, public_no, org_id, order_id, category, subject, next_action_at, details, original_locale, source_channel)
     VALUES ($1, $2, $3, $4, 'non_standard_quote', 'Additional inspection instructions',
       now() + interval '24 hours', $5::jsonb, $6, 'portal')
     RETURNING id, public_no, state`,
    [
      ticketId,
      ticketPublicNo,
      orgId,
      orderId,
      JSON.stringify({
        order_instruction: true,
        instruction_id: instructionId,
        instruction_public_no: instructionPublicNo,
        category: input.category,
      }),
      origLocale,
    ],
  );

  await db.query(
    `INSERT INTO ticket_events
       (id, ticket_id, actor_type, actor_id, kind, body, media_ids, original_locale)
     VALUES ($1, $2, 'customer', $3, 'message', $4, $5::uuid[], $6)`,
    [uuid(), ticketId, actor.id, input.body, mediaIds, origLocale],
  );

  const tr = await tryNonBlockingAiTranslation(db, actor, {
    instructionId,
    orgId,
    purposeCode: "INSPECTION_REQUIREMENT_TRANSLATE",
    sourceText: input.body,
    sourceLocale: origLocale,
    targetLocale: staffLocale,
    idempotencySuffix: "v1-staff",
  });

  const staffTrLocale = staffLocale;
  const staffTrText = origLocale === staffLocale ? input.body : null;
  const staffTrSource = origLocale === staffLocale ? "same_locale" : null;
  const staffTrConfirmedBy = origLocale === staffLocale ? actor.id : null;
  const staffTrConfirmedAt = origLocale === staffLocale ? new Date().toISOString() : null;

  const origScopeSnap = {
    order_public_no: order.public_no,
    order_state: order.state,
    order_revision: order.revision,
    order_price_cents: order.price_cents,
    target_scope_type: input.target_scope_type,
    service_group_id: input.service_group_id ?? null,
    order_line_id: resolvedLineId,
    expected_item_id: input.expected_item_id ?? null,
    target_sku_ref: input.target_sku_ref ?? null,
    target_module_code: input.target_module_code ?? null,
    execution_stage_at_submission: executionStage,
  };

  await db.query(
    `INSERT INTO order_inspection_instructions (
       id, public_no, org_id, order_id, ticket_id, category, target_scope_type,
       service_group_id, order_line_id, expected_item_id, target_sku_ref, target_module_code,
       previous_measurement_spec_version_id, measurement_spec_version_id, spec_diff_summary,
       attachment_media_ids, original_text, original_locale,
       staff_translation_locale, staff_translation_text, staff_translation_source,
       staff_translation_status, staff_translation_job_id,
       staff_translation_confirmed_by, staff_translation_confirmed_at,
       objective_measurement_only, destructive_test_risk,
       status, execution_stage_at_assessment, original_scope_snapshot, created_by
     ) VALUES (
       $1, $2, $3, $4, $5, $6, $7,
       $8, $9, $10, $11, $12,
       $13, $14, $15::jsonb,
       $16::uuid[], $17, $18,
       $19, $20, $21,
       $22, $23,
       $24, $25,
       $26, $27,
       'requested', $28, $29::jsonb, $30
     )`,
    [
      instructionId,
      instructionPublicNo,
      orgId,
      orderId,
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
      input.body,
      origLocale,
      staffTrLocale,
      staffTrText,
      staffTrSource,
      tr.status,
      tr.jobId,
      staffTrConfirmedBy,
      staffTrConfirmedAt,
      input.objective_measurement_only,
      input.destructive_test_risk,
      executionStage,
      JSON.stringify(origScopeSnap),
      actor.id,
    ],
  );

  await appendInstructionVersion(db, instructionId, orgId, "requested", "requested", actor, {
    category: input.category,
    target_scope_type: input.target_scope_type,
    original_text: input.body,
    original_locale: origLocale,
    measurement_spec_version_id: input.measurement_spec_version_id ?? null,
    spec_diff_summary: specDiffSummary,
    execution_stage: executionStage,
  });

  await audit(db, actor, "create_ticket", "tickets", ticketId, {
    order_instruction: true,
    instruction_id: instructionId,
    category: input.category,
  });

  const staffRecipients = await supportQueueRecipients(db);
  if (staffRecipients.length > 0) {
    await emitCommunicationEvent(db, {
      sourceKind: "auto_event",
      eventType: "ticket.created",
      entityType: "tickets",
      entityId: ticketId,
      orderId,
      orderPublicNo: order.public_no,
      dedupeKey: `ticket.created:${ticketId}`,
      metadata: {
        ticket_id: ticketId,
        public_no: ticketPublicNo,
        category: "non_standard_quote",
        instruction_id: instructionId,
      },
      createdBy: actor.id,
      channels: ["in_app"],
      recipients: staffRecipients,
    });
  }

  return {
    id: ticketRow.id,
    public_no: ticketRow.public_no,
    state: ticketRow.state,
    instruction_id: instructionId,
    instruction_public_no: instructionPublicNo,
    instruction_status: "requested" as const,
    translation_status: tr.status,
  };
}

export async function saveManualInstructionTranslation(
  db: DB,
  actor: Actor,
  instructionId: string,
  rawInput: unknown,
) {
  await requireStaffPermission(db, actor, "orders.instructions_manage");
  const input = staffSaveTranslationSchema.parse(rawInput);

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

  let sourceText: string;
  let sourceLocale: EnabledLocale;
  let defaultTargetLocale: EnabledLocale;

  if (input.direction === "customer_to_staff") {
    sourceText = instr.clarification_response
      ? `${String(instr.original_text)}\n${String(instr.clarification_response)}`
      : String(instr.original_text);
    sourceLocale = (instr.original_locale as EnabledLocale) ?? "en-US";
    defaultTargetLocale = "zh-CN";
  } else {
    sourceText =
      instr.status === "clarification"
        ? String(instr.clarification_prompt_en ?? instr.clarification_prompt_zh ?? "")
        : String(instr.assessment_note_en ?? instr.assessment_note_zh ?? instr.clarification_prompt_en ?? instr.clarification_prompt_zh ?? "");
    guard(sourceText.trim().length > 0, "INVALID_REQUEST", "Assessment or clarification text is required before saving an outbound translation.", 422);
    sourceLocale = inferTextLocale(sourceText);
    defaultTargetLocale = sourceLocale === "zh-CN" ? "en-US" : "zh-CN";
  }

  const targetLocale = input.target_locale ?? defaultTargetLocale;
  const integrity: { ok: boolean; violations: SemanticViolation[] } = verifySemanticFactIntegrity({
    sourceText,
    candidateText: input.translated_text,
  });

  if (input.confirm_translation && !integrity.ok) {
    throw new Problem(
      "TRANSLATION_FACT_INTEGRITY_FAILED",
      `Translation fact guard rejected confirmation: ${integrity.violations.map((v) => v.message).join("; ")}`,
      422,
    );
  }

  const highRisk = isHighRiskInstruction({
    category: instr.category,
    fee_delta_cents: Number(instr.fee_delta_cents ?? 0),
    destructive_test_risk: Boolean(instr.destructive_test_risk),
    objective_measurement_only: Boolean(instr.objective_measurement_only),
    retest_required: Boolean(instr.retest_required),
    post_publish_revision_required: Boolean(instr.post_publish_revision_required),
    high_risk_flags: instr.high_risk_flags,
  });

  const trId = uuid();
  await db.query(
    `INSERT INTO order_instruction_translations (
       id, instruction_id, org_id, direction, source_version,
       source_locale, target_locale, source_text, translated_text,
       translation_source, fact_check_passed, fact_check_issues, high_risk,
       confirmed_by, confirmed_at, created_by
     ) VALUES (
       $1, $2, $3, $4, $5,
       $6, $7, $8, $9,
       'manual', $10, $11::jsonb, $12,
       $13, $14, $15
     )`,
    [
      trId,
      instructionId,
      instr.org_id,
      input.direction,
      Number(instr.version ?? 1),
      sourceLocale,
      targetLocale,
      sourceText,
      input.translated_text,
      integrity.ok,
      JSON.stringify(integrity.violations),
      highRisk,
      input.confirm_translation ? actor.id : null,
      input.confirm_translation ? new Date().toISOString() : null,
      actor.id,
    ],
  );

  const nextTrStatus = input.confirm_translation ? "confirmed" : "ai_draft";
  if (input.direction === "customer_to_staff") {
    await db.query(
      `UPDATE order_inspection_instructions
       SET staff_translation_locale = $2,
           staff_translation_text = $3,
           staff_translation_source = 'manual',
           staff_translation_status = $4,
           staff_translation_fact_issues = $5::jsonb,
           staff_translation_confirmed_by = $6,
           staff_translation_confirmed_at = $7,
           revision = revision + 1,
           updated_at = now()
       WHERE id = $1`,
      [
        instructionId,
        targetLocale,
        input.translated_text,
        nextTrStatus,
        JSON.stringify(integrity.violations),
        input.confirm_translation ? actor.id : null,
        input.confirm_translation ? new Date().toISOString() : null,
      ],
    );
  } else {
    await db.query(
      `UPDATE order_inspection_instructions
       SET customer_assessment_locale = $2,
           customer_assessment_translation = $3,
           customer_assessment_translation_status = $4,
           customer_assessment_translation_confirmed_by = $5,
           customer_assessment_translation_confirmed_at = $6,
           revision = revision + 1,
           updated_at = now()
       WHERE id = $1`,
      [
        instructionId,
        targetLocale,
        input.translated_text,
        nextTrStatus,
        input.confirm_translation ? actor.id : null,
        input.confirm_translation ? new Date().toISOString() : null,
      ],
    );
  }

  await appendInstructionVersion(
    db,
    instructionId,
    instr.org_id,
    input.confirm_translation ? "translation_confirmed" : "translation_draft_saved",
    instr.status,
    actor,
    {
      translation_id: trId,
      direction: input.direction,
      target_locale: targetLocale,
      fact_check_passed: integrity.ok,
      confirmed: input.confirm_translation,
    },
  );

  await audit(db, actor, "instruction_translation_saved", "order_inspection_instructions", instructionId, {
    translation_id: trId,
    direction: input.direction,
    confirmed: input.confirm_translation,
  });

  return {
    translation_id: trId,
    direction: input.direction,
    target_locale: targetLocale,
    status: nextTrStatus,
    fact_check_passed: integrity.ok,
    violations: integrity.violations,
  };
}

export async function requestInstructionClarification(
  db: DB,
  actor: Actor,
  instructionId: string,
  rawInput: unknown,
) {
  await requireStaffPermission(db, actor, "orders.instructions_manage");
  const input = staffClarificationSchema.parse(rawInput);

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
  if (input.expected_revision !== undefined) {
    assertRevision(Number(instr.revision), input.expected_revision);
  }
  guard(
    ["requested", "clarification", "assessed"].includes(String(instr.status)),
    "INSTRUCTION_NOT_ACTIONABLE",
    `Cannot request clarification while instruction is in status '${String(instr.status)}'.`,
    409,
  );

  await db.query(
    `UPDATE order_inspection_instructions
     SET status = 'clarification',
         clarification_reasons = $2::text[],
         clarification_prompt_en = $3,
         clarification_prompt_zh = $4,
         clarification_requested_by = $5,
         clarification_requested_at = now(),
         objective_measurement_only = CASE WHEN $6 THEN true ELSE objective_measurement_only END,
         revision = revision + 1,
         updated_at = now()
     WHERE id = $1`,
    [
      instructionId,
      input.reasons,
      input.prompt_en,
      input.prompt_zh ?? null,
      actor.id,
      input.offer_objective_measurement_only,
    ],
  );

  if (instr.ticket_id) {
    await db.query(
      `INSERT INTO ticket_events (id, ticket_id, actor_type, actor_id, kind, body, original_locale)
       VALUES ($1, $2, 'staff', $3, 'message', $4, 'en-US')`,
      [uuid(), instr.ticket_id, actor.id, input.prompt_en],
    );
    await db.query(
      `UPDATE tickets SET state = 'waiting_customer', next_action_at = now() + interval '48 hours', revision = revision + 1 WHERE id = $1`,
      [instr.ticket_id],
    );
  }

  await appendInstructionVersion(db, instructionId, instr.org_id, "clarification_requested", "clarification", actor, {
    reasons: input.reasons,
    prompt_en: input.prompt_en,
    prompt_zh: input.prompt_zh ?? null,
    offer_objective_measurement_only: input.offer_objective_measurement_only,
  });

  await audit(db, actor, "instruction_clarification_requested", "order_inspection_instructions", instructionId, {
    reasons: input.reasons,
  });

  return {
    id: instructionId,
    status: "clarification" as const,
    revision: Number(instr.revision) + 1,
  };
}

export async function respondToInstructionClarification(
  db: DB,
  actor: Actor,
  instructionId: string,
  rawInput: unknown,
) {
  const input = clarifyInstructionSchema.parse(rawInput);
  const orgId = organization(actor);
  await lock(db, "org:" + orgId);
  await lock(db, "order_instruction:" + instructionId);

  const instr = (
    await db.query<Record<string, any>>(
      `SELECT * FROM order_inspection_instructions WHERE id = $1 AND org_id = $2 FOR UPDATE`,
      [instructionId, orgId],
    )
  ).rows[0];
  guard(instr, "INSTRUCTION_NOT_FOUND", "Inspection instruction not found.", 404);
  if (input.expected_revision !== undefined) {
    assertRevision(Number(instr.revision), input.expected_revision);
  }
  guard(
    instr.status === "clarification",
    "INSTRUCTION_NOT_ACTIONABLE",
    `Clarification response is only accepted when instruction is awaiting clarification (current: '${String(instr.status)}').`,
    409,
  );

  const mediaIds = await validateOwnedAttachments(db, orgId, input.attachment_media_ids);
  const mergedMediaIds = [...new Set([...(instr.attachment_media_ids ?? []).map(String), ...mediaIds])];

  let prevSpecId = instr.previous_measurement_spec_version_id as string | null;
  let nextSpecId = instr.measurement_spec_version_id as string | null;
  let specDiffSummary = (instr.spec_diff_summary ?? {}) as Record<string, unknown>;
  if (input.measurement_spec_version_id) {
    const scopeCheck = await validateScopeTargetsAndComputeSpecDiff(db, orgId, String(instr.order_id), {
      target_scope_type: instr.target_scope_type,
      service_group_id: instr.service_group_id,
      order_line_id: instr.order_line_id,
      expected_item_id: instr.expected_item_id,
      target_module_code: instr.target_module_code,
      target_sku_ref: instr.target_sku_ref,
      measurement_spec_version_id: input.measurement_spec_version_id,
    });
    prevSpecId = scopeCheck.previousSpecId ?? prevSpecId;
    nextSpecId = input.measurement_spec_version_id;
    specDiffSummary = scopeCheck.specDiffSummary;
  }

  const origLocale = inferTextLocale(input.response_text, input.source_locale);
  const combinedForTranslation = `${String(instr.original_text)}\n[Clarification]: ${input.response_text}`;
  const tr = await tryNonBlockingAiTranslation(db, actor, {
    instructionId,
    orgId,
    purposeCode: "INSPECTION_REQUIREMENT_TRANSLATE",
    sourceText: combinedForTranslation,
    sourceLocale: origLocale,
    targetLocale: "zh-CN",
    idempotencySuffix: `clarify-r${Number(instr.revision) + 1}`,
  });

  await db.query(
    `UPDATE order_inspection_instructions
     SET status = 'requested',
         clarification_response = $2,
         clarification_responded_at = now(),
         previous_measurement_spec_version_id = $3,
         measurement_spec_version_id = $4,
         spec_diff_summary = $5::jsonb,
         attachment_media_ids = $6::uuid[],
         objective_measurement_only = COALESCE($7, objective_measurement_only),
         destructive_test_risk = COALESCE($8, destructive_test_risk),
         staff_translation_text = CASE WHEN $9::text = 'same_locale' THEN $10::text ELSE NULL END,
         staff_translation_source = CASE WHEN $9::text = 'same_locale' THEN 'same_locale' ELSE NULL END,
         staff_translation_status = $9::text,
         staff_translation_job_id = $11::uuid,
         staff_translation_confirmed_by = CASE WHEN $9::text = 'same_locale' THEN $12::uuid ELSE NULL END,
         staff_translation_confirmed_at = CASE WHEN $9::text = 'same_locale' THEN now() ELSE NULL END,
         version = version + 1,
         revision = revision + 1,
         updated_at = now()
     WHERE id = $1`,
    [
      instructionId,
      input.response_text,
      prevSpecId,
      nextSpecId,
      JSON.stringify(specDiffSummary),
      mergedMediaIds,
      input.objective_measurement_only ?? null,
      input.destructive_test_risk ?? null,
      tr.status,
      combinedForTranslation,
      tr.jobId,
      actor.id,
    ],
  );

  if (instr.ticket_id) {
    await db.query(
      `INSERT INTO ticket_events (id, ticket_id, actor_type, actor_id, kind, body, media_ids, original_locale)
       VALUES ($1, $2, 'customer', $3, 'message', $4, $5::uuid[], $6)`,
      [uuid(), instr.ticket_id, actor.id, input.response_text, mediaIds, origLocale],
    );
    await db.query(
      `UPDATE tickets SET state = 'waiting_internal', next_action_at = now() + interval '24 hours', revision = revision + 1 WHERE id = $1`,
      [instr.ticket_id],
    );
  }

  await appendInstructionVersion(db, instructionId, orgId, "clarification_responded", "requested", actor, {
    clarification_response: input.response_text,
    measurement_spec_version_id: nextSpecId,
    objective_measurement_only: input.objective_measurement_only ?? instr.objective_measurement_only,
  });

  await audit(db, actor, "instruction_clarification_responded", "order_inspection_instructions", instructionId, {
    measurement_spec_version_id: nextSpecId,
  });

  return {
    id: instructionId,
    status: "requested" as const,
    version: Number(instr.version) + 1,
    revision: Number(instr.revision) + 1,
    translation_status: tr.status,
  };
}

export async function assessOrderInstruction(
  db: DB,
  actor: Actor,
  instructionId: string,
  rawInput: unknown,
  sessionHash?: string | null,
) {
  await requireStaffPermission(db, actor, "orders.instructions_manage");
  const input = staffAssessInstructionSchema.parse(rawInput);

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
  if (input.expected_revision !== undefined) {
    assertRevision(Number(instr.revision), input.expected_revision);
  }
  guard(
    ["requested", "clarification", "assessed"].includes(String(instr.status)),
    "INSTRUCTION_NOT_ACTIONABLE",
    `Cannot assess instruction while in status '${String(instr.status)}'.`,
    409,
  );

  const order = (
    await db.query<{ id: string; org_id: string; state: string; public_no: string; created_by: string; sla_due_at: string | null; paid_at: string | null }>(
      `SELECT id, org_id, state, public_no, created_by, sla_due_at, paid_at FROM orders WHERE id = $1 FOR UPDATE`,
      [instr.order_id],
    )
  ).rows[0];
  guard(order, "NOT_FOUND", "Order not found.", 404);

  const executionStage = await detectOrderInstructionExecutionStage(db, order.id, order.state, {
    target_scope_type: instr.target_scope_type,
    service_group_id: instr.service_group_id,
    order_line_id: instr.order_line_id,
    expected_item_id: instr.expected_item_id,
    target_module_code: instr.target_module_code,
    target_sku_ref: instr.target_sku_ref,
  });

  const nextCategory = input.category ?? String(instr.category);
  const platform=nextCategory==="platform_correction" || instr.category==="platform_correction" || input.responsibility_party==="platform_error";
  const responsibility=platform?"platform_error":input.responsibility_party;
  const nextObjective = input.objective_measurement_only ?? Boolean(instr.objective_measurement_only);
  const nextDestructive = input.destructive_test_risk ?? Boolean(instr.destructive_test_risk);
  const nextPostPublish = executionStage === "report_published";
  const nextRetestRequired =
    input.retest_required ||
    (executionStage !== "pre_inspection" && input.action !== "reject");

  const effectiveHighRiskFlags = [...new Set([
    ...input.high_risk_flags,
    ...(input.proposed_scope_delta.add_modules?["additional_checks"]:[]),
    ...(input.sla_impact_business_days?["deadline_change"]:[]),
    ...(instr.measurement_spec_version_id?["measurement_specification"]:[]),
    ...(input.retest_required?["retest_required"]:[]),
    ...(input.fee_delta_cents > 0 ? ["additional_charge"] : []),
    ...(input.fee_delta_cents < 0 ? ["refund_adjustment"] : []),
    ...(nextDestructive ? ["destructive_test"] : []),
    ...(nextObjective ? ["objective_measurement_only"] : []),
    ...(executionStage === "inspection_started" || executionStage === "qa_submitted" ? ["execution_already_underway"] : []),
    ...(nextPostPublish ? ["report_already_published"] : []),
  ])];

  const highRisk = isHighRiskInstruction({
    category: nextCategory,
    fee_delta_cents: input.fee_delta_cents,
    destructive_test_risk: nextDestructive,
    objective_measurement_only: nextObjective,
    retest_required: nextRetestRequired,
    post_publish_revision_required: nextPostPublish,
    high_risk_flags: effectiveHighRiskFlags,
  });

  if (input.action !== "reject") {
    guard(input.executable_assessment!=="not_executable_out_of_capability",
      "INSTRUCTION_NOT_APPLICABLE","Clarify or reject a request that cannot be performed.",409);
    validateProcedureTerms(input.proposed_scope_delta,nextCategory,input.fee_delta_cents,platform);
    if(input.action==="approve_now"&&!nextPostPublish) {
      guard(instr.category==="general_note"&&nextCategory==="general_note"&&input.executable_assessment==="executable_as_is"&&
        !instr.measurement_spec_version_id&&!input.sla_impact_business_days&&!input.retest_required&&!input.proposed_scope_delta.add_modules,
        "INSTRUCTION_REQUIRES_STRUCTURED_ASSESSMENT","Changes to the scope, schedule or criteria require customer authorization.",409);
    }
    // High-risk inbound translations from another language must be human-confirmed first (§65.11)
    if (highRisk && instr.staff_translation_status !== "same_locale" && !instr.staff_translation_confirmed_at) {
      throw new Problem(
        "HIGH_RISK_TRANSLATION_UNCONFIRMED",
        "Confirm the staff translation of this high-risk instruction before issuing an assessment or approval.",
        409,
      );
    }

    // Platform error may never charge an additional fee to the customer (§106 #5)
    if (platform) {
      guard(
        input.fee_delta_cents <= 0,
        "VALIDATION_FAILED",
        "Platform-error corrections cannot charge an additional fee to the customer.",
        422,
      );
    }

    if (input.fee_delta_cents !== 0 && !order.paid_at) {
      throw new Problem(
        "ORDER_NOT_PAID",
        "Complete base order payment before issuing a paid supplemental instruction charge or refund adjustment.",
        409,
      );
    }

    // Paid scope change waived to zero requires super_admin 15m MFA + explicit reason
    let waivedBy: string | null = instr.fee_waiver_approved_by ?? null;
    if (
      nextCategory === "paid_scope_change" &&
      input.fee_delta_cents === 0 &&
      !platform
    ) {
      if (!input.fee_waiver_approved) {
        throw new Problem(
          "FEE_WAIVER_APPROVAL_REQUIRED",
          "Zero-fee paid scope changes require authorized super_admin fee-waiver approval with recent MFA.",
          409,
        );
      }
      await requireStaffPermission(db, actor, "orders.instructions_fee_waive");
      guard(sessionHash, "STAFF_REAUTH_REQUIRED", "Recent staff MFA session is required for fee waiver approval.", 403);
      await requireStaffMfa(db, actor, sessionHash, 15);
      guard(
        !instr.assessed_by || String(instr.assessed_by) !== actor.id,
        "SELF_REVIEW_FORBIDDEN",
        "Fee waiver approval must be performed by a super_admin distinct from the prior assessor.",
        403,
      );
      guard(
        Boolean(input.fee_waiver_reason && input.fee_waiver_reason.trim().length >= 4),
        "VALIDATION_FAILED",
        "Provide a clear business reason for fee waiver approval.",
        422,
      );
      waivedBy = actor.id;
    }

    if (nextPostPublish && input.action === "approve_now") {
      throw new Problem(
        "REPORT_ALREADY_PUBLISHED_USE_REVISION",
        "Report is already published. Direct approval is blocked; route via customer authorization under post-publish revision (§91.6) or reject.",
        409,
      );
    }

    if (executionStage !== "pre_inspection" && input.action === "approve_now") {
      throw new Problem(
        "INSTRUCTION_REQUIRES_STRUCTURED_ASSESSMENT",
        "Inspection is already underway or submitted; send assessment for customer authorization rather than direct approval.",
        409,
      );
    }

    if (input.action === "approve_now") {
      guard(
        nextCategory === "general_note" &&
          input.fee_delta_cents === 0 &&
          effectiveHighRiskFlags.length === 0 &&
          !nextDestructive &&
          !nextObjective,
        "INSTRUCTION_REQUIRES_STRUCTURED_ASSESSMENT",
        "Instructions involving spec changes, benchmarks, fees, or risk flags require customer authorization.",
        409,
      );
    }

    requirePreInspectionDelta(input.proposed_scope_delta, input.sla_impact_business_days,
      nextRetestRequired || input.executable_assessment === "requires_new_retest",
      nextPostPublish || input.executable_assessment === "post_publish_revision_only");
    if (input.proposed_scope_delta.add_modules) {
      guard((input.fee_delta_cents > 0) === (input.executable_assessment === "executable_with_fee"),
        "VALIDATION_FAILED", "The procedure decision must agree with the quoted charge.", 422);
    }
    const {proposed}=await planInstructionDelta(db,order,instr as InstructionScope,input.proposed_scope_delta,input.sla_impact_business_days);
    const quoteExpiresAt =
      input.action === "send_for_customer_authorization"
        ? new Date(Date.now() + input.quote_expires_in_hours * 3600 * 1000).toISOString()
        : null;

    const customerLocale = await resolveRecipientLocale(db, order.created_by, "customer");
    let outboundTrStatus: string = "same_locale";
    let outboundTrText: string | null = input.assessment_note_en;
    let outboundTrJobId: string | null = null;
    let outboundConfirmedAt: string | null = new Date().toISOString();
    let outboundConfirmedBy: string | null = actor.id;

    const candZh = input.assessment_note_zh?.trim() ?? "";
    if (candZh.length > 0) {
      const outIntegrity = verifySemanticFactIntegrity({
        sourceText: input.assessment_note_en,
        candidateText: candZh,
      });
      if (!outIntegrity.ok) {
        throw new Problem(
          "TRANSLATION_FACT_INTEGRITY_FAILED",
          `Outbound Chinese assessment translation failed semantic fact check: ${outIntegrity.violations.map((v) => v.message).join("; ")}`,
          422,
        );
      }
    }

    if (customerLocale === "zh-CN") {
      if (candZh.length > 0) {
        await db.query(
          `INSERT INTO order_instruction_translations (
             id, instruction_id, org_id, direction, source_version,
             source_locale, target_locale, source_text, translated_text,
             translation_source, fact_check_passed, fact_check_issues, high_risk,
             confirmed_by, confirmed_at, created_by
           ) VALUES (
             $1, $2, $3, 'staff_to_customer', $4,
             'en-US', 'zh-CN', $5, $6,
             'manual', true, '[]'::jsonb, $7,
             $8, now(), $8
           )`,
          [uuid(), instructionId, instr.org_id, Number(instr.version ?? 1) + 1, input.assessment_note_en, candZh, highRisk, actor.id],
        );
        outboundTrStatus = "confirmed";
        outboundTrText = candZh;
      } else {
        const outTr = await tryNonBlockingAiTranslation(db, actor, {
          instructionId,
          orgId: String(instr.org_id),
          purposeCode: "SUPPORT_OUTBOUND_TRANSLATE",
          sourceText: input.assessment_note_en,
          sourceLocale: "en-US",
          targetLocale: "zh-CN",
          idempotencySuffix: `assess-out-v${Number(instr.version) + 1}`,
        });
        outboundTrStatus = outTr.status;
        outboundTrText = null;
        outboundTrJobId = outTr.jobId;
        outboundConfirmedAt = null;
        outboundConfirmedBy = null;
      }
    }

    // NOTE: approve_now transitions to `approved` ONLY — `applied` is strictly forbidden in TASK-209 (reserved for TASK-209B task binding)!
    const nextStatus = input.action === "approve_now" ? "approved" : "awaiting_acceptance";

    await db.query(
      `UPDATE order_inspection_instructions
       SET category = $2,
           status = $3::text,
           execution_stage_at_assessment = $4,
           executable_assessment = $5,
           responsibility_party = $6,
           retest_required = $7,
           post_publish_revision_required = $8,
           proposed_scope_delta = $9::jsonb,
           fee_delta_cents = $10,
           fee_waiver_approved_by = $11,
           fee_waiver_reason = $12,
           sla_impact_business_days = $13,
           objective_measurement_only = $14,
           destructive_test_risk = $15,
           high_risk_flags = $16::text[],
           risk_summary_en = $17,
           risk_summary_zh = $18,
           assessment_note_en = $19,
           assessment_note_zh = $20,
           quote_expires_at = $21,
           customer_assessment_locale = $22,
           customer_assessment_translation = $23,
           customer_assessment_translation_status = $24,
           customer_assessment_translation_job_id = $25,
           customer_assessment_translation_confirmed_by = $26,
           customer_assessment_translation_confirmed_at = $27,
           assessed_by = $28::uuid,
           assessed_at = now(),
           approved_by = CASE WHEN $3::text = 'approved' THEN $28::uuid ELSE NULL END,
           approved_at = CASE WHEN $3::text = 'approved' THEN now() ELSE NULL END,
           version = version + 1,
           revision = revision + 1,
           updated_at = now()
       WHERE id = $1`,
      [
        instructionId,
        nextCategory,
        nextStatus,
        executionStage,
        input.executable_assessment,
        responsibility,
        nextRetestRequired,
        nextPostPublish,
        JSON.stringify(proposed),
        input.fee_delta_cents,
        waivedBy,
        input.fee_waiver_reason ?? null,
        input.sla_impact_business_days,
        nextObjective,
        nextDestructive,
        effectiveHighRiskFlags,
        input.risk_summary_en ?? null,
        input.risk_summary_zh ?? null,
        input.assessment_note_en,
        input.assessment_note_zh ?? null,
        quoteExpiresAt,
        customerLocale,
        outboundTrText,
        outboundTrStatus,
        outboundTrJobId,
        outboundConfirmedBy,
        outboundConfirmedAt,
        actor.id,
      ],
    );

    if (instr.ticket_id) {
      await db.query(
        `INSERT INTO ticket_events (id, ticket_id, actor_type, actor_id, kind, body, original_locale)
         VALUES ($1, $2, 'staff', $3, 'message', $4, 'en-US')`,
        [uuid(), instr.ticket_id, actor.id, input.assessment_note_en],
      );
      if (nextStatus === "awaiting_acceptance") {
        await db.query(
          `UPDATE tickets SET state = 'waiting_customer', next_action_at = $2, revision = revision + 1 WHERE id = $1`,
          [instr.ticket_id, quoteExpiresAt ?? new Date(Date.now() + 72 * 3600 * 1000).toISOString()],
        );
      } else {
        await db.query(
          `UPDATE tickets
           SET state = 'resolved', resolved_at = now(), next_action_at = null,
               details = details || '{"order_instruction_decision":"confirmed"}'::jsonb,
               revision = revision + 1
           WHERE id = $1`,
          [instr.ticket_id],
        );
        await audit(db, actor, "customer_instruction_confirmed", "orders", order.id, {
          body: input.assessment_note_en,
          ticket_id: instr.ticket_id,
          instruction_id: instructionId,
        });
      }
    }

    await appendInstructionVersion(
      db,
      instructionId,
      String(instr.org_id),
      nextStatus === "approved" ? "approved_without_task_binding" : "assessed_awaiting_acceptance",
      nextStatus,
      actor,
      {
        execution_stage: executionStage,
        executable_assessment: input.executable_assessment,
        responsibility_party: responsibility,
        proposed_scope_delta: proposed,
        sla_impact_business_days: input.sla_impact_business_days,
        fee_delta_cents: input.fee_delta_cents,
        retest_required: nextRetestRequired,
        post_publish_revision_required: nextPostPublish,
        high_risk_flags: effectiveHighRiskFlags,
        quote_expires_at: quoteExpiresAt,
      },
    );

    await audit(db, actor, "instruction_assessed", "order_inspection_instructions", instructionId, {
      status: nextStatus,
      execution_stage: executionStage,
      fee_delta_cents: input.fee_delta_cents,
    });

    await emitCommunicationEvent(db, {
      sourceKind: "auto_event",
      eventType: "ticket.reply",
      entityType: "orders",
      entityId: order.id,
      orderId: order.id,
      orderPublicNo: order.public_no,
      dedupeKey: `instr.assess:${instructionId}:v${Number(instr.version) + 1}`,
      metadata: {
        instruction_id: instructionId,
        public_no: instr.public_no,
        status: nextStatus,
        fee_delta_cents: input.fee_delta_cents,
      },
      createdBy: actor.id,
      channels: ["in_app"],
      recipients: [{ userId: order.created_by, kind: "customer" }],
    });

    return {
      id: instructionId,
      status: nextStatus,
      execution_stage_at_assessment: executionStage,
      customer_assessment_locale: customerLocale,
      customer_assessment_translation_status: outboundTrStatus,
      version: Number(instr.version) + 1,
      revision: Number(instr.revision) + 1,
      quote_expires_at: quoteExpiresAt,
      applied: false,
    };
  }

  // Staff reject branch
  await db.query(
    `UPDATE order_inspection_instructions
     SET status = 'rejected',
         execution_stage_at_assessment = $2,
         executable_assessment = $3,
         assessment_note_en = $4,
         assessment_note_zh = $5,
         assessed_by = $6,
         assessed_at = now(),
         declined_at = now(),
         decline_reason = $4,
         version = version + 1,
         revision = revision + 1,
         updated_at = now()
     WHERE id = $1`,
    [
      instructionId,
      executionStage,
      input.executable_assessment,
      input.assessment_note_en,
      input.assessment_note_zh ?? null,
      actor.id,
    ],
  );

  if (instr.ticket_id) {
    await db.query(
      `INSERT INTO ticket_events (id, ticket_id, actor_type, actor_id, kind, body, original_locale)
       VALUES ($1, $2, 'staff', $3, 'message', $4, 'en-US')`,
      [uuid(), instr.ticket_id, actor.id, input.assessment_note_en],
    );
    await db.query(
      `UPDATE tickets
       SET state = 'resolved', resolved_at = now(), next_action_at = null,
           details = details || '{"order_instruction_decision":"declined"}'::jsonb,
           revision = revision + 1
       WHERE id = $1`,
      [instr.ticket_id],
    );
  }

  await appendInstructionVersion(db, instructionId, String(instr.org_id), "staff_rejected", "rejected", actor, {
    execution_stage: executionStage,
    executable_assessment: input.executable_assessment,
    reason: input.assessment_note_en,
  });

  await audit(db, actor, "instruction_rejected", "order_inspection_instructions", instructionId, {
    execution_stage: executionStage,
    executable_assessment: input.executable_assessment,
  });

  return {
    id: instructionId,
    status: "rejected" as const,
    execution_stage_at_assessment: executionStage,
    version: Number(instr.version) + 1,
    revision: Number(instr.revision) + 1,
    applied: false,
  };
}

export async function authorizeOrderInstruction(
  db: DB,
  actor: Actor,
  instructionId: string,
  rawInput: unknown,
) {
  const input = authorizeInstructionSchema.parse(rawInput);
  const orgId = organization(actor);
  await lock(db, "org:" + orgId);
  await lock(db, "order_instruction:" + instructionId);

  const instr = (
    await db.query<Record<string, any>>(
      `SELECT * FROM order_inspection_instructions WHERE id = $1 AND org_id = $2 FOR UPDATE`,
      [instructionId, orgId],
    )
  ).rows[0];
  guard(instr, "INSTRUCTION_NOT_FOUND", "Inspection instruction not found.", 404);
  guard(
    Number(instr.version) === input.expected_version,
    "INSTRUCTION_VERSION_STALE",
    "The instruction assessment or quote version changed. Reload before authorizing.",
    409,
  );
  guard(
    instr.status === "awaiting_acceptance",
    "INSTRUCTION_NOT_ACTIONABLE",
    `Instruction in status '${String(instr.status)}' cannot be authorized or declined.`,
    409,
  );

  const order = (
    await db.query<{
      id: string;
      public_no: string;
      state: string;
      revision: number;
      sla_due_at: string | null;
      merchant_instance_id: string | null;
      legal_entity_id: string | null;
      submission_snapshot: Record<string, any> | null;
    }>(
      `SELECT id, public_no, state, revision, sla_due_at, merchant_instance_id, legal_entity_id, submission_snapshot
       FROM orders WHERE id = $1 AND org_id = $2 FOR UPDATE`,
      [instr.order_id, orgId],
    )
  ).rows[0];
  guard(order, "NOT_FOUND", "Order not found.", 404);

  if (input.decision === "decline") {
    const exitAction = input.exit_action ?? "keep_original_scope";
    const nextStatus = exitAction === "withdraw_request" ? "cancelled" : "rejected";

    if (instr.supplemental_charge_item_id) {
      await db.query(
        `UPDATE charge_items SET voided_at = now() WHERE id = $1 AND applied_payment_id IS NULL AND voided_at IS NULL`,
        [instr.supplemental_charge_item_id],
      );
    }
    await db.query(
      `UPDATE order_blocks SET resolved_at = now()
       WHERE order_id = $1 AND reason = 'instruction_payment_pending' AND object_key = $2 AND resolved_at IS NULL`,
      [order.id, instructionId],
    );

    let followupTicketId: string | null = null;
    if (exitAction === "cancel_affected_scope" || exitAction === "request_return_exit") {
      followupTicketId = uuid();
      await db.query(
        `INSERT INTO tickets (id, public_no, org_id, order_id, category, subject, next_action_at, details, original_locale, source_channel)
         VALUES ($1, $2, $3, $4, 'return_info_incomplete', $5, now() + interval '24 hours', $6::jsonb, 'en-US', 'portal')`,
        [
          followupTicketId,
          code("C-"),
          orgId,
          order.id,
          exitAction === "cancel_affected_scope"
            ? "Instruction declined: cancel affected scope & refund review"
            : "Instruction declined: controlled pre-report return/exit request",
          JSON.stringify({
            instruction_id: instructionId,
            exit_action: exitAction,
            decline_reason: input.decline_reason ?? null,
          }),
        ],
      );
    }

    await db.query(
      `UPDATE order_inspection_instructions
       SET status = $2,
           decline_exit_action = $3,
           decline_reason = $4,
           declined_at = now(),
           authorized_by = $5,
           authorized_at = now(),
           refund_ticket_id = COALESCE(refund_ticket_id, $6),
           revision = revision + 1,
           updated_at = now()
       WHERE id = $1`,
      [instructionId, nextStatus, exitAction, input.decline_reason ?? null, actor.id, followupTicketId],
    );

    if (instr.ticket_id) {
      await db.query(
        `UPDATE tickets
         SET state = 'resolved', resolved_at = now(), next_action_at = null,
             details = details || '{"order_instruction_decision":"declined"}'::jsonb,
             revision = revision + 1
         WHERE id = $1`,
        [instr.ticket_id],
      );
    }

    await appendInstructionVersion(db, instructionId, orgId, "customer_declined", nextStatus, actor, {
      exit_action: exitAction,
      decline_reason: input.decline_reason ?? null,
      followup_ticket_id: followupTicketId,
    });
    await audit(db, actor, "instruction_declined", "order_inspection_instructions", instructionId, {
      exit_action: exitAction,
      followup_ticket_id: followupTicketId,
    });

    return {
      id: instructionId,
      status: nextStatus,
      exit_action: exitAction,
      followup_ticket_id: followupTicketId,
      applied: false,
    };
  }

  // Accept branch
  if (instr.quote_expires_at && new Date(instr.quote_expires_at).getTime() <= Date.now()) {
    throw new Problem("QUOTE_EXPIRED", "This instruction assessment quote has expired. Ask support to supersede or re-issue it.", 409);
  }

  guard(!["closed","cancelled"].includes(order.state),"ORDER_NOT_ACTIONABLE","The order is no longer active.",409);
  if (instr.proposed_scope_delta?.add_modules || instr.sla_impact_business_days) {
    const stage = await detectOrderInstructionExecutionStage(db, order.id, order.state, instr as InstructionScope);
    requirePreInspectionDelta(instr.proposed_scope_delta ?? {}, instr.sla_impact_business_days, stage !== "pre_inspection", order.state === "report_ready");
    await reserveInstructionPlan(db, order, instr);
  } else {
    await verifyInstructionPlan(db,order,instr);
  }
  const highRisk = isHighRiskInstruction({
    category: instr.category,
    fee_delta_cents: Number(instr.fee_delta_cents ?? 0),
    destructive_test_risk: Boolean(instr.destructive_test_risk),
    objective_measurement_only: Boolean(instr.objective_measurement_only),
    retest_required: Boolean(instr.retest_required),
    post_publish_revision_required: Boolean(instr.post_publish_revision_required),
    high_risk_flags: instr.high_risk_flags,
  });

  if (highRisk) {
    guard(
      input.confirm_high_risk,
      "HIGH_RISK_CONFIRMATION_REQUIRED",
      "Confirm the high-risk impact, scope delta, and pricing disclosure before authorizing this instruction.",
      422,
    );
  }
  if (instr.destructive_test_risk) {
    guard(
      input.confirm_destructive,
      "HIGH_RISK_CONFIRMATION_REQUIRED",
      "Explicit destructive-testing confirmation is required before authorizing.",
      422,
    );
  }
  if (instr.objective_measurement_only) {
    guard(
      input.confirm_objective_only,
      "HIGH_RISK_CONFIRMATION_REQUIRED",
      "Confirm acceptance of objective-measurement-only recording (no tolerance pass/fail verdict).",
      422,
    );
  }
  if (instr.post_publish_revision_required) {
    guard(
      input.confirm_post_publish_revision,
      "HIGH_RISK_CONFIRMATION_REQUIRED",
      "Explicit acknowledgement of post-publish report revision (§91.6) is required.",
      422,
    );
  }
  if (
    highRisk &&
    ((instr.customer_assessment_locale === "zh-CN" &&
      ["none", "pending", "ai_draft", "manual_required", "failed"].includes(
        String(instr.customer_assessment_translation_status ?? "none"),
      )) ||
      ["pending", "ai_draft", "manual_required", "failed"].includes(
        String(instr.customer_assessment_translation_status ?? ""),
      )) &&
    !instr.customer_assessment_translation_confirmed_at
  ) {
    throw new Problem(
      "HIGH_RISK_TRANSLATION_UNCONFIRMED",
      "A confirmed bilingual translation of this high-risk assessment is required before customer authorization.",
      409,
    );
  }

  const feeDeltaCents = Number(instr.fee_delta_cents ?? 0);
  const acksPayload = {
    confirm_high_risk: input.confirm_high_risk,
    confirm_destructive: input.confirm_destructive,
    confirm_objective_only: input.confirm_objective_only,
    confirm_post_publish_revision: input.confirm_post_publish_revision,
    accepted_version: input.expected_version,
    fee_delta_cents: feeDeltaCents,
    sla_impact_business_days: instr.sla_impact_business_days,
    responsibility_party: instr.responsibility_party,
    proposed_scope_delta: instr.proposed_scope_delta,
    measurement_spec_version_id: instr.measurement_spec_version_id,
    accepted_at: new Date().toISOString(),
  };

  if (feeDeltaCents > 0) {
    // Supersede any stale unpaid charge for this instruction first
    await db.query(
      `UPDATE charge_items SET voided_at = now()
       WHERE instruction_id = $1 AND applied_payment_id IS NULL AND voided_at IS NULL`,
      [instructionId],
    );

    const nextQuoteRev = (
      await db.query<{ n: number }>(
        `SELECT coalesce(max(revision), 0)::int + 1 AS n FROM inspection_quotes WHERE order_id = $1`,
        [order.id],
      )
    ).rows[0]!.n;

    // Only a frozen, non-order, executable add-on can release another
    // item's start. Persist the identical proof on both commercial records.
    const scopeProof = instr.target_scope_type !== "order" && instr.proposed_scope_delta?.fulfillment_checks?.length &&
      instr.proposed_scope_delta?.schedule?.target_digest
      ? { instruction_target_digest: instr.proposed_scope_delta.schedule.target_digest } : {};
    const quoteId = uuid();
    const chargeId = uuid();
    const expiresAt = instr.quote_expires_at ?? new Date(Date.now() + 72 * 3600 * 1000).toISOString();

    let merchantInstanceId: string | null = order.merchant_instance_id ?? null;
    let legalEntityId: string | null = order.legal_entity_id ?? null;
    if (!merchantInstanceId) {
      const bound = await resolveFrozenMerchantBinding(db, "stripe");
      merchantInstanceId = bound.merchantInstanceId;
      legalEntityId = bound.legalEntityId;
    }

    await db.query(
      `INSERT INTO inspection_quotes
         (id, order_id, revision, line_snapshot, terms_snapshot, amount_cents, currency, expires_at, accepted_at)
       VALUES ($1, $2, $3, $4::jsonb, $5::jsonb, $6, 'USD', $7, now())`,
      [
        quoteId,
        order.id,
        nextQuoteRev,
        JSON.stringify([{ instruction_id: instructionId, category: instr.category, amount_cents: feeDeltaCents }]),
        JSON.stringify({ instruction_id: instructionId, instruction_version: input.expected_version, ...scopeProof }),
        feeDeltaCents,
        expiresAt,
      ],
    );

    await db.query(
      `INSERT INTO charge_items
         (id, org_id, purpose, inspection_quote_id, instruction_id, amount_cents, currency,
          merchant_instance_id, legal_entity_id, snapshot)
       VALUES ($1, $2, 'inspection', $3, $4, $5, 'USD', $6, $7, $8::jsonb)`,
      [
        chargeId,
        orgId,
        quoteId,
        instructionId,
        feeDeltaCents,
        merchantInstanceId,
        legalEntityId,
        JSON.stringify({
          order_id: order.id,
          instruction_id: instructionId,
          instruction_public_no: instr.public_no,
          instruction_version: input.expected_version,
          ...scopeProof,
        }),
      ],
    );

    await db.query(
      `INSERT INTO order_blocks (id, order_id, reason, object_key, opened_at)
       VALUES ($1, $2, 'instruction_payment_pending', $3, now())
       ON CONFLICT (order_id, reason, object_key) WHERE resolved_at IS NULL DO NOTHING`,
      [uuid(), order.id, instructionId],
    );

    await db.query(
      `UPDATE order_inspection_instructions
       SET status = 'awaiting_payment',
           supplemental_charge_item_id = $2,
           authorized_by = $3,
           authorized_at = now(),
           customer_acknowledgements = $4::jsonb,
           revision = revision + 1,
           updated_at = now()
       WHERE id = $1`,
      [instructionId, chargeId, actor.id, JSON.stringify(acksPayload)],
    );

    await appendInstructionVersion(db, instructionId, orgId, "authorized_awaiting_payment", "awaiting_payment", actor, {
      charge_item_id: chargeId,
      amount_cents: feeDeltaCents,
      merchant_instance_id: merchantInstanceId,
      legal_entity_id: legalEntityId,
      acknowledgements: acksPayload,
    });
    await audit(db, actor, "instruction_authorized_awaiting_payment", "order_inspection_instructions", instructionId, {
      charge_item_id: chargeId,
      amount_cents: feeDeltaCents,
    });

    return {
      id: instructionId,
      status: "awaiting_payment" as const,
      charge_item_id: chargeId,
      quote_revision: nextQuoteRev,
      amount_cents: feeDeltaCents,
      merchant_instance_id: merchantInstanceId,
      legal_entity_id: legalEntityId,
      applied: false,
    };
  }

  let refundTicketId: string | null = null;
  if (feeDeltaCents < 0) {
    refundTicketId = uuid();
    await db.query(
      `INSERT INTO tickets (id, public_no, org_id, order_id, category, subject, next_action_at, details, original_locale, source_channel)
       VALUES ($1, $2, $3, $4, 'payment_refund', 'Instruction scope reduction refund review',
         now() + interval '24 hours', $5::jsonb, 'en-US', 'portal')`,
      [
        refundTicketId,
        code("C-"),
        orgId,
        order.id,
        JSON.stringify({
          instruction_id: instructionId,
          instruction_public_no: instr.public_no,
          amount_cents: -feeDeltaCents,
        }),
      ],
    );
  }

  // Zero-fee or scope-reduction approval: marks `approved` ONLY — `applied` remains false until TASK-209B task binding!
  await db.query(
    `UPDATE order_inspection_instructions
     SET status = 'approved',
         authorized_by = $2,
         authorized_at = now(),
         approved_by = $2,
         approved_at = now(),
         customer_acknowledgements = $3::jsonb,
         refund_ticket_id = COALESCE(refund_ticket_id, $4),
         revision = revision + 1,
         updated_at = now()
     WHERE id = $1`,
    [instructionId, actor.id, JSON.stringify(acksPayload), refundTicketId],
  );

  if (instr.ticket_id) {
    await db.query(
      `UPDATE tickets
       SET state = 'resolved', resolved_at = now(), next_action_at = null,
           details = details || '{"order_instruction_decision":"confirmed"}'::jsonb,
           revision = revision + 1
       WHERE id = $1`,
      [instr.ticket_id],
    );
  }

  await appendInstructionVersion(db, instructionId, orgId, "customer_authorized_approved", "approved", actor, {
    fee_delta_cents: feeDeltaCents,
    refund_ticket_id: refundTicketId,
    acknowledgements: acksPayload,
  });
  await audit(db, actor, "customer_instruction_confirmed", "orders", order.id, {
    instruction_id: instructionId,
    fee_delta_cents: feeDeltaCents,
    refund_ticket_id: refundTicketId,
  });

  return {
    id: instructionId,
    status: "approved" as const,
    refund_ticket_id: refundTicketId,
    applied: false,
  };
}

// The caller already holds the org and instruction locks shared by checkout
// and settlement. Do not invalidate a pending receipt or its blocking record.
async function retireUnpaidInstructionCharge(db: DB, instr: Record<string, any>) {
  guard(instr.status !== "awaiting_payment" || instr.supplemental_charge_item_id,
    "INSTRUCTION_PAYMENT_REQUIRED", "Refresh the current charge before changing this instruction.", 409);
  if (!instr.supplemental_charge_item_id) return;
  const result = await db.query(
    `UPDATE charge_items locked SET voided_at=now()
       FROM order_inspection_instructions i ${instructionChargeJoins}
      WHERE i.id=$1 AND i.org_id=$2 AND i.order_id=$3 AND i.supplemental_charge_item_id=$4
        AND locked.id=c.id AND locked.voided_at IS NULL AND locked.applied_payment_id IS NULL
        AND (${instructionPaymentSql()}) IN ('open','expired')`,
    [instr.id,instr.org_id,instr.order_id,instr.supplemental_charge_item_id],
  );
  guard(result.rowCount===1, "INSTRUCTION_ALREADY_APPROVED_OR_PAID",
    "Payment may be processing or already settled. Refresh the charge before changing this instruction.", 409);
}

export async function cancelOrderInstruction(
  db: DB,
  actor: Actor,
  instructionId: string,
  rawInput: unknown,
) {
  const input = cancelInstructionSchema.parse(rawInput ?? {});
  const orgId = organization(actor);
  await lock(db, "org:" + orgId);
  await lock(db, "order_instruction:" + instructionId);

  const instr = (
    await db.query<Record<string, any>>(
      `SELECT * FROM order_inspection_instructions WHERE id = $1 AND org_id = $2 FOR UPDATE`,
      [instructionId, orgId],
    )
  ).rows[0];
  guard(instr, "INSTRUCTION_NOT_FOUND", "Inspection instruction not found.", 404);
  if (input.expected_revision !== undefined) {
    assertRevision(Number(instr.revision), input.expected_revision);
  }
  guard(
    !["approved", "applied", "rejected", "superseded", "cancelled"].includes(String(instr.status)) && !instr.payment_confirmed_at,
    "INSTRUCTION_ALREADY_APPROVED_OR_PAID",
    `Instruction in status '${String(instr.status)}' can no longer be cancelled directly.`,
    409,
  );

  await retireUnpaidInstructionCharge(db, instr);
  await db.query(
    `UPDATE order_blocks SET resolved_at = now()
     WHERE order_id = $1 AND reason = 'instruction_payment_pending' AND object_key = $2 AND resolved_at IS NULL`,
    [instr.order_id, instructionId],
  );
  await db.query(
    `UPDATE order_inspection_instructions
     SET status = 'cancelled',
         decline_exit_action = 'withdraw_request',
         decline_reason = COALESCE($2, decline_reason),
         declined_at = now(),
         revision = revision + 1,
         updated_at = now()
     WHERE id = $1`,
    [instructionId, input.reason ?? null],
  );
  if (instr.ticket_id) {
    await db.query(
      `UPDATE tickets SET state = 'closed', resolved_at = coalesce(resolved_at, now()), next_action_at = null, revision = revision + 1 WHERE id = $1`,
      [instr.ticket_id],
    );
  }

  await appendInstructionVersion(db, instructionId, orgId, "cancelled_by_customer", "cancelled", actor, {
    reason: input.reason ?? null,
  });
  await audit(db, actor, "instruction_cancelled", "order_inspection_instructions", instructionId, {
    reason: input.reason ?? null,
  });

  return { id: instructionId, status: "cancelled" as const, applied: false };
}

export async function supersedeOrderInstruction(
  db: DB,
  actor: Actor,
  instructionId: string,
  rawInput: unknown,
) {
  await requireStaffPermission(db, actor, "orders.instructions_manage");
  const input = staffSupersedeInstructionSchema.parse(rawInput);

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
  if (input.expected_revision !== undefined) assertRevision(Number(instr.revision), input.expected_revision);
  guard(
    ["assessed", "awaiting_acceptance", "awaiting_payment"].includes(String(instr.status)) && !instr.payment_confirmed_at,
    "INSTRUCTION_ALREADY_APPROVED_OR_PAID",
    `Cannot supersede instruction in status '${String(instr.status)}'.`,
    409,
  );

  await retireUnpaidInstructionCharge(db, instr);
  await db.query(
    `UPDATE order_blocks SET resolved_at = now()
     WHERE order_id = $1 AND reason = 'instruction_payment_pending' AND object_key = $2 AND resolved_at IS NULL`,
    [instr.order_id, instructionId],
  );

  const successorId = uuid();
  const successorTicketId = uuid();
  const successorPublicNo = code("INS-");
  const hasNewBody = Boolean(input.new_body && input.new_body.trim() !== String(instr.original_text).trim());
  const nextBody = input.new_body ?? String(instr.original_text);
  const nextOrigLocale: EnabledLocale = hasNewBody
    ? inferTextLocale(nextBody)
    : ((instr.original_locale as EnabledLocale) ?? "en-US");

  let nextTrLocale: string | null = instr.staff_translation_locale;
  let nextTrText: string | null = instr.staff_translation_text;
  let nextTrSource: string | null = instr.staff_translation_source;
  let nextTrStatus: string = instr.staff_translation_status;
  let nextTrJobId: string | null = null;
  let nextTrConfirmedBy: string | null = instr.staff_translation_confirmed_by;
  let nextTrConfirmedAt: string | null = instr.staff_translation_confirmed_at;

  if (hasNewBody) {
    const tr = await tryNonBlockingAiTranslation(db, actor, {
      instructionId: successorId,
      orgId: String(instr.org_id),
      purposeCode: "INSPECTION_REQUIREMENT_TRANSLATE",
      sourceText: nextBody,
      sourceLocale: nextOrigLocale,
      targetLocale: "zh-CN",
      idempotencySuffix: "v1-supersede",
    });
    nextTrLocale = "zh-CN";
    nextTrText = nextOrigLocale === "zh-CN" ? nextBody : null;
    nextTrSource = nextOrigLocale === "zh-CN" ? "same_locale" : null;
    nextTrStatus = tr.status;
    nextTrJobId = tr.jobId;
    nextTrConfirmedBy = nextOrigLocale === "zh-CN" ? actor.id : null;
    nextTrConfirmedAt = nextOrigLocale === "zh-CN" ? new Date().toISOString() : null;
  }

  // Each version owns its own ticket (UNIQUE ticket_id). Keep the original
  // conversation intact, but retire its outstanding customer action.
  if (instr.ticket_id) {
    const old = await db.query(
      `UPDATE tickets SET state='closed', resolved_at=coalesce(resolved_at,now()), next_action_at=null,
         revision=revision+1, details=details||jsonb_build_object('superseded_by_instruction_id',$4::text)
       WHERE id=$1 AND org_id=$2 AND order_id=$3`,
      [instr.ticket_id, instr.org_id, instr.order_id, successorId],
    );
    guard(old.rowCount===1,"INSTRUCTION_NOT_ACTIONABLE","This instruction has no matching support case.",409);
  }
  await db.query(
    `INSERT INTO tickets (id,public_no,org_id,order_id,category,subject,state,next_action_at,details,original_locale,source_channel)
     VALUES ($1,$2,$3,$4,'non_standard_quote',$5,'waiting_internal',now()+interval '24 hours',$6,$7,'portal')`,
    [successorTicketId,code("C-"),instr.org_id,instr.order_id,`[${successorPublicNo}] Revised inspection instruction`,
      {order_instruction:true,instruction_id:successorId,instruction_public_no:successorPublicNo,
       supersedes_instruction_id:instructionId,initiated_by_side:instr.initiated_by_side},nextOrigLocale],
  );
  await db.query(
    `INSERT INTO ticket_events (id,ticket_id,actor_type,actor_id,kind,body,media_ids,original_locale)
       VALUES($1,$2,'staff',$3,'message',$4,$5,$6)`,
    [uuid(),successorTicketId,actor.id,nextBody,instr.attachment_media_ids??[],nextOrigLocale],
  );

  await db.query(
    `INSERT INTO order_inspection_instructions (
       id, public_no, org_id, order_id, ticket_id, category, target_scope_type,
       service_group_id, order_line_id, expected_item_id, target_sku_ref, target_module_code,
       previous_measurement_spec_version_id, measurement_spec_version_id, spec_diff_summary,
       attachment_media_ids, original_text, original_locale,
       staff_translation_locale, staff_translation_text, staff_translation_source,
       staff_translation_status, staff_translation_job_id,
       staff_translation_confirmed_by, staff_translation_confirmed_at,
       objective_measurement_only, destructive_test_risk,
       status, execution_stage_at_assessment, original_scope_snapshot, created_by, initiated_by_side
     ) VALUES (
       $1, $2, $3, $4, $30, $5, $6,
       $7, $8, $9, $10, $11,
       $12, $13, $14::jsonb,
       $15::uuid[], $16, $17,
       $18, $19, $20,
       $21, $22,
       $23, $24,
       $25, $26,
       'requested', $27, $28::jsonb, $29, $31
     )`,
    [
      successorId,
      successorPublicNo,
      instr.org_id,
      instr.order_id,
      instr.category,
      instr.target_scope_type,
      instr.service_group_id,
      instr.order_line_id,
      instr.expected_item_id,
      instr.target_sku_ref,
      instr.target_module_code,
      instr.previous_measurement_spec_version_id,
      instr.measurement_spec_version_id,
      JSON.stringify(instr.spec_diff_summary ?? {}),
      instr.attachment_media_ids ?? [],
      nextBody,
      nextOrigLocale,
      nextTrLocale,
      nextTrText,
      nextTrSource,
      nextTrStatus,
      nextTrJobId,
      nextTrConfirmedBy,
      nextTrConfirmedAt,
      Boolean(instr.objective_measurement_only),
      Boolean(instr.destructive_test_risk),
      instr.execution_stage_at_assessment,
      JSON.stringify(instr.original_scope_snapshot ?? {}),
      actor.id,successorTicketId,instr.initiated_by_side,
    ],
  );

  await db.query(
    `UPDATE order_inspection_instructions
     SET status = 'superseded',
         superseded_by_id = $2,
         decline_reason = $3,
         revision = revision + 1,
         updated_at = now()
     WHERE id = $1`,
    [instructionId, successorId, input.reason],
  );

  await appendInstructionVersion(db, instructionId, instr.org_id, "superseded", "superseded", actor, {
    superseded_by_id: successorId,
    reason: input.reason,
  });
  await appendInstructionVersion(db, successorId, instr.org_id, "created_from_supersede", "requested", actor, {
    ticket_id: successorTicketId, supersedes_instruction_id: instructionId,
    reason: input.reason,
  });

  await audit(db, actor, "instruction_superseded", "order_inspection_instructions", instructionId, {
    superseded_by_id: successorId,
    reason: input.reason,
  });

  return {
    superseded_id: instructionId,
    successor_id: successorId,
    successor_public_no: successorPublicNo,
    successor_ticket_id: successorTicketId,
    status: "requested" as const,
  };
}

export async function settleOrderInstructionPayment(
  db: DB,
  params: { chargeId: string; paymentId: string; instructionId: string; orgId: string },
): Promise<"settled" | "refund_reconciliation"> {
  await lock(db, "order_instruction:" + params.instructionId);
  const instr = (
    await db.query<Record<string, any>>(
      `SELECT * FROM order_inspection_instructions WHERE id = $1 AND org_id = $2 FOR UPDATE`,
      [params.instructionId, params.orgId],
    )
  ).rows[0];
  if (!instr) return "refund_reconciliation";

  if (instr.status !== "awaiting_payment" || instr.supplemental_charge_item_id !== params.chargeId) {
    await db.query(
      `INSERT INTO tickets (id, public_no, org_id, order_id, category, subject, details)
       VALUES ($1, $2, $3, $4, 'payment_refund', 'Reconcile late supplemental instruction payment', $5::jsonb)`,
      [
        uuid(),
        code("PAY-"),
        params.orgId,
        instr.order_id,
        JSON.stringify({ payment_id: params.paymentId, charge_item_id: params.chargeId, instruction_id: params.instructionId }),
      ],
    );
    return "refund_reconciliation";
  }

  // Strictly sets `approved` + payment_confirmed_at — NEVER `applied` (reserved for TASK-209B)!
  await db.query(
    `UPDATE order_inspection_instructions
     SET status = 'approved',
         paid_payment_id = $2,
         payment_confirmed_at = now(),
         approved_by = COALESCE(approved_by, authorized_by),
         approved_at = COALESCE(approved_at, now()),
         revision = revision + 1,
         updated_at = now()
     WHERE id = $1`,
    [params.instructionId, params.paymentId],
  );

  await db.query(
    `UPDATE order_blocks SET resolved_at = now()
     WHERE order_id = $1 AND reason = 'instruction_payment_pending' AND object_key = $2 AND resolved_at IS NULL`,
    [instr.order_id, params.instructionId],
  );
  await db.query(
    `UPDATE orders SET price_cents = coalesce(price_cents, 0) + $2, revision = revision + 1 WHERE id = $1`,
    [instr.order_id, Number(instr.fee_delta_cents ?? 0)],
  );
  if (instr.ticket_id) {
    await db.query(
      `UPDATE tickets
       SET state = 'resolved', resolved_at = now(), next_action_at = null,
           details = details || '{"order_instruction_decision":"confirmed"}'::jsonb,
           revision = revision + 1
       WHERE id = $1`,
      [instr.ticket_id],
    );
  }

  await appendInstructionVersion(db, params.instructionId, params.orgId, "payment_settled_approved", "approved", null, {
    charge_item_id: params.chargeId,
    payment_id: params.paymentId,
    fee_delta_cents: Number(instr.fee_delta_cents ?? 0),
  });
  await audit(db, null, "instruction_payment_approved", "order_inspection_instructions", params.instructionId, {
    charge_item_id: params.chargeId,
    payment_id: params.paymentId,
  });

  return "settled";
}

export async function listOrderInstructionsForCustomer(db: DB, actor: Actor, orderId: string) {
  const orgId = organization(actor);
  const owned = (
    await db.query<{ id: string }>(
      `SELECT id FROM orders WHERE id = $1 AND org_id = $2`,
      [orderId, orgId],
    )
  ).rows[0];
  guard(owned, "NOT_FOUND", "Order not found.", 404);

  const rows = (
    await db.query<Record<string, any>>(
      `SELECT i.*, k.public_no AS ticket_public_no, k.state AS ticket_state,
              c.amount_cents AS charge_amount_cents, c.voided_at AS charge_voided_at,
              c.applied_payment_id AS charge_paid_payment_id,
              iq.revision AS charge_quote_revision, iq.expires_at AS charge_expires_at,
              coalesce(i.status='awaiting_acceptance' and i.quote_expires_at<=now(),false) AS assessment_quote_expired,
              ${instructionPaymentSql()} AS charge_payment_state
       FROM order_inspection_instructions i
       LEFT JOIN tickets k ON k.id = i.ticket_id AND k.org_id=i.org_id AND k.order_id=i.order_id
       ${instructionChargeJoins}
       WHERE i.order_id = $1 AND i.org_id = $2
       ORDER BY i.created_at DESC`,
      [orderId, orgId],
    )
  ).rows;

  const instrIds = rows.map((r) => String(r.id));
  const bindingsByInstr = new Map<string, Array<Record<string, any>>>();
  if (instrIds.length > 0) {
    const bindingRows = (
      await db.query<Record<string, any>>(
        `SELECT b.id, b.instruction_id, b.task_id, b.order_line_id,
                b.source_version, b.approved_version,
                b.task_revision_before, b.task_revision_after,
                b.binding_mode, b.requires_retest_attempt, b.retest_responsibility,
                b.published_report_version_id, b.obligation_id,
                b.applied_at, b.acknowledged_at, b.acknowledged_task_revision,
                t.state AS task_state, w.code AS item_code
         FROM order_instruction_task_bindings b
         JOIN inspection_tasks t ON t.id = b.task_id
         LEFT JOIN order_line_item_links olil ON olil.id = t.assignment_id
         LEFT JOIN warehouse_items w ON w.id = olil.item_id
         WHERE b.instruction_id = ANY($1::uuid[]) AND b.org_id = $2
         ORDER BY b.applied_at ASC, b.task_id ASC`,
        [instrIds, orgId],
      )
    ).rows;
    for (const br of bindingRows) {
      const k = String(br.instruction_id);
      const list = bindingsByInstr.get(k) ?? [];
      list.push(br);
      bindingsByInstr.set(k, list);
    }
  }

  return {
    instructions: rows.map((r) => ({
      ...r,
      task_bindings: bindingsByInstr.get(String(r.id)) ?? [],
    })),
  };
}

export async function getCustomerInstructionDetail(db: DB, actor: Actor, instructionId: string) {
  const orgId = organization(actor);
  const instr = (
    await db.query<Record<string, any>>(
      `SELECT i.*, o.public_no AS order_public_no, o.state AS order_state,
              k.public_no AS ticket_public_no, k.state AS ticket_state,
              c.amount_cents AS charge_amount_cents, c.voided_at AS charge_voided_at,
              c.applied_payment_id AS charge_paid_payment_id,
              iq.revision AS charge_quote_revision
       FROM order_inspection_instructions i
       JOIN orders o ON o.id = i.order_id
       LEFT JOIN tickets k ON k.id = i.ticket_id
       LEFT JOIN charge_items c ON c.id = i.supplemental_charge_item_id
       LEFT JOIN inspection_quotes iq ON iq.id = c.inspection_quote_id
       WHERE i.id = $1 AND i.org_id = $2`,
      [instructionId, orgId],
    )
  ).rows[0];
  guard(instr, "INSTRUCTION_NOT_FOUND", "Inspection instruction not found.", 404);

  const versions = (
    await db.query<Record<string, any>>(
      `SELECT id, version, event_type, status_snapshot, snapshot, created_at
       FROM order_instruction_versions
       WHERE instruction_id = $1 AND org_id = $2
       ORDER BY version ASC`,
      [instructionId, orgId],
    )
  ).rows;

  const translations = (
    await db.query<Record<string, any>>(
      `SELECT id, direction, source_version, source_locale, target_locale, translated_text,
              translation_source, fact_check_passed, confirmed_at, created_at
       FROM order_instruction_translations
       WHERE instruction_id = $1 AND org_id = $2
       ORDER BY created_at DESC`,
      [instructionId, orgId],
    )
  ).rows;

  const taskBindings = (
    await db.query<Record<string, any>>(
      `SELECT b.id, b.task_id, b.order_line_id,
              b.source_version, b.approved_version,
              b.task_revision_before, b.task_revision_after,
              b.binding_mode, b.requires_retest_attempt, b.retest_responsibility,
              b.published_report_version_id, b.obligation_id,
              b.applied_at, b.acknowledged_at, b.acknowledged_task_revision,
              t.state AS task_state, w.code AS item_code
       FROM order_instruction_task_bindings b
       JOIN inspection_tasks t ON t.id = b.task_id
       LEFT JOIN order_line_item_links olil ON olil.id = t.assignment_id
       LEFT JOIN warehouse_items w ON w.id = olil.item_id
       WHERE b.instruction_id = $1 AND b.org_id = $2
       ORDER BY b.applied_at ASC, b.task_id ASC`,
      [instructionId, orgId],
    )
  ).rows;

  return { instruction: instr, versions, translations, task_bindings: taskBindings };
}

export async function listStaffInstructions(
  db: DB,
  actor: Actor,
  query: { status?: string; order_id?: string; q?: string },
) {
  role(actor, ...staffAccess.orders);
  const conds: string[] = [];
  const params: unknown[] = [];

  if (query.status) {
    params.push(query.status);
    conds.push(`i.status = $${params.length}`);
  }
  if (query.order_id) {
    params.push(query.order_id);
    conds.push(`i.order_id = $${params.length}`);
  }
  if (query.q && query.q.trim()) {
    params.push(`%${query.q.trim()}%`);
    conds.push(
      `(i.public_no ILIKE $${params.length} OR o.public_no ILIKE $${params.length} OR i.original_text ILIKE $${params.length})`,
    );
  }

  const whereSql = conds.length ? `WHERE ${conds.join(" AND ")}` : "";
  const rows = (
    await db.query<Record<string, any>>(
      `SELECT i.*, o.public_no AS order_public_no, o.state AS order_state,
              k.public_no AS ticket_public_no, k.state AS ticket_state
       FROM order_inspection_instructions i
       JOIN orders o ON o.id = i.order_id
       LEFT JOIN tickets k ON k.id = i.ticket_id
       ${whereSql}
       ORDER BY i.updated_at DESC
       LIMIT 100`,
      params,
    )
  ).rows;
  return { instructions: rows };
}

export async function getStaffInstructionDetail(db: DB, actor: Actor, instructionId: string) {
  role(actor, ...staffAccess.orders);
  const instr = (
    await db.query<Record<string, any>>(
      `SELECT i.*, o.public_no AS order_public_no, o.state AS order_state,
              o.merchant_instance_id, o.legal_entity_id,
              k.public_no AS ticket_public_no, k.state AS ticket_state,
              c.amount_cents AS charge_amount_cents, c.voided_at AS charge_voided_at,
              c.applied_payment_id AS charge_paid_payment_id,
              ${instructionPaymentSql()} AS charge_payment_state
       FROM order_inspection_instructions i
       JOIN orders o ON o.id = i.order_id
       LEFT JOIN tickets k ON k.id = i.ticket_id
       ${instructionChargeJoins}
       WHERE i.id = $1`,
      [instructionId],
    )
  ).rows[0];
  guard(instr, "INSTRUCTION_NOT_FOUND", "Inspection instruction not found.", 404);

  const versions = (
    await db.query<Record<string, any>>(
      `SELECT * FROM order_instruction_versions WHERE instruction_id = $1 ORDER BY version ASC`,
      [instructionId],
    )
  ).rows;
  const translations = (
    await db.query<Record<string, any>>(
      `SELECT * FROM order_instruction_translations WHERE instruction_id = $1 ORDER BY created_at DESC`,
      [instructionId],
    )
  ).rows;
  const liveExecutionStage = await detectOrderInstructionExecutionStage(db, instr.order_id, instr.order_state, {
    target_scope_type: instr.target_scope_type,
    service_group_id: instr.service_group_id,
    order_line_id: instr.order_line_id,
    expected_item_id: instr.expected_item_id,
    target_module_code: instr.target_module_code,
    target_sku_ref: instr.target_sku_ref,
  });

  const taskBindings = (
    await db.query<Record<string, any>>(
      `SELECT b.*, t.state AS task_state, t.revision AS current_task_revision,
              w.code AS item_code,
              au.display_name AS applied_by_name,
              ku.display_name AS acknowledged_by_name
       FROM order_instruction_task_bindings b
       JOIN inspection_tasks t ON t.id = b.task_id
       LEFT JOIN order_line_item_links olil ON olil.id = t.assignment_id
       LEFT JOIN warehouse_items w ON w.id = olil.item_id
       LEFT JOIN users au ON au.id = b.applied_by
       LEFT JOIN users ku ON ku.id = b.acknowledged_by
       WHERE b.instruction_id = $1
       ORDER BY b.applied_at ASC, b.task_id ASC`,
      [instructionId],
    )
  ).rows;

  return {
    instruction: instr,
    versions,
    translations,
    task_bindings: taskBindings,
    live_execution_stage: liveExecutionStage,
  };
}

export async function syncCompletedInstructionTranslationJob(db: DB, jobId: string): Promise<void> {
  const job = (
    await db.query<{
      id: string;
      entity_type: string;
      entity_id: string;
      purpose_code: string;
      source_locale: string;
      target_locale: string;
      status: string;
    }>(
      `SELECT id, entity_type, entity_id, purpose_code, source_locale, target_locale, status
       FROM ai_translation_jobs WHERE id = $1`,
      [jobId],
    )
  ).rows[0];
  if (!job || job.entity_type !== "order_inspection_instructions") return;

  const instr = (
    await db.query<Record<string, any>>(
      `SELECT * FROM order_inspection_instructions WHERE id = $1 FOR UPDATE`,
      [job.entity_id],
    )
  ).rows[0];
  if (!instr) return;

  const isStaffTarget = instr.staff_translation_job_id === job.id;
  const isCustomerTarget = instr.customer_assessment_translation_job_id === job.id;
  if (!isStaffTarget && !isCustomerTarget) return;
  const targetPending =
    (isStaffTarget && instr.staff_translation_status === "pending") ||
    (isCustomerTarget && instr.customer_assessment_translation_status === "pending");
  if (!targetPending) return;

  const item = (
    await db.query<{
      source_text: string;
      candidate_text: string | null;
      candidate_status: string | null;
      status: string;
      warnings: unknown;
    }>(
      `SELECT source_text, candidate_text, candidate_status, status, warnings
       FROM ai_translation_job_items WHERE job_id = $1 ORDER BY field_id LIMIT 1`,
      [job.id],
    )
  ).rows[0];

  const candidateText = item?.candidate_text?.trim() ?? "";
  const terminalFailure =
    job.status === "failed" ||
    job.status === "cancelled" ||
    !candidateText ||
    item?.candidate_status === "rejected" ||
    item?.status === "failed";

  if (terminalFailure) {
    if (isStaffTarget && instr.staff_translation_status === "pending") {
      await db.query(
        `UPDATE order_inspection_instructions
         SET staff_translation_status = 'failed', updated_at = now()
         WHERE id = $1`,
        [instr.id],
      );
    } else if (isCustomerTarget && instr.customer_assessment_translation_status === "pending") {
      await db.query(
        `UPDATE order_inspection_instructions
         SET customer_assessment_translation_status = 'failed', updated_at = now()
         WHERE id = $1`,
        [instr.id],
      );
    }
    return;
  }

  const integrity = verifySemanticFactIntegrity({
    sourceText: item!.source_text,
    candidateText,
  });
  const nextStatus = integrity.ok ? "ai_draft" : "failed";
  const highRisk = isHighRiskInstruction({
    category: instr.category,
    fee_delta_cents: Number(instr.fee_delta_cents ?? 0),
    destructive_test_risk: Boolean(instr.destructive_test_risk),
    objective_measurement_only: Boolean(instr.objective_measurement_only),
    retest_required: Boolean(instr.retest_required),
    post_publish_revision_required: Boolean(instr.post_publish_revision_required),
    high_risk_flags: instr.high_risk_flags,
  });

  await db.query(
    `INSERT INTO order_instruction_translations (
       id, instruction_id, org_id, direction, source_version,
       source_locale, target_locale, source_text, translated_text,
       translation_source, ai_job_id, fact_check_passed, fact_check_issues, high_risk
     ) VALUES (
       $1, $2, $3, $4, $5,
       $6, $7, $8, $9,
       'ai', $10, $11, $12::jsonb, $13
     )`,
    [
      uuid(),
      instr.id,
      instr.org_id,
      isStaffTarget ? "customer_to_staff" : "staff_to_customer",
      Number(instr.version ?? 1),
      job.source_locale,
      job.target_locale,
      item!.source_text,
      candidateText,
      job.id,
      integrity.ok,
      JSON.stringify(integrity.violations),
      highRisk,
    ],
  );

  if (isStaffTarget && instr.staff_translation_status === "pending") {
    await db.query(
      `UPDATE order_inspection_instructions
       SET staff_translation_text = $2,
           staff_translation_source = 'ai',
           staff_translation_status = $3,
           staff_translation_fact_issues = $4::jsonb,
           updated_at = now()
       WHERE id = $1`,
      [instr.id, candidateText, nextStatus, JSON.stringify(integrity.violations)],
    );
  } else if (isCustomerTarget && instr.customer_assessment_translation_status === "pending") {
    await db.query(
      `UPDATE order_inspection_instructions
       SET customer_assessment_translation = $2,
           customer_assessment_translation_status = $3,
           updated_at = now()
       WHERE id = $1`,
      [instr.id, candidateText, nextStatus],
    );
  }
}
