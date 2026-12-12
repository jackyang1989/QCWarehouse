import { z } from "zod";
import type { DB } from "../db";
import { verifySemanticFactIntegrity } from "./ai-semantic-guard";
import { enqueueTranslationJob } from "./ai-translation-service";
import { audit, code, guard, one, revision, role, uuid, type Actor } from "./common";
import { assertAllowedWording, recordResults, taskDetail } from "./inspection";
import { assertWarehouseAccess } from "./label-templates";
import { requireStaffPermission } from "./rbac-admin";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export async function resolveTaskWarehouseId(db: DB, taskId: string): Promise<string | null> {
  const row = (
    await db.query<{ warehouse_id: string | null }>(
      `SELECT CASE WHEN t.carton_package_id IS NOT NULL THEN t.warehouse_id ELSE COALESCE(sl.warehouse_id, sl_pkg.warehouse_id, osc.warehouse_id) END AS warehouse_id
       FROM inspection_tasks t
       JOIN order_lines l ON l.id = t.order_line_id
       LEFT JOIN order_line_item_links a ON a.id = t.assignment_id
       LEFT JOIN warehouse_items w ON w.id = a.item_id
       LEFT JOIN storage_locations sl ON sl.id = w.location_id
       LEFT JOIN packages pkg ON pkg.id = w.package_id
       LEFT JOIN storage_locations sl_pkg ON sl_pkg.id = pkg.location_id
       LEFT JOIN LATERAL (
         SELECT warehouse_id
         FROM order_sla_commitments
         WHERE order_id = l.order_id AND warehouse_id IS NOT NULL
         ORDER BY created_at DESC
         LIMIT 1
       ) osc ON true
       WHERE t.id = $1`,
      [taskId],
    )
  ).rows[0];
  return row?.warehouse_id ?? null;
}

export async function resolveOrderWarehouseIds(db: DB, orderId: string): Promise<string[]> {
  const res = await db.query<{ warehouse_id: string }>(
    `SELECT DISTINCT w_id AS warehouse_id
     FROM (
       SELECT sl.warehouse_id AS w_id
       FROM inspection_tasks t
       JOIN order_lines l ON l.id = t.order_line_id
       LEFT JOIN order_line_item_links a ON a.id = t.assignment_id
       LEFT JOIN warehouse_items w ON w.id = a.item_id
       LEFT JOIN storage_locations sl ON sl.id = w.location_id
       WHERE l.order_id = $1 AND sl.warehouse_id IS NOT NULL
       UNION
       SELECT sl_pkg.warehouse_id AS w_id
       FROM inspection_tasks t
       JOIN order_lines l ON l.id = t.order_line_id
       LEFT JOIN order_line_item_links a ON a.id = t.assignment_id
       LEFT JOIN warehouse_items w ON w.id = a.item_id
       LEFT JOIN packages pkg ON pkg.id = w.package_id
       LEFT JOIN storage_locations sl_pkg ON sl_pkg.id = pkg.location_id
       WHERE l.order_id = $1 AND sl_pkg.warehouse_id IS NOT NULL
       UNION
       SELECT t.warehouse_id AS w_id
       FROM inspection_tasks t JOIN order_lines l ON l.id=t.order_line_id
       WHERE l.order_id = $1 AND t.carton_package_id IS NOT NULL AND t.state <> 'VOID' AND t.warehouse_id IS NOT NULL
       UNION
       SELECT warehouse_id AS w_id
       FROM order_sla_commitments
       WHERE order_id = $1 AND warehouse_id IS NOT NULL
     ) wh`,
    [orderId],
  );
  return res.rows.map((r) => r.warehouse_id);
}

export const autosaveResultItemSchema = z.object({
  item_key: z.string().trim().min(1).max(120),
  component: z.string().trim().min(1).max(80).default("main"),
  attempt: z.number().int().min(1).max(20).default(1),
  status: z.enum(["RECORDED", "OBSERVED_ISSUE", "NOT_OBSERVED", "NOT_TESTED", "NOT_APPLICABLE", "BLOCKED"]),
  method: z.string().trim().min(1).max(200),
  is_final: z.boolean().default(true),
  typed_value: z.unknown().optional(),
  unit: z.string().trim().max(40).optional(),
  reason: z.string().max(1000).optional(),
  evidence_ids: z.array(z.string().uuid()).optional(),
  details: z.record(z.string(), z.unknown()).optional(),
});

export const autosaveWorkbenchSchema = z.object({
  revision: z.number().int().min(1),
  client_seq: z.number().int().min(0).default(0),
  active_camera_preset_code: z.string().trim().regex(/^[a-z0-9_]{2,80}$/).nullable().optional(),
  results: z.array(autosaveResultItemSchema).max(300).default([]),
});

export async function assertValidActiveCameraPreset(db: DB, presetCode: string): Promise<void> {
  const anyPreset = await db.query<{ c: number }>(`SELECT count(*)::int AS c FROM measurement_camera_presets`);
  if (Number(anyPreset.rows[0]?.c ?? 0) === 0) return;

  const row = (
    await db.query<{ active: boolean }>(
      `SELECT active FROM measurement_camera_presets WHERE code = $1`,
      [presetCode],
    )
  ).rows[0];
  guard(row, "INVALID_CAMERA_PRESET", `Camera preset '${presetCode}' does not exist.`, 422);
  guard(row.active, "CAMERA_PRESET_INACTIVE", `Camera preset '${presetCode}' is disabled.`, 422);
}

export async function autosaveWorkbenchMeasurements(
  db: DB,
  actor: Actor,
  taskId: string,
  rawBody: Record<string, unknown>,
) {
  await requireStaffPermission(db, actor, "qc.execute");
  const input = autosaveWorkbenchSchema.parse(rawBody);
  const taskMeta = await one<{
    id: string;
    state: string;
    revision: number;
    assignee_id: string | null;
    template_version_id: string;
    last_sync_client_seq: string | number;
    workbench_autosave_at: Date | null;
    active_camera_preset_code: string | null;
  }>(
    db,
    `SELECT id, state, revision, assignee_id, template_version_id, last_sync_client_seq, workbench_autosave_at, active_camera_preset_code
     FROM inspection_tasks
     WHERE id = $1
     FOR UPDATE`,
    [taskId],
  );
  const warehouseId = await resolveTaskWarehouseId(db, taskId);
  await assertWarehouseAccess(db, actor, warehouseId);
  guard(
    !taskMeta.assignee_id || taskMeta.assignee_id === actor.id || actor.roles.includes("super_admin") || actor.roles.includes("warehouse_admin"),
    "TASK_ASSIGNED_TO_OTHER",
    "This inspection task is assigned to another inspector.",
    403,
  );

  const serverSeq = Number(taskMeta.last_sync_client_seq ?? 0);
  if (input.client_seq > 0 && input.client_seq <= serverSeq) {
    return {
      ok: true,
      idempotent: true,
      task: {
        id: taskMeta.id,
        state: taskMeta.state,
        revision: taskMeta.revision,
        template_version_id: taskMeta.template_version_id,
      },
      last_sync_client_seq: serverSeq,
      workbench_autosave_at: taskMeta.workbench_autosave_at,
      active_camera_preset_code: taskMeta.active_camera_preset_code,
    };
  }

  if (input.active_camera_preset_code) {
    await assertValidActiveCameraPreset(db, input.active_camera_preset_code);
  }

  let updatedTaskDto: {
    id: string;
    state: string;
    revision: number;
    template_version_id: string;
  };
  if (input.results.length > 0) {
    updatedTaskDto = await recordResults(db, actor, taskId, input.revision, input.results);
  } else {
    revision(taskMeta.revision, input.revision);
    guard(
      ["ASSIGNED", "IN_PROGRESS"].includes(taskMeta.state),
      "INVALID_TASK_STATE",
      "Task is not open for workbench autosave.",
    );
    updatedTaskDto = {
      id: taskMeta.id,
      state: taskMeta.state,
      revision: taskMeta.revision,
      template_version_id: taskMeta.template_version_id,
    };
  }

  const nextSeq = Math.max(serverSeq, input.client_seq);
  const saved = await one<{
    workbench_autosave_at: Date;
    last_sync_client_seq: string | number;
    active_camera_preset_code: string | null;
  }>(
    db,
    `UPDATE inspection_tasks
     SET workbench_autosave_at = now(),
         last_sync_client_seq = GREATEST(last_sync_client_seq, $2::bigint),
         active_camera_preset_code = COALESCE($3::text, active_camera_preset_code)
     WHERE id = $1
     RETURNING workbench_autosave_at, last_sync_client_seq, active_camera_preset_code`,
    [taskId, nextSeq, input.active_camera_preset_code ?? null],
  );

  await audit(db, actor, "workbench_autosave", "inspection_tasks", taskId, {
    client_seq: nextSeq,
    results_count: input.results.length,
    active_camera_preset_code: saved.active_camera_preset_code,
  });

  return {
    ok: true,
    idempotent: false,
    task: updatedTaskDto,
    last_sync_client_seq: Number(saved.last_sync_client_seq),
    workbench_autosave_at: saved.workbench_autosave_at,
    active_camera_preset_code: saved.active_camera_preset_code,
  };
}

export const selectCameraPresetSchema = z.object({
  preset_code: z.string().trim().regex(/^[a-z0-9_]{2,80}$/),
});

export async function selectTaskCameraPreset(
  db: DB,
  actor: Actor,
  taskId: string,
  rawBody: Record<string, unknown>,
) {
  await requireStaffPermission(db, actor, "qc.execute");
  const input = selectCameraPresetSchema.parse(rawBody);
  const taskMeta = await one<{ id: string; state: string; assignee_id: string | null }>(
    db,
    `SELECT id, state, assignee_id FROM inspection_tasks WHERE id = $1 FOR UPDATE`,
    [taskId],
  );
  const warehouseId = await resolveTaskWarehouseId(db, taskId);
  await assertWarehouseAccess(db, actor, warehouseId);
  guard(
    !taskMeta.assignee_id || taskMeta.assignee_id === actor.id || actor.roles.includes("super_admin") || actor.roles.includes("warehouse_admin"),
    "TASK_ASSIGNED_TO_OTHER",
    "This inspection task is assigned to another inspector.",
    403,
  );
  guard(taskMeta.state !== "VOID", "INVALID_TASK_STATE", "Cannot update camera preset on a VOID task.", 422);

  await assertValidActiveCameraPreset(db, input.preset_code);

  await db.query(
    `UPDATE inspection_tasks SET active_camera_preset_code = $2 WHERE id = $1`,
    [taskId, input.preset_code],
  );
  await audit(db, actor, "camera_preset_selected", "inspection_tasks", taskId, {
    preset_code: input.preset_code,
  });

  return {
    ok: true,
    task_id: taskId,
    active_camera_preset_code: input.preset_code,
  };
}

export const translateFindingNoteSchema = z.object({
  action: z.enum(["request_ai", "save_manual", "confirm"]).optional(),
  source_locale: z.enum(["zh-CN", "en-US"]).default("zh-CN"),
  target_locale: z.enum(["en-US", "zh-CN"]).default("en-US"),
  source_text: z.string().trim().min(1).max(4000).optional(),
  translated_text: z.string().trim().min(1).max(4000).optional(),
  defect_code: z.string().trim().min(1).max(80).nullable().optional(),
  part_code: z.string().trim().min(1).max(80).nullable().optional(),
  severity: z.enum(["attention", "material_issue", "uncertain"]).nullable().optional(),
  confirm: z.boolean().optional(),
  acknowledge_fact_warnings: z.boolean().default(false),
  idempotency_key: z.string().trim().min(4).max(160).optional(),
});

export async function translateInspectionFindingNote(
  db: DB,
  actor: Actor,
  taskId: string,
  resultId: string,
  rawBody: Record<string, unknown>,
) {
  await requireStaffPermission(db, actor, "qc.finding_translate");
  const input = translateFindingNoteSchema.parse(rawBody);

  const row = await one<{
    id: string;
    task_id: string;
    item_key: string;
    reason: string | null;
    details: Record<string, unknown> | null;
    assignee_id: string | null;
    org_id: string;
    order_id: string;
  }>(
    db,
    `SELECT r.id, r.task_id, r.item_key, r.reason, r.details,
            t.assignee_id, o.org_id, o.id AS order_id
     FROM inspection_results r
     JOIN inspection_tasks t ON t.id = r.task_id
     JOIN order_lines l ON l.id = t.order_line_id
     JOIN orders o ON o.id = l.order_id
     WHERE r.id = $1 AND r.task_id = $2
     FOR UPDATE OF r`,
    [resultId, taskId],
  );
  const warehouseId = await resolveTaskWarehouseId(db, taskId);
  await assertWarehouseAccess(db, actor, warehouseId);
  guard(
    !row.assignee_id ||
      row.assignee_id === actor.id ||
      actor.roles.includes("reviewer") ||
      actor.roles.includes("warehouse_admin") ||
      actor.roles.includes("super_admin") ||
      actor.roles.includes("support"),
    "TASK_ASSIGNED_TO_OTHER",
    "Only the assigned inspector or reviewing staff can translate this finding.",
    403,
  );

  const detailsObj = (row.details && typeof row.details === "object" ? row.details : {}) as Record<string, unknown>;
  const sourceText =
    input.source_text?.trim() ||
    (typeof detailsObj.note_zh === "string" && detailsObj.note_zh.trim()) ||
    (typeof detailsObj.note === "string" && detailsObj.note.trim()) ||
    (typeof row.reason === "string" && row.reason.trim()) ||
    "";
  guard(sourceText.length > 0, "SOURCE_TEXT_REQUIRED", "Finding note text is empty; record a note before translating.", 422);

  const resolvedAction =
    input.action ??
    (input.translated_text ? (input.confirm ? "confirm" : "save_manual") : input.confirm ? "confirm" : "request_ai");

  const currentRow = (
    await db.query<Record<string, unknown>>(
      `SELECT * FROM inspection_result_translations WHERE result_id = $1 AND is_current = true FOR UPDATE`,
      [resultId],
    )
  ).rows[0];
  const maxVerRow = (
    await db.query<{ mv: number }>(
      `SELECT COALESCE(max(version), 0)::int AS mv FROM inspection_result_translations WHERE result_id = $1`,
      [resultId],
    )
  ).rows[0];
  const nextVersion = Number(maxVerRow?.mv ?? 0) + 1;

  if (input.source_locale === input.target_locale) {
    assertAllowedWording(sourceText);
    if (currentRow) {
      await db.query(`UPDATE inspection_result_translations SET is_current = false WHERE id = $1`, [currentRow.id]);
    }
    const inserted = await one<Record<string, unknown>>(
      db,
      `INSERT INTO inspection_result_translations (
         id, task_id, result_id, org_id, version, is_current,
         source_locale, target_locale, source_text, translated_text,
         translation_source, status, fact_check_passed, fact_check_issues,
         defect_code, part_code, severity, confirmed_by, confirmed_at, created_by
       ) VALUES (
         $1, $2, $3, $4, $5, true,
         $6, $7, $8, $9,
         'same_locale', 'confirmed', true, '[]'::jsonb,
         $10, $11, $12, $13, now(), $13
       ) RETURNING *`,
      [
        uuid(),
        taskId,
        resultId,
        row.org_id,
        nextVersion,
        input.source_locale,
        input.target_locale,
        sourceText,
        sourceText,
        input.defect_code ?? null,
        input.part_code ?? null,
        input.severity ?? null,
        actor.id,
      ],
    );
    await db.query(
      `UPDATE inspection_results
       SET details = coalesce(details, '{}'::jsonb) || jsonb_build_object(
         'note_en', $2::text,
         'note_en_confirmed_at', now()::text,
         'note_en_confirmed_by', $3::text,
         'translation_id', $4::text
       )
       WHERE id = $1`,
      [resultId, sourceText, actor.id, inserted.id],
    );
    await audit(db, actor, "finding_translation_confirmed", "inspection_result_translations", String(inserted.id), {
      task_id: taskId,
      result_id: resultId,
      translation_source: "same_locale",
    });
    return { translation: inserted, ai_job: null };
  }

  if (resolvedAction === "confirm" || resolvedAction === "save_manual") {
    const candidate =
      input.translated_text?.trim() ||
      (typeof currentRow?.translated_text === "string" ? currentRow.translated_text.trim() : "");
    guard(candidate.length > 0, "TRANSLATION_TEXT_REQUIRED", "Translated English text is required.", 422);
    assertAllowedWording(candidate);
    const fact = verifySemanticFactIntegrity({ sourceText, candidateText: candidate });
    const willConfirm = resolvedAction === "confirm" || input.confirm === true;
    if (willConfirm && !fact.ok && !input.acknowledge_fact_warnings) {
      guard(
        false,
        "SEMANTIC_FACT_MISMATCH",
        `Semantic fact check detected mismatches (${fact.violations.map((v) => v.code).join(", ")}); review wording or pass acknowledge_fact_warnings.`,
        422,
      );
    }

    if (currentRow) {
      await db.query(`UPDATE inspection_result_translations SET is_current = false WHERE id = $1`, [currentRow.id]);
    }
    const statusVal = willConfirm ? "confirmed" : "manual_required";
    const inserted = await one<Record<string, unknown>>(
      db,
      `INSERT INTO inspection_result_translations (
         id, task_id, result_id, org_id, version, is_current,
         source_locale, target_locale, source_text, translated_text,
         translation_source, status, fact_check_passed, fact_check_issues,
         defect_code, part_code, severity, confirmed_by, confirmed_at, created_by
       ) VALUES (
         $1, $2, $3, $4, $5, true,
         $6, $7, $8, $9,
         'manual', $10, $11, $12::jsonb,
         $13, $14, $15, $16, CASE WHEN $10 = 'confirmed' THEN now() ELSE NULL END, $17
       ) RETURNING *`,
      [
        uuid(),
        taskId,
        resultId,
        row.org_id,
        nextVersion,
        input.source_locale,
        input.target_locale,
        sourceText,
        candidate,
        statusVal,
        fact.ok,
        JSON.stringify(fact.violations),
        input.defect_code ?? null,
        input.part_code ?? null,
        input.severity ?? null,
        willConfirm ? actor.id : null,
        actor.id,
      ],
    );

    if (willConfirm) {
      await db.query(
        `UPDATE inspection_results
         SET details = coalesce(details, '{}'::jsonb) || jsonb_build_object(
           'note_en', $2::text,
           'note_en_confirmed_at', now()::text,
           'note_en_confirmed_by', $3::text,
           'translation_id', $4::text
         )
         WHERE id = $1`,
        [resultId, candidate, actor.id, inserted.id],
      );
    }

    await audit(
      db,
      actor,
      willConfirm ? "finding_translation_confirmed" : "finding_translation_draft_saved",
      "inspection_result_translations",
      String(inserted.id),
      {
        task_id: taskId,
        result_id: resultId,
        fact_check_passed: fact.ok,
        status: statusVal,
      },
    );
    return { translation: inserted, ai_job: null };
  }

  // resolvedAction === "request_ai"
  if (currentRow) {
    await db.query(`UPDATE inspection_result_translations SET is_current = false WHERE id = $1`, [currentRow.id]);
  }
  const transId = uuid();
  const inserted = await one<Record<string, unknown>>(
    db,
    `INSERT INTO inspection_result_translations (
       id, task_id, result_id, org_id, version, is_current,
       source_locale, target_locale, source_text, translated_text,
       translation_source, status, fact_check_passed, fact_check_issues,
       defect_code, part_code, severity, created_by
     ) VALUES (
       $1, $2, $3, $4, $5, true,
       $6, $7, $8, NULL,
       'ai', 'pending', false, '[]'::jsonb,
       $9, $10, $11, $12
     ) RETURNING *`,
    [
      transId,
      taskId,
      resultId,
      row.org_id,
      nextVersion,
      input.source_locale,
      input.target_locale,
      sourceText,
      input.defect_code ?? null,
      input.part_code ?? null,
      input.severity ?? null,
      actor.id,
    ],
  );

  const enqueued = await enqueueTranslationJob(db, actor, {
    purpose_code: "INSPECTION_FINDING_TRANSLATE",
    entity_type: "inspection_results",
    entity_id: resultId,
    source_locale: input.source_locale,
    target_locale: input.target_locale,
    tenant_scope_key: "internal:staff",
    cost_center: "order",
    cost_attribution_id: row.order_id,
    idempotency_key: input.idempotency_key ?? `irt:${resultId}:v${nextVersion}`,
    items: [
      {
        field_id: "finding_note",
        source_revision: nextVersion,
        source_text: sourceText,
        placeholders: [],
      },
    ],
  });

  const jobId = (enqueued as { job?: { id?: string } }).job?.id ?? null;
  const finalRow = jobId
    ? await one<Record<string, unknown>>(
        db,
        `UPDATE inspection_result_translations SET ai_job_id = $2, updated_at = now() WHERE id = $1 RETURNING *`,
        [transId, jobId],
      )
    : inserted;

  await audit(db, actor, "finding_translation_ai_requested", "inspection_result_translations", transId, {
    task_id: taskId,
    result_id: resultId,
    ai_job_id: jobId,
  });

  return { translation: finalRow, ai_job: (enqueued as { job?: unknown }).job ?? null };
}

export async function syncCompletedFindingTranslationJob(db: DB, jobId: string): Promise<void> {
  const job = (
    await db.query<{
      id: string;
      entity_type: string;
      entity_id: string;
      status: string;
    }>(`SELECT id, entity_type, entity_id, status FROM ai_translation_jobs WHERE id = $1`, [jobId])
  ).rows[0];
  if (!job || job.entity_type !== "inspection_results") return;

  const target = (
    await db.query<Record<string, unknown>>(
      `SELECT *
       FROM inspection_result_translations
       WHERE ai_job_id = $1 AND confirmed_at IS NULL
       ORDER BY version DESC
       LIMIT 1
       FOR UPDATE`,
      [jobId],
    )
  ).rows[0];
  if (!target || target.status !== "pending") return;

  const item = (
    await db.query<{
      candidate_text: string | null;
      candidate_status: string | null;
      status: string;
      warnings: unknown;
    }>(
      `SELECT candidate_text, candidate_status, status, warnings
       FROM ai_translation_job_items
       WHERE job_id = $1
       ORDER BY field_id
       LIMIT 1`,
      [jobId],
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
    await db.query(
      `UPDATE inspection_result_translations
       SET status = 'failed',
           fact_check_passed = false,
           fact_check_issues = COALESCE($2::jsonb, '[]'::jsonb),
           updated_at = now()
       WHERE id = $1 AND confirmed_at IS NULL`,
      [target.id, JSON.stringify(Array.isArray(item?.warnings) ? item.warnings : []),],
    );
    return;
  }

  const fact = verifySemanticFactIntegrity({
    sourceText: String(target.source_text ?? ""),
    candidateText,
  });
  let wordingOk = true;
  try {
    assertAllowedWording(candidateText);
  } catch {
    wordingOk = false;
  }
  const issues = [...fact.violations];
  if (!wordingOk) {
    issues.push({
      code: "PROHIBITED_SUBJECTIVE_WORDING",
      message: "Candidate translation contains prohibited subjective wording and needs manual revision.",
    });
  }
  const cleanPass = fact.ok && wordingOk && item?.candidate_status !== "needs_review";
  await db.query(
    `UPDATE inspection_result_translations
     SET translated_text = $2,
         fact_check_passed = $3,
         fact_check_issues = $4::jsonb,
         status = $5,
         updated_at = now()
     WHERE id = $1 AND confirmed_at IS NULL`,
    [
      target.id,
      candidateText,
      cleanPass,
      JSON.stringify(issues),
      cleanPass ? "ai_draft" : "manual_required",
    ],
  );
}

export const reportExceptionSchema = z.object({
  exception_type: z.enum([
    "uninspectable",
    "missing_spec_or_tolerance",
    "tool_calibration_issue",
    "late_evidence_conflict",
    "sample_damage_discovered",
    "destructive_test_blocked",
    "other",
  ]),
  check_key: z.string().trim().max(120).nullable().optional(),
  component: z.string().trim().max(80).nullable().optional(),
  note_zh: z.string().trim().min(2).max(2000),
  note_en: z.string().trim().max(2000).nullable().optional(),
  evidence_media_ids: z.array(z.string().uuid()).max(20).default([]),
  escalate_to_ticket: z.boolean().default(false),
});

export async function reportTaskWorkbenchException(
  db: DB,
  actor: Actor,
  taskId: string,
  rawBody: Record<string, unknown>,
) {
  await requireStaffPermission(db, actor, "qc.exception_manage");
  const input = reportExceptionSchema.parse(rawBody);
  const taskMeta = await one<{
    id: string;
    state: string;
    assignee_id: string | null;
    org_id: string;
    order_id: string;
    public_no: string;
  }>(
    db,
    `SELECT t.id, t.state, t.assignee_id, o.org_id, o.id AS order_id, o.public_no
     FROM inspection_tasks t
     JOIN order_lines l ON l.id = t.order_line_id
     JOIN orders o ON o.id = l.order_id
     WHERE t.id = $1
     FOR UPDATE OF t`,
    [taskId],
  );
  const warehouseId = await resolveTaskWarehouseId(db, taskId);
  await assertWarehouseAccess(db, actor, warehouseId);
  guard(
    !taskMeta.assignee_id ||
      taskMeta.assignee_id === actor.id ||
      actor.roles.includes("warehouse_admin") ||
      actor.roles.includes("super_admin") ||
      actor.roles.includes("reviewer") ||
      actor.roles.includes("support"),
    "TASK_ASSIGNED_TO_OTHER",
    "This inspection task is assigned to another inspector.",
    403,
  );
  guard(taskMeta.state !== "VOID", "INVALID_TASK_STATE", "Cannot report exception on a VOID task.", 422);

  if (input.evidence_media_ids.length > 0) {
    const validMedia = await db.query<{ id: string }>(
      `SELECT id
       FROM media_assets
       WHERE id = ANY($1::uuid[])
         AND status = 'ready'
         AND (
           task_id = $2
           OR (task_id IS NULL AND order_id = $3)
           OR (task_id IS NULL AND order_id IS NULL AND org_id = $4)
         )`,
      [input.evidence_media_ids, taskId, taskMeta.order_id, taskMeta.org_id],
    );
    guard(
      validMedia.rowCount === new Set(input.evidence_media_ids).size,
      "INVALID_EVIDENCE_MEDIA",
      "All exception evidence media assets must be ready and belong to this task, order, or customer organization.",
      422,
    );
  }

  if (input.note_en) assertAllowedWording(input.note_en);

  let ticketId: string | null = null;
  if (input.escalate_to_ticket) {
    ticketId = uuid();
    const category = input.exception_type === "sample_damage_discovered" ? "damage_or_loss" : "measurement_dispute";
    await db.query(
      `INSERT INTO tickets (id, public_no, org_id, order_id, category, subject, state, details, next_action_at)
       VALUES ($1, $2, $3, $4, $5, $6, 'waiting_internal', $7::jsonb, now() + interval '24 hours')`,
      [
        ticketId,
        code("WEX-"),
        taskMeta.org_id,
        taskMeta.order_id,
        category,
        `Workbench exception (${input.exception_type}) on ${taskMeta.public_no}`,
        JSON.stringify({
          task_id: taskId,
          exception_type: input.exception_type,
          check_key: input.check_key ?? null,
          component: input.component ?? null,
          note_zh: input.note_zh,
          note_en: input.note_en ?? null,
        }),
      ],
    );
  }

  const inserted = await one<Record<string, unknown>>(
    db,
    `INSERT INTO inspection_task_exceptions (
       id, task_id, org_id, order_id, warehouse_id,
       exception_type, check_key, component, note_zh, note_en,
       evidence_media_ids, status, ticket_id, reported_by
     ) VALUES (
       $1, $2, $3, $4, $5,
       $6, $7, $8, $9, $10,
       $11::uuid[], $12, $13, $14
     ) RETURNING *`,
    [
      uuid(),
      taskId,
      taskMeta.org_id,
      taskMeta.order_id,
      warehouseId,
      input.exception_type,
      input.check_key ?? null,
      input.component ?? null,
      input.note_zh,
      input.note_en ?? null,
      input.evidence_media_ids,
      ticketId ? "escalated" : "open",
      ticketId,
      actor.id,
    ],
  );

  await audit(db, actor, "workbench_exception_reported", "inspection_task_exceptions", String(inserted.id), {
    task_id: taskId,
    exception_type: input.exception_type,
    status: inserted.status,
    ticket_id: ticketId,
  });

  return inserted;
}

export const resolveExceptionSchema = z.object({
  resolution_note: z.string().trim().min(2).max(2000),
});

export async function resolveTaskWorkbenchException(
  db: DB,
  actor: Actor,
  taskId: string,
  exceptionId: string,
  rawBody: Record<string, unknown>,
) {
  await requireStaffPermission(db, actor, "qc.exception_manage");
  const input = resolveExceptionSchema.parse(rawBody);
  const exc = await one<Record<string, unknown>>(
    db,
    `SELECT * FROM inspection_task_exceptions WHERE id = $1 AND task_id = $2 FOR UPDATE`,
    [exceptionId, taskId],
  );
  await assertWarehouseAccess(db, actor, (exc.warehouse_id as string | null) ?? (await resolveTaskWarehouseId(db, taskId)));
  guard(exc.status !== "resolved", "EXCEPTION_ALREADY_RESOLVED", "This workbench exception is already resolved.", 409);

  const updated = await one<Record<string, unknown>>(
    db,
    `UPDATE inspection_task_exceptions
     SET status = 'resolved',
         resolved_by = $3,
         resolved_at = now(),
         resolution_note = $4
     WHERE id = $1 AND task_id = $2
     RETURNING *`,
    [exceptionId, taskId, actor.id, input.resolution_note],
  );

  await audit(db, actor, "workbench_exception_resolved", "inspection_task_exceptions", exceptionId, {
    task_id: taskId,
    resolution_note: input.resolution_note,
  });

  return updated;
}

export async function getOrderInspectionWorkbenchIndex(db: DB, actor: Actor, orderIdOrNo: string) {
  role(actor, "inspector", "reviewer", "warehouse_admin", "super_admin", "support");
  const orderRow = await one<{
    id: string;
    public_no: string;
    org_id: string;
    state: string;
    revision: number;
    sla_due_at: Date | null;
    samples_ready_at: Date | null;
    customer_notes: string | null;
  }>(
    db,
    UUID_RE.test(orderIdOrNo)
      ? `SELECT id, public_no, org_id, state, revision, sla_due_at, samples_ready_at, customer_notes FROM orders WHERE id = $1::uuid`
      : `SELECT id, public_no, org_id, state, revision, sla_due_at, samples_ready_at, customer_notes FROM orders WHERE public_no = $1`,
    [orderIdOrNo],
  );

  const warehouseIds = await resolveOrderWarehouseIds(db, orderRow.id);
  for (const wid of warehouseIds) {
    await assertWarehouseAccess(db, actor, wid);
  }

  const tasks = (
    await db.query<Record<string, unknown>>(
      `SELECT t.id, t.state, t.revision, t.order_line_id, t.assignee_id, u.display_name AS assignee_name,
              t.group_id, t.active_camera_preset_code, t.workbench_autosave_at, t.last_sync_client_seq,
              w.id AS item_id, COALESCE(w.code, carton.code) AS item_code, w.actual_attributes, t.carton_package_id,
              sl.code AS location_code, COALESCE(pkg.code, carton.code) AS package_code,
              e.id AS expected_item_id, e.position AS expected_position, e.declared_fields,
              so.title AS service_title, st.code AS service_code,
              (SELECT count(DISTINCT (ir.item_key, ir.component))::int FROM inspection_results ir WHERE ir.task_id = t.id) AS done_count,
              (SELECT count(*)::int FROM inspection_results ir WHERE ir.task_id = t.id AND ir.attempt = (
                SELECT max(ir2.attempt) FROM inspection_results ir2
                WHERE ir2.task_id = t.id AND ir2.item_key = ir.item_key AND ir2.component = ir.component
              ) AND (ir.status = 'OBSERVED_ISSUE' OR COALESCE(ir.details->>'severity', '') IN ('material_issue', 'attention', 'uncertain'))) AS issue_count,
              (SELECT count(*)::int FROM order_instruction_task_bindings b WHERE b.task_id = t.id) AS applied_instruction_count,
              (SELECT count(*)::int FROM order_instruction_task_bindings b WHERE b.task_id = t.id AND b.acknowledged_at IS NULL) AS unack_instruction_count,
              (SELECT count(*)::int FROM inspection_task_exceptions ex WHERE ex.task_id = t.id AND ex.status = 'open') AS open_exception_count
       FROM inspection_tasks t
       JOIN order_lines l ON l.id = t.order_line_id
       JOIN service_offers so ON so.id = l.offer_id
       JOIN service_types st ON st.id = so.service_type_id
       LEFT JOIN users u ON u.id = t.assignee_id
       LEFT JOIN order_line_item_links a ON a.id = t.assignment_id
       LEFT JOIN warehouse_items w ON w.id = a.item_id
       LEFT JOIN packages pkg ON pkg.id = w.package_id
       LEFT JOIN storage_locations sl ON sl.id = w.location_id
       LEFT JOIN expected_items e ON e.id = a.expected_item_id
       LEFT JOIN packages carton ON carton.id = t.carton_package_id
       WHERE l.order_id = $1 AND t.state <> 'VOID'
       ORDER BY l.id, e.position NULLS LAST, w.code NULLS LAST, t.id`,
      [orderRow.id],
    )
  ).rows;

  const recommended =
    tasks.find((t) => t.assignee_id === actor.id && ["IN_PROGRESS", "ASSIGNED"].includes(String(t.state))) ??
    tasks.find((t) => ["IN_PROGRESS", "ASSIGNED", "READY"].includes(String(t.state))) ??
    tasks[0] ??
    null;

  const activeTaskDetail = recommended ? await taskDetail(db, actor, String(recommended.id)) : null;

  return {
    order: orderRow,
    tasks,
    recommended_task_id: recommended ? String(recommended.id) : null,
    active_task: activeTaskDetail,
  };
}
