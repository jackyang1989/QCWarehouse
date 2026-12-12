import { z } from "zod";
import type { DB } from "../db";
import { requireCustomerActive, requireStaffMfa } from "./auth";
import { audit, guard, organization, Problem, uuid, type Actor } from "./common";
import { assertWarehouseAccess, resolveScopedWarehouses } from "./label-templates";
import { pauseOrResumeOrderStorageForPlatformRework } from "./ordinary-storage";
import { computeEffectiveStaffPermissions, requireStaffPermission } from "./rbac-admin";
import { canonicalJson } from "./report-facts";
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

async function resolveOrderWarehouseId(db: DB, orderId: string, orderLineId?: string | null): Promise<string | null> {
  const row = (
    await db.query<{ warehouse_id: string | null }>(
      `SELECT COALESCE(
         (SELECT t.warehouse_id
          FROM inspection_tasks t
          JOIN order_lines ol ON ol.id = t.order_line_id
          WHERE ol.order_id = $1 AND t.warehouse_id IS NOT NULL AND t.state <> 'VOID'
          ORDER BY t.id DESC LIMIT 1),
         (SELECT COALESCE(sl.warehouse_id, p.warehouse_id)
          FROM order_line_item_links l
          JOIN order_lines ol ON ol.id = l.order_line_id
          JOIN warehouse_items w ON w.id = l.item_id
          LEFT JOIN storage_locations sl ON sl.id = w.location_id
          LEFT JOIN packages p ON p.id = w.package_id
          WHERE ol.order_id = $1 AND l.unlinked_at IS NULL
          ORDER BY l.linked_at DESC LIMIT 1),
         (SELECT t.warehouse_id
          FROM inspection_tasks t
          WHERE t.order_line_id = $2 AND t.warehouse_id IS NOT NULL
          LIMIT 1)
       ) AS warehouse_id`,
      [orderId, orderLineId ?? null],
    )
  ).rows[0];
  return row?.warehouse_id ?? null;
}

async function collectOrderCustodyState(db: DB, orderId: string) {
  const items = (
    await db.query<{ item_id: string; custody_state: string }>(
      `SELECT DISTINCT w.id AS item_id, w.custody_state
       FROM order_line_item_links l
       JOIN order_lines ol ON ol.id = l.order_line_id
       JOIN warehouse_items w ON w.id = l.item_id
       WHERE ol.order_id = $1 AND l.unlinked_at IS NULL`,
      [orderId],
    )
  ).rows;
  const inWarehouseItemIds = items
    .filter((i) => i.custody_state === "received" || i.custody_state === "stored")
    .map((i) => i.item_id);
  const allItemIds = items.map((i) => i.item_id);
  const physicalCustody: "in_warehouse" | "partially_outbound" | "fully_outbound" =
    inWarehouseItemIds.length === 0
      ? "fully_outbound"
      : inWarehouseItemIds.length === items.length
        ? "in_warehouse"
        : "partially_outbound";
  return { allItemIds, inWarehouseItemIds, physicalCustody };
}

async function revokeActiveSharesForReport(
  db: DB,
  businessReportId: string,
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
       RETURNING id, recipient_label`,
      [businessReportId, actorId, revokeReason],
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
         AND (
           order_id = $2
           OR ($3::uuid[] <> '{}'::uuid[] AND item_id = ANY($3::uuid[]))
         )
       FOR UPDATE`,
      [args.orgId, args.orderId, args.allItemIds],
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

  return {
    case: caseRow,
    overrides: overrides.rows,
    benchmark_impacts: benchmarkImpacts.rows,
    notifications: notifications.rows,
  };
}

export async function openReportCorrectionCase(db: DB, actor: Actor, rawInput: unknown) {
  await requireCorrectionStaffOpen(db, actor);
  const input = openReportCorrectionSchema.parse(rawInput ?? {});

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

  const warehouseId = await resolveOrderWarehouseId(db, reportRow.order_id, reportRow.order_line_id);
  await assertWarehouseAccess(db, actor, warehouseId);

  const releaseRow = (
    await db.query<{
      id: string;
      fact_version_id: string;
      release_code: string;
      release_kind: string;
    }>(
      input.affected_release_id
        ? `SELECT id, fact_version_id, release_code, release_kind
           FROM report_publish_releases
           WHERE id = $1 AND business_report_id = $2`
        : `SELECT id, fact_version_id, release_code, release_kind
           FROM report_publish_releases
           WHERE business_report_id = $1
           ORDER BY published_at DESC, id DESC
           LIMIT 1`,
      input.affected_release_id
        ? [input.affected_release_id, reportRow.id]
        : [reportRow.id],
    )
  ).rows[0];
  guard(
    releaseRow,
    "INVALID_CORRECTION_TARGET",
    "Business report must have at least one published release before opening a correction case.",
    409,
  );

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
  const custody = await collectOrderCustodyState(db, reportRow.order_id);
  const frozenItemIds = custody.physicalCustody === "fully_outbound" ? [] : custody.inWarehouseItemIds;
  const revokedShares = await revokeActiveSharesForReport(
    db,
    reportRow.id,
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

  const warehouseId = await resolveOrderWarehouseId(db, caseRow.order_id);
  await assertWarehouseAccess(db, actor, warehouseId);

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
    actor.id,
    `report_revoked:${caseRow.case_code}`,
  );
  const combinedRevokedShareIds = Array.from(
    new Set([...caseRow.revoked_share_ids, ...extraShares.map((s) => s.id)]),
  );

  const custody = await collectOrderCustodyState(db, caseRow.order_id);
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

  const caseRow = (
    await db.query<CorrectionCaseRow>(
      `SELECT * FROM report_correction_cases WHERE id = $1 FOR UPDATE`,
      [caseId],
    )
  ).rows[0];
  guard(caseRow, "NOT_FOUND", `Report correction case '${caseId}' not found.`, 404);

  const warehouseId = await resolveOrderWarehouseId(db, caseRow.order_id);
  await assertWarehouseAccess(db, actor, warehouseId);

  guard(
    caseRow.status !== "superseded" && caseRow.status !== "closed_with_limitations",
    "INVALID_CORRECTION_STATE",
    `Cannot initiate re-inspection for terminal correction case (${caseRow.status}).`,
    409,
  );

  const custody = await collectOrderCustodyState(db, caseRow.order_id);
  if (caseRow.physical_custody_at_open === "fully_outbound" || custody.inWarehouseItemIds.length === 0) {
    throw new Problem(
      "REINSPECTION_BLOCKED_OUTBOUND",
      "Cannot initiate warehouse re-inspection because all commissioned items have already left warehouse custody.",
      409,
    );
  }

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

  const warehouseId = await resolveOrderWarehouseId(db, caseRow.order_id);
  await assertWarehouseAccess(db, actor, warehouseId);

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

  const warehouseId = await resolveOrderWarehouseId(db, caseRow.order_id);
  await assertWarehouseAccess(db, actor, warehouseId);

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
      caseRow.paused_clock_ids,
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

  const warehouseId = await resolveOrderWarehouseId(db, caseRow.order_id);
  await assertWarehouseAccess(db, actor, warehouseId);

  guard(
    caseRow.status !== "superseded" && caseRow.status !== "closed_with_limitations",
    "INVALID_CORRECTION_STATE",
    `Correction case '${caseRow.case_code}' is already in terminal state (${caseRow.status}).`,
    409,
  );

  const custody = await collectOrderCustodyState(db, caseRow.order_id);
  guard(
    caseRow.physical_custody_at_open === "fully_outbound" || custody.inWarehouseItemIds.length === 0,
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
      caseRow.paused_clock_ids,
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
      `SELECT c.*, br.report_code,
              COALESCE(
                (SELECT t.warehouse_id FROM inspection_tasks t
                 JOIN order_lines ol ON ol.id = t.order_line_id
                 WHERE ol.order_id = c.order_id AND t.warehouse_id IS NOT NULL AND t.state <> 'VOID'
                 ORDER BY t.id DESC LIMIT 1),
                (SELECT COALESCE(sl.warehouse_id, p.warehouse_id)
                 FROM order_line_item_links l
                 JOIN order_lines ol ON ol.id = l.order_line_id
                 JOIN warehouse_items w ON w.id = l.item_id
                 LEFT JOIN storage_locations sl ON sl.id = w.location_id
                 LEFT JOIN packages p ON p.id = w.package_id
                 WHERE ol.order_id = c.order_id AND l.unlinked_at IS NULL
                 ORDER BY l.linked_at DESC LIMIT 1)
              ) AS warehouse_id
       FROM report_correction_cases c
       JOIN report_business_reports br ON br.id = c.business_report_id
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

  const warehouseId = await resolveOrderWarehouseId(db, caseRow.order_id);
  await assertWarehouseAccess(db, actor, warehouseId);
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
