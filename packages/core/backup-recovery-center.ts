import { z } from "zod";
import type { DB } from "../db";
import { requireStaffMfa } from "./auth";
import { audit, guard, one, role, uuid, type Actor } from "./common";
import { backupScheduleSlot } from "./backup-schedule";
import { recoveryEvidenceSql, recoveryObjective } from "./deployment-health";

const updateBackupPolicySchema = z.object({
  enabled: z.boolean().optional(),
  schedule_cron: z.string().trim().min(5).max(80).optional(),
  timezone: z.string().trim().min(2).max(64).optional(),
  retention_daily_count: z.number().int().min(1).max(3650).optional(),
  retention_weekly_count: z.number().int().min(0).max(520).optional(),
  backup_target_instance_id: z.string().uuid().nullable().optional(),
  db_backup_mode: z.enum(["logical_pg_dump", "physical_wal_pitr"]).optional(),
  pitr_verified: z.boolean().optional(),
  encryption_key_version: z.string().trim().min(2).max(64).optional(),
  target_rpo_seconds: z.number().int().min(60).max(604_800).optional(),
  target_rto_seconds: z.number().int().min(60).max(604_800).optional(),
}).strict();

const createBackupRunSchema = z.object({
  trigger_kind: z.enum(["scheduled", "manual", "pre_migration", "pre_release"]).default("manual"),
  git_sha: z.string().trim().min(7).max(64).optional(),
  db_dump_uri: z.string().trim().min(4).max(400).optional(),
  db_dump_bytes: z.number().int().min(0).optional(),
  db_dump_sha256: z.string().trim().regex(/^[a-f0-9]{64}$/i).optional(),
  missing_objects_count: z.number().int().min(0).default(0),
  error_code: z.string().trim().min(2).max(80).optional(),
  error_summary: z.string().trim().min(2).max(500).optional(),
  independent_copy_storage_instance_id: z.string().uuid().optional(),
}).strict();

const verifyRestoreSchema = z.object({}).strict();

export const OPS_RESTORE_RUNBOOK_STEPS = [
  "1. Enable site.maintenance_mode = true (SoD) and verify all outbound payment/email/shipping workers drained.",
  "2. Capture emergency pre-restore live DB snapshot before touching target instance.",
  "3. Verify the selected independent backup with `node scripts/verify-backup-restore-e2e.mjs --backup-run <id>` on the isolated operations runner.",
  "4. Execute DBA pg_restore on target environment, replay `recovery_revocation_tombstones`, and reconcile external Stripe/Kuaidi100/Postmark watermarks.",
  "5. Resume workers and disable site.maintenance_mode after SoD sign-off.",
] as const;

export async function countResurrectedTombstoneZombies(db: Pick<DB, "query">) {
  const row = await one<{
    zombie_revoked_device_leases: number;
    zombie_revoked_devices: number;
    zombie_staff_sessions: number;
    zombie_report_shares: number;
    zombie_media_links_or_records: number;
    zombie_closed_users_or_sessions: number;
    zombie_customer_sessions: number;
    zombie_revoked_payment_links: number;
    zombie_withdrawn_whatsapp: number;
    zombie_purged_ai_cache_or_jobs: number;
    zombie_deidentified_codes_or_addresses: number;
  }>(
    db,
    `SELECT
       (SELECT COUNT(*)::int FROM device_control_leases l JOIN recovery_revocation_tombstones t ON t.entity_type = 'device_revocation' AND t.entity_id = l.device_id WHERE l.status = 'active') AS zombie_revoked_device_leases,
       (SELECT COUNT(*)::int FROM warehouse_devices d JOIN recovery_revocation_tombstones t ON t.entity_type = 'device_revocation' AND t.entity_id = d.id WHERE d.approval_status <> 'revoked' OR d.device_secret_hash IS NOT NULL) AS zombie_revoked_devices,
       (SELECT COUNT(*)::int FROM sessions s JOIN recovery_revocation_tombstones t ON t.entity_type = 'staff_session_revocation' AND t.entity_id = s.user_id WHERE s.revoked_at IS NULL) AS zombie_staff_sessions,
       (
         (SELECT COUNT(*)::int FROM report_shares rs JOIN recovery_revocation_tombstones t ON t.entity_type = 'report_share_revocation' AND t.entity_id = rs.id WHERE rs.revoked_at IS NULL) +
         (SELECT COUNT(*)::int FROM business_report_shares brs JOIN recovery_revocation_tombstones t ON t.entity_type = 'report_share_revocation' AND t.entity_id = brs.id WHERE brs.revoked_at IS NULL)
       ) AS zombie_report_shares,
       (
         (SELECT COUNT(*)::int FROM media_evidence_links mel JOIN recovery_revocation_tombstones t ON t.entity_type = 'media_controlled_delete' AND t.entity_id = mel.evidence_id WHERE mel.status = 'active') +
         (SELECT COUNT(*)::int FROM media_evidence_records mer JOIN recovery_revocation_tombstones t ON t.entity_type = 'media_controlled_delete' AND t.entity_id = mer.id WHERE mer.processing_state <> 'cancelled' OR mer.customer_visible = true)
       ) AS zombie_media_links_or_records,
       (
         (SELECT COUNT(*)::int FROM sessions s JOIN recovery_revocation_tombstones t ON t.entity_type = 'customer_account_closure' AND t.entity_id = s.user_id WHERE s.revoked_at IS NULL) +
         (SELECT COUNT(*)::int FROM users u JOIN recovery_revocation_tombstones t ON t.entity_type = 'customer_account_closure' AND t.entity_id = u.id WHERE u.status <> 'closed') +
         (SELECT COUNT(*)::int FROM auth_identities ai JOIN recovery_revocation_tombstones t ON t.entity_type = 'customer_account_closure' AND t.entity_id = ai.user_id WHERE ai.status <> 'revoked')
       ) AS zombie_closed_users_or_sessions,
       (SELECT COUNT(*)::int FROM sessions s JOIN recovery_revocation_tombstones t ON t.entity_type = 'customer_session_revocation' AND t.entity_id = s.user_id WHERE s.revoked_at IS NULL) AS zombie_customer_sessions,
       (SELECT COUNT(*)::int FROM billing_payment_links p JOIN recovery_revocation_tombstones t ON t.entity_type = 'payment_link_revocation' AND t.entity_id = p.id WHERE p.state = 'active') AS zombie_revoked_payment_links,
       (
         (SELECT COUNT(*)::int FROM customer_whatsapp_contacts wc JOIN recovery_revocation_tombstones t ON t.entity_type = 'whatsapp_consent_revocation' AND t.entity_id = wc.user_id WHERE wc.verification_status <> 'revoked' OR wc.consent_status <> 'withdrawn') +
         (SELECT COUNT(*)::int FROM notification_channel_deliveries d JOIN recovery_revocation_tombstones t ON t.entity_type = 'whatsapp_consent_revocation' AND t.entity_id = d.recipient_user_id WHERE d.channel = 'whatsapp' AND d.state IN ('queued', 'deferred'))
       ) AS zombie_withdrawn_whatsapp,
       (
         (SELECT COUNT(*)::int FROM ai_translation_jobs j JOIN recovery_revocation_tombstones t ON t.entity_type = 'ai_cache_purge' AND j.tenant_scope_key = 'org:' || t.entity_id::text WHERE j.status IN ('queued', 'retry_wait', 'running')) +
         (SELECT COUNT(*)::int FROM ai_translation_cache c JOIN recovery_revocation_tombstones t ON t.entity_type = 'ai_cache_purge' AND c.tenant_scope_key = 'org:' || t.entity_id::text WHERE c.invalidated_at IS NULL)
       ) AS zombie_purged_ai_cache_or_jobs,
       (
         (SELECT COUNT(*)::int FROM customer_receiving_code_history ch JOIN recovery_revocation_tombstones t ON t.entity_type = 'privacy_deidentification' AND t.entity_id = ch.user_id WHERE ch.status = 'active') +
         (SELECT COUNT(*)::int FROM customer_address_book ab JOIN recovery_revocation_tombstones t ON t.entity_type = 'privacy_deidentification' WHERE ab.org_id IN (SELECT org_id FROM memberships WHERE user_id = t.entity_id) AND ab.status <> 'archived')
       ) AS zombie_deidentified_codes_or_addresses`,
  );
  return row;
}

const requestProdApprovalSchema = z.object({
  backup_run_id: z.string().uuid(),
  restore_verification_run_id: z.string().uuid(),
  target_environment: z.string().trim().min(2).max(120),
  maintenance_mode_confirmed: z.boolean(),
  rollback_plan: z.string().trim().min(8).max(2000),
  external_watermark_plan: z.string().trim().min(8).max(2000),
}).strict();

const decideProdApprovalSchema = z.object({
  decision: z.enum(["approved_for_ops_runbook", "rejected"]),
  reason: z.string().trim().min(4).max(1000).optional(),
}).strict();

export async function collectDomainWatermarkSnapshot(db: Pick<DB, "query">) {
  const migRes = await db.query<{ cnt: number; latest: string | null }>(
    `SELECT COUNT(*)::int AS cnt, MAX(name) AS latest FROM qc_migrations`,
  );
  const finRes = await db.query<{
    payments_cents: string;
    refunds_cents: string;
    charges_cents: string;
    receivables_cents: string;
    paid_receivables_cents: string;
  }>(
    `SELECT
       COALESCE((SELECT SUM(amount_cents) FROM payments WHERE state = 'succeeded'), 0)::bigint::text AS payments_cents,
       COALESCE((SELECT SUM(amount_cents) FROM refunds WHERE state = 'succeeded'), 0)::bigint::text AS refunds_cents,
       COALESCE((SELECT SUM(amount_cents) FROM charge_items), 0)::bigint::text AS charges_cents,
       COALESCE((SELECT SUM(amount_cents) FROM receivable_obligations WHERE voided_at IS NULL AND state NOT IN ('cancelled', 'superseded')), 0)::bigint::text AS receivables_cents,
       COALESCE((SELECT SUM(paid_cents) FROM receivable_obligations WHERE voided_at IS NULL AND state NOT IN ('cancelled', 'superseded')), 0)::bigint::text AS paid_receivables_cents`,
  );
  const orderCoexistRes = await db.query<{ total_orders: number; modular_orders: number; legacy_orders: number }>(
    `SELECT
       COUNT(*)::int AS total_orders,
       COUNT(*) FILTER (WHERE EXISTS (SELECT 1 FROM order_lines ol WHERE ol.order_id = orders.id))::int AS modular_orders,
       COUNT(*) FILTER (WHERE NOT EXISTS (SELECT 1 FROM order_lines ol WHERE ol.order_id = orders.id))::int AS legacy_orders
     FROM orders`,
  );
  const regRes = await db.query<{ active_region_versions: number; published_freight_versions: number; address_snapshots: number }>(
    `SELECT
       (SELECT COUNT(*)::int FROM region_dataset_versions WHERE status = 'active') AS active_region_versions,
       (SELECT COUNT(*)::int FROM freight_rate_template_versions WHERE status = 'published') AS published_freight_versions,
       (SELECT COUNT(*)::int FROM address_snapshots) AS address_snapshots`,
  );
  const commsRes = await db.query<{ sent_or_delivered_emails: number; open_or_resolved_tickets: number; whatsapp_deliveries: number; privacy_requests: number }>(
    `SELECT
       (SELECT COUNT(*)::int FROM email_deliveries WHERE state IN ('submitted', 'delivered')) AS sent_or_delivered_emails,
       (SELECT COUNT(*)::int FROM tickets) AS open_or_resolved_tickets,
       (SELECT COUNT(*)::int FROM notification_channel_deliveries WHERE channel = 'whatsapp') AS whatsapp_deliveries,
       (SELECT COUNT(*)::int FROM privacy_requests) AS privacy_requests`,
  );
  const i18nRes = await db.query<{ enabled_locales: number; total_locales: number; frozen_report_facts: number; published_variants: number }>(
    `SELECT
       (SELECT COUNT(*)::int FROM i18n_locales WHERE enabled) AS enabled_locales,
       (SELECT COUNT(*)::int FROM i18n_locales) AS total_locales,
       (SELECT COUNT(*)::int FROM report_fact_versions WHERE status = 'frozen') AS frozen_report_facts,
       (SELECT COUNT(*)::int FROM report_language_variants WHERE published_at IS NOT NULL) AS published_variants`,
  );
  const aiRes = await db.query<{ ai_usage_entries: number; ai_translation_jobs: number; ai_eval_runs: number }>(
    `SELECT
       (SELECT COUNT(*)::int FROM ai_invocations) AS ai_usage_entries,
       (SELECT COUNT(*)::int FROM ai_translation_jobs) AS ai_translation_jobs,
       (SELECT COUNT(*)::int FROM ai_translation_eval_runs) AS ai_eval_runs`,
  );
  const storageRes = await db.query<{ ready_objects: number; active_instances: number; primary_instance_id: string | null }>(
    `SELECT
       (SELECT COUNT(*)::int FROM storage_objects WHERE status = 'ready') AS ready_objects,
       (SELECT COUNT(*)::int FROM storage_instances WHERE lifecycle_state = 'active') AS active_instances,
       (SELECT id FROM storage_instances WHERE storage_role = 'primary' AND lifecycle_state = 'active' LIMIT 1) AS primary_instance_id`,
  );
  const tombRes = await db.query<{ total: number; distinct_kinds: number }>(
    `SELECT COUNT(*)::int AS total, COUNT(DISTINCT entity_type)::int AS distinct_kinds FROM recovery_revocation_tombstones`,
  );

  return {
    migrations_count: migRes.rows[0].cnt,
    latest_migration: migRes.rows[0].latest,
    finance: finRes.rows[0],
    orders_coexistence: orderCoexistRes.rows[0],
    regions_freight: regRes.rows[0],
    communications_privacy: commsRes.rows[0],
    i18n_reports: i18nRes.rows[0],
    ai_usage: aiRes.rows[0],
    storage: storageRes.rows[0],
    tombstones: tombRes.rows[0],
  };
}

export async function getBackupRecoveryCenterOverview(db: DB, actor: Actor) {
  role(actor, "super_admin");
  const policyRow = await db.query(`SELECT * FROM backup_policies WHERE policy_key = 'primary_system_backup'`);
  const runsRes = await db.query(
    `SELECT id, run_code, policy_key, trigger_kind,
            CASE WHEN status IN ('integrity_verified', 'awaiting_restore_drill', 'restore_verified') AND NOT proof.verified
                 THEN 'historical_unverified' ELSE status END AS status,
            git_sha, latest_migration, migrations_count, schedule_slot, execution_format,
            retention.disposition AS retention_disposition, retention.keep_daily, retention.keep_weekly,
            db_dump_uri, db_dump_bytes, db_dump_sha256, independent_copy_storage_instance_id,
            proof.verified AS independent_copy_verified, proof.reviewable AS eligible_for_review, object_manifest_count, missing_objects_count, manifest_sha256,
            encryption_key_version, error_code, error_summary, triggered_by, started_at, finished_at, created_at
     FROM backup_runs b CROSS JOIN LATERAL (
       SELECT EXISTS (SELECT 1 FROM trusted_restore_verifications v WHERE v.backup_run_id = b.id) AS verified,
              EXISTS (SELECT 1 FROM (${recoveryEvidenceSql}) v WHERE v.backup_run_id = b.id AND v.meets_target) AS reviewable
     ) proof LEFT JOIN backup_retention_review retention ON retention.backup_run_id = b.id
       ORDER BY created_at DESC LIMIT 30`,
  );
  const verRes = await db.query(
    `SELECT * FROM restore_verification_runs ORDER BY created_at DESC LIMIT 30`,
  );
  const receipts = await db.query(
    `SELECT v.id, v.backup_run_id, v.run_code, b.run_code AS backup_code, b.manifest_json->>'archived_at' AS archived_at
       FROM trusted_reviewed_recoveries r JOIN (${recoveryEvidenceSql}) v ON v.id = r.restore_verification_run_id AND v.meets_target
       JOIN backup_runs b ON b.id = v.backup_run_id
       ORDER BY v.finished_at DESC`,
  );
  const appRes = await db.query<{
    id: string;
    backup_run_id: string;
    restore_verification_run_id: string;
    target_environment: string;
    status: string;
    maintenance_mode_confirmed: boolean;
    rollback_plan: string;
    external_watermark_plan: string;
    requested_by: string;
    approved_by: string | null;
    rejection_reason: string | null;
    approved_at: Date | null;
    created_at: Date;
    evidence_verified: boolean;
  }>(
    `SELECT a.*, EXISTS (SELECT 1 FROM trusted_reviewed_recoveries r JOIN (${recoveryEvidenceSql}) v
        ON v.id = r.restore_verification_run_id AND v.meets_target
        WHERE v.id = a.restore_verification_run_id AND v.backup_run_id = a.backup_run_id) AS evidence_verified
     FROM production_restore_approvals a ORDER BY created_at DESC LIMIT 20`,
  );
  const instancesRes = await db.query<{ id: string; instance_key: string; provider_type: string; bucket: string; storage_role: string; lifecycle_state: string; environment: string; visibility_scope: string; allow_reads: boolean; allow_new_writes: boolean }>(
    `SELECT id, instance_key, provider_type, bucket, storage_role, lifecycle_state, environment, visibility_scope, allow_reads, allow_new_writes
     FROM storage_instances ORDER BY (storage_role = 'primary') DESC, instance_key ASC`,
  );
  const tombByKindRes = await db.query<{ entity_type: string; cnt: number; last_replayed_at: Date | null }>(
    `SELECT entity_type, COUNT(*)::int AS cnt, MAX(last_replayed_at) AS last_replayed_at
     FROM recovery_revocation_tombstones
     GROUP BY entity_type ORDER BY entity_type ASC`,
  );

  const policy = policyRow.rows[0] ?? null;
  const runs = runsRes.rows as Array<{ id: string; status: string; independent_copy_verified: boolean }>;
  const verifications = verRes.rows as Array<{
    id: string;
    backup_run_id: string;
    status: string;
    domain_integrity_checks?: { cap28_zero_resurrection?: boolean };
  }>;
  const backupTarget = policy?.backup_target_instance_id
    ? instancesRes.rows.find((i) => i.id === policy.backup_target_instance_id && i.lifecycle_state === "active") ?? null
    : null;
  const primaries = instancesRes.rows.filter(i => i.storage_role === "primary" && i.lifecycle_state === "active");
  const primaryInstance = primaries.find(i => !backupTarget || (i.environment === backupTarget.environment && i.visibility_scope === "private_evidence")) ?? null;
  const distinctBackupTargetConfigured = Boolean(
    backupTarget && backupTarget.storage_role === "independent_backup" && backupTarget.visibility_scope === "private_evidence"
      && primaryInstance && !primaries.some(i => i.bucket === backupTarget.bucket),
  );

  const latestRun = runs[0] ?? null;
  const objective = await recoveryObjective(db, false);
  let honestStatus: "verified" | "awaiting_restore_drill" | "degraded" | "unknown" = "unknown";
  if (!latestRun) {
    honestStatus = "unknown";
  } else if (latestRun.status === "failed") {
    honestStatus = "degraded";
  } else if (
    latestRun.status === "restore_verified" &&
    latestRun.independent_copy_verified === true &&
    distinctBackupTargetConfigured
  ) {
    honestStatus = objective?.backup_run_id === latestRun.id && objective.meets_target ? "verified" : "degraded";
  } else if (
    latestRun.status === "awaiting_restore_drill" ||
    latestRun.status === "integrity_verified" ||
    latestRun.status === "restore_verified" || latestRun.status === "historical_unverified" || latestRun.status === "queued"
  ) {
    honestStatus = "awaiting_restore_drill";
  }

  return {
    honest_status: honestStatus,
    recovery_objective: objective,
    policy,
    independent_storage_copies: {
      primary_instance_id: primaryInstance?.id ?? null,
      backup_target_instance_id: backupTarget?.id ?? null,
      distinct_backup_target_configured: distinctBackupTargetConfigured,
      status: distinctBackupTargetConfigured ? "configured_distinct" : "unconfigured",
      instances: instancesRes.rows,
    },
    backup_runs: runs,
    restore_verification_runs: verifications,
    reviewed_recovery_receipts: receipts.rows,
    production_restore_approvals: appRes.rows.map((row) => ({
      ...row,
      status: row.status === "approved_for_ops_runbook" && !row.evidence_verified ? "historical_unverified" : row.status,
      ops_runbook_steps: row.status === "approved_for_ops_runbook" && row.evidence_verified ? [...OPS_RESTORE_RUNBOOK_STEPS] : [],
    })),
    tombstone_counts: tombByKindRes.rows,
  };
}

export async function updateBackupPolicy(db: DB, actor: Actor, rawInput: unknown, sessionHash: string) {
  role(actor, "super_admin");
  await requireStaffMfa(db, actor, sessionHash, 15);
  const input = updateBackupPolicySchema.parse(rawInput ?? {});

  const current = await one<{
    policy_key: string;
    enabled: boolean;
    schedule_cron: string;
    timezone: string;
    retention_daily_count: number;
    retention_weekly_count: number;
    backup_target_instance_id: string | null;
    db_backup_mode: "logical_pg_dump" | "physical_wal_pitr";
    pitr_verified: boolean;
    encryption_key_version: string;
    target_rpo_seconds: number;
    target_rto_seconds: number;
  }>(db, `SELECT * FROM backup_policies WHERE policy_key = 'primary_system_backup' FOR UPDATE`);

  const timezone = input.timezone ?? current.timezone;
  try {
    backupScheduleSlot(input.schedule_cron ?? current.schedule_cron, timezone);
  } catch {
    guard(false, "VALIDATION_FAILED", "Specify a valid five-field cron schedule and timezone.", 422);
  }
  const validZone = await one<{ valid: boolean }>(db, "SELECT EXISTS(SELECT 1 FROM pg_timezone_names WHERE name = $1) AS valid", [timezone]);
  guard(validZone.valid, "VALIDATION_FAILED", "Timezone not recognized by PostgreSQL.", 422);
  const nextMode = input.db_backup_mode ?? current.db_backup_mode;
  let nextPitrVerified = current.pitr_verified;
  if (nextMode === "logical_pg_dump") {
    if (input.pitr_verified === true) {
      guard(
        false,
        "BACKUP_PITR_UNSUPPORTED_FOR_LOGICAL",
        "PITR verification cannot be enabled while backup mode is logical_pg_dump.",
        422,
      );
    }
    nextPitrVerified = false;
  } else if (input.pitr_verified === true && !current.pitr_verified) {
    const pitrProof = await one<{ ok: boolean }>(
      db,
      `SELECT EXISTS(
         SELECT 1 FROM trusted_restore_verifications
         WHERE status = 'passed'
           AND COALESCE((domain_integrity_checks->>'pitr_wal_verified')::boolean, false) = true
       ) AS ok`,
    );
    guard(
      pitrProof.ok,
      "VALIDATION_FAILED",
      "PITR verification flag is evidence-gated and requires a passed WAL/PITR restore verification run.",
      422,
    );
    nextPitrVerified = true;
  } else if (input.pitr_verified === false) {
    nextPitrVerified = false;
  }

  const nextTargetId =
    input.backup_target_instance_id !== undefined ? input.backup_target_instance_id : current.backup_target_instance_id;
  if (nextTargetId) {
    const targetInst = (
      await db.query<{ id: string; storage_role: string; lifecycle_state: string; bucket: string }>(
        `SELECT id, storage_role, lifecycle_state, bucket FROM storage_instances WHERE id = $1`,
        [nextTargetId],
      )
    ).rows[0];
    guard(targetInst && targetInst.lifecycle_state === "active", "VALIDATION_FAILED", "Backup storage instance must be active.", 422);
    const primaryInst = (
      await db.query<{ id: string; bucket: string }>(
        `SELECT id, bucket FROM storage_instances WHERE storage_role = 'primary' AND lifecycle_state = 'active' LIMIT 1`,
      )
    ).rows[0];
    if (targetInst.storage_role === "primary" || (primaryInst && (targetInst.id === primaryInst.id || targetInst.bucket === primaryInst.bucket))) {
      guard(
        false,
        "BACKUP_TARGET_SAME_AS_PRIMARY",
        "Independent backup copy cannot share the same instance or bucket as primary object storage.",
        422,
      );
    }
    guard(targetInst.storage_role === "independent_backup", "VALIDATION_FAILED", "A dedicated independent backup target is required.", 422);
  }

  const updated = await one(
    db,
    `UPDATE backup_policies
     SET enabled = $1,
         schedule_cron = $2,
         timezone = $3,
         retention_daily_count = $4,
         retention_weekly_count = $5,
         backup_target_instance_id = $6,
         db_backup_mode = $7,
         pitr_verified = $8,
         encryption_key_version = $9,
         target_rpo_seconds = $10,
         target_rto_seconds = $11,
         updated_by = $12,
         updated_at = now()
     WHERE policy_key = 'primary_system_backup'
     RETURNING *`,
    [
      input.enabled ?? current.enabled,
      input.schedule_cron ?? current.schedule_cron,
      input.timezone ?? current.timezone,
      input.retention_daily_count ?? current.retention_daily_count,
      input.retention_weekly_count ?? current.retention_weekly_count,
      nextTargetId,
      nextMode,
      nextPitrVerified,
      input.encryption_key_version ?? current.encryption_key_version,
      input.target_rpo_seconds ?? current.target_rpo_seconds,
      input.target_rto_seconds ?? current.target_rto_seconds,
      actor.id,
    ],
  );
  await audit(db, actor, "update_backup_policy", "backup_policies", null, {
    db_backup_mode: nextMode,
    pitr_verified: nextPitrVerified,
    backup_target_instance_id: nextTargetId,
  });
  return { policy: updated };
}

export async function createLogicalBackupRun(db: DB, actor: Actor, rawInput: unknown, sessionHash: string) {
  role(actor, "super_admin");
  await requireStaffMfa(db, actor, sessionHash, 15);
  const input = createBackupRunSchema.parse(rawInput ?? {});
  const policy = await one<{ backup_target_instance_id: string | null; encryption_key_version: string }>(
    db, `SELECT backup_target_instance_id, encryption_key_version FROM backup_policies WHERE policy_key = 'primary_system_backup'`,
  );
  const targetCopyId = input.independent_copy_storage_instance_id ?? policy.backup_target_instance_id;
  if (targetCopyId) {
    const target = await one<{ shares_primary: boolean }>(db,
      `SELECT storage_role = 'primary' OR EXISTS (
         SELECT 1 FROM storage_instances p WHERE p.storage_role = 'primary' AND p.lifecycle_state = 'active'
           AND (p.id = t.id OR p.bucket = t.bucket)
       ) AS shares_primary FROM storage_instances t WHERE t.id = $1`, [targetCopyId],
    );
    guard(!target.shares_primary, "BACKUP_TARGET_SAME_AS_PRIMARY", "Independent backup copy must use a distinct storage instance and bucket.", 422);
  }

  const id = uuid();
  const runCode = `BKP-${Date.now()}-${id.slice(0, 6).toUpperCase()}`;
  const failed = Boolean(input.error_code) || input.missing_objects_count > 0;
  const status = failed ? "failed" : "queued";
  const row = await one(db,
    `INSERT INTO backup_runs (
       id, run_code, policy_key, trigger_kind, status, git_sha, independent_copy_storage_instance_id,
       missing_objects_count, encryption_key_version, error_code, error_summary, triggered_by, finished_at
     ) VALUES ($1, $2, 'primary_system_backup', $3, $4, $5, $6, $7, $8, $9, $10, $11,
               CASE WHEN $4 = 'failed' THEN now() ELSE NULL END)
     RETURNING *`,
    [id, runCode, input.trigger_kind, status, input.git_sha ?? null, targetCopyId, input.missing_objects_count,
      policy.encryption_key_version, failed ? input.error_code ?? "MISSING_BACKUP_OBJECTS" : null,
      failed ? input.error_summary ?? "Backup registration reported missing objects or an error." : null, actor.id],
  );
  await audit(db, actor, "create_backup_run", "backup_runs", id, { run_code: runCode, status });
  return { backup_run: row };
}

export async function executeIsolatedRestoreVerification(db: DB, actor: Actor, backupRunId: string, rawInput: unknown, sessionHash: string) {
  role(actor, "super_admin");
  await requireStaffMfa(db, actor, sessionHash, 15);
  verifyRestoreSchema.parse(rawInput ?? {});

  const backup = (await db.query<{ id: string; run_code: string; manifest_json: { archived_at: string }; manifest_sha256: string; db_dump_sha256: string }>(
    `SELECT b.id, b.run_code, b.manifest_json, b.manifest_sha256, b.db_dump_sha256 FROM backup_runs b
       JOIN backup_policies p ON p.policy_key = b.policy_key
       WHERE b.id = $1 FOR SHARE OF b,p`, [backupRunId],
  )).rows[0];
  guard(backup, "BACKUP_RUN_NOT_FOUND", "Backup run not found.", 404);
  const evidence = (await db.query<{
    id: string; target_db_fingerprint: string; environment_kind: string; started_at: Date; finished_at: Date;
    measured_rpo_seconds: number; measured_rto_ms: number; tombstone_replay_summary: unknown; domain_integrity_checks: unknown;
  }>(
    `SELECT * FROM (${recoveryEvidenceSql}) v WHERE v.backup_run_id = $1 AND v.meets_target`, [backupRunId],
  )).rows[0];
  guard(evidence, "BACKUP_EVIDENCE_REQUIRED", "A controlled CLI verification for this independent backup is required.", 409);

  const recorded = await db.query(
    `INSERT INTO recovery_runs (id, restored_to, started_at, finished_at, reconciliation, approved_by, restore_verification_run_id)
     VALUES ($1, $2, $3, $4, $5::jsonb, $6, $7) ON CONFLICT (restore_verification_run_id) DO NOTHING`,
    [uuid(), backup.manifest_json.archived_at, evidence.started_at, evidence.finished_at, JSON.stringify({
      evidence_mode: "real_isolated_restore",
      verified: true,
      isolated_environment: true,
      production_verified: false,
      environment: evidence.environment_kind,
      environment_fingerprint: evidence.target_db_fingerprint,
      backup_reference: backup.run_code,
      restore_verification_run_id: evidence.id,
      manifest_sha256: backup.manifest_sha256,
      dump_sha256: backup.db_dump_sha256,
      rpo_seconds: evidence.measured_rpo_seconds,
      rto_seconds: Math.max(1, Math.round(evidence.measured_rto_ms / 1000)),
      zero_resurrection_verified: true,
    }), actor.id, evidence.id],
  );
  if (recorded.rowCount) {
    await audit(db, actor, "execute_isolated_restore_verification", "restore_verification_runs", evidence.id, { backup_run_id: backupRunId });
  }
  return {
    restore_verification_run: evidence,
    tombstone_summary: evidence.tombstone_replay_summary,
    domain_integrity_checks: evidence.domain_integrity_checks,
  };
}

async function hasReviewedBackupEvidence(db: DB, backupRunId: string, verificationId: string) {
  await db.query(
    `SELECT b.id FROM backup_runs b JOIN storage_instances s ON s.id = b.independent_copy_storage_instance_id
     JOIN backup_policies p ON p.policy_key = b.policy_key WHERE b.id = $1 FOR SHARE OF b, s, p`, [backupRunId],
  );
  const result = await db.query(
    `SELECT 1 FROM (${recoveryEvidenceSql}) v
     JOIN recovery_runs r ON r.restore_verification_run_id = v.id
     WHERE v.backup_run_id = $1 AND v.id = $2 AND v.meets_target`, [backupRunId, verificationId],
  );
  return Boolean(result.rowCount);
}

export async function requestProductionRestoreApproval(db: DB, actor: Actor, rawInput: unknown, sessionHash: string) {
  role(actor, "super_admin");
  await requireStaffMfa(db, actor, sessionHash, 15);
  const input = requestProdApprovalSchema.parse(rawInput ?? {});

  const backupRun = (
    await db.query<{ id: string }>(
      `SELECT id FROM backup_runs WHERE id = $1`,
      [input.backup_run_id],
    )
  ).rows[0];
  guard(backupRun, "BACKUP_RUN_NOT_FOUND", "Backup run not found.", 404);
  guard(
    await hasReviewedBackupEvidence(db, backupRun.id, input.restore_verification_run_id),
    "BACKUP_NOT_RESTORE_VERIFIED",
    "Production restore approval requires reviewed controlled CLI evidence for this backup.",
    409,
  );
  guard(
    input.maintenance_mode_confirmed === true,
    "VALIDATION_FAILED",
    "Maintenance mode / traffic freeze confirmation is required before requesting production restore approval.",
    422,
  );

  const approval = await one(
    db,
    `INSERT INTO production_restore_approvals (
       id, backup_run_id, restore_verification_run_id, target_environment, status,
       maintenance_mode_confirmed, rollback_plan, external_watermark_plan, requested_by
     ) VALUES ($1, $2, $3, $4, 'pending_approval', true, $5, $6, $7)
     RETURNING *`,
    [
      uuid(),
      backupRun.id,
      input.restore_verification_run_id,
      input.target_environment,
      input.rollback_plan,
      input.external_watermark_plan,
      actor.id,
    ],
  );
  await audit(db, actor, "request_production_restore_approval", "production_restore_approvals", String((approval as { id: string }).id), {
    backup_run_id: backupRun.id,
    target_environment: input.target_environment,
  });
  return { approval };
}

export async function decideProductionRestoreApproval(
  db: DB,
  actor: Actor,
  approvalId: string,
  rawInput: unknown,
  sessionHash: string,
) {
  role(actor, "super_admin");
  await requireStaffMfa(db, actor, sessionHash, 15);
  const input = decideProdApprovalSchema.parse(rawInput ?? {});

  const current = (
    await db.query<{
      id: string;
      status: string;
      requested_by: string;
      backup_run_id: string;
      restore_verification_run_id: string;
      target_environment: string;
    }>(`SELECT id, status, requested_by, backup_run_id, restore_verification_run_id, target_environment FROM production_restore_approvals WHERE id = $1 FOR UPDATE`, [
      approvalId,
    ])
  ).rows[0];
  guard(current, "NOT_FOUND", "Production restore approval request not found.", 404);
  guard(current.status === "pending_approval", "INVALID_STATE_TRANSITION", "Approval request is already decided.", 409);
  guard(
    current.requested_by !== actor.id,
    "BACKUP_RESTORE_SOD_REQUIRED",
    "Production restore approval requires a distinct second active super_admin (SoD).",
    403,
  );

  if (input.decision === "approved_for_ops_runbook") {
    guard(
      await hasReviewedBackupEvidence(db, current.backup_run_id, current.restore_verification_run_id),
      "BACKUP_NOT_RESTORE_VERIFIED",
      "The restore evidence is unverified or the backup is no longer eligible.",
      409,
    );
  }

  const updated = await one(
    db,
    `UPDATE production_restore_approvals
     SET status = $2,
         approved_by = $3,
         approved_at = now(),
         rejection_reason = $4
     WHERE id = $1
     RETURNING *`,
    [approvalId, input.decision, actor.id, input.decision === "rejected" ? (input.reason ?? "Rejected by approver") : null],
  );

  await audit(db, actor, "decide_production_restore_approval", "production_restore_approvals", approvalId, {
    decision: input.decision,
    target_environment: current.target_environment,
  });

  const runbook =
    input.decision === "approved_for_ops_runbook" ? [...OPS_RESTORE_RUNBOOK_STEPS] : [];

  return { approval: updated, ops_runbook_steps: runbook };
}

export type ScheduledBackupDispatchResult = {
  policies_checked: number;
  executed_count: number;
  alerts_opened_or_updated: number;
  alerts_resolved: number;
  affected: number;
  results: Array<{
    policy_key: string;
    schedule_slot: string | null;
    executed: boolean;
    healthy: boolean;
    alert_code: string | null;
    latest_run_id: string | null;
    latest_run_status: string | null;
    execution_error: string | null;
  }>;
};

export async function evaluateAndDispatchScheduledBackups(
  db: Pick<DB, "query">,
  opts?: {
    now?: Date;
    executeBackup?: (
      policyKey: string,
      scheduleSlot: string,
    ) => Promise<{ executed?: boolean; run_id?: string | null; status?: string; error?: string } | void>;
  },
): Promise<ScheduledBackupDispatchResult> {
  const now = opts?.now ?? new Date();
  const policies = (
    await db.query<{
      policy_key: string;
      schedule_cron: string;
      timezone: string;
      target_rpo_seconds: number;
    }>(
      `SELECT policy_key, schedule_cron, timezone, target_rpo_seconds
       FROM backup_policies
       WHERE enabled = true
       ORDER BY policy_key ASC`,
    )
  ).rows;

  let executedCount = 0;
  let alertsOpenedOrUpdated = 0;
  let alertsResolved = 0;
  const results: ScheduledBackupDispatchResult["results"] = [];

  for (const policy of policies) {
    let slot: string | null = null;
    let scheduleError: string | null = null;
    try {
      slot = backupScheduleSlot(policy.schedule_cron, policy.timezone, now);
    } catch (err) {
      scheduleError = err instanceof Error ? err.message : "BACKUP_INVALID_SCHEDULE";
    }

    let executed = false;
    let executionError: string | null = null;
    if (slot && opts?.executeBackup) {
      const existingSlot = (
        await db.query<{ exists: boolean }>(
          `SELECT EXISTS (
             SELECT 1 FROM backup_runs WHERE policy_key = $1 AND schedule_slot = $2
           ) AS exists`,
          [policy.policy_key, slot],
        )
      ).rows[0]?.exists;
      if (!existingSlot) {
        try {
          const execRes = await opts.executeBackup(policy.policy_key, slot);
          if (!execRes || execRes.executed !== false) {
            executed = true;
            executedCount += 1;
          }
          if (execRes && typeof execRes.error === "string" && execRes.error.trim()) {
            executionError = execRes.error.trim();
          }
        } catch (err) {
          executionError = err instanceof Error ? err.message : String(err);
        }
      }
    }

    const latestRun = (
      await db.query<{
        id: string;
        run_code: string;
        status: string;
        error_code: string | null;
        error_summary: string | null;
        finished_at: Date | null;
      }>(
        `SELECT id, run_code, status, error_code, error_summary, finished_at
         FROM backup_runs
         WHERE policy_key = $1
         ORDER BY created_at DESC
         LIMIT 1`,
        [policy.policy_key],
      )
    ).rows[0] ?? null;

    const latestGoodRun = (
      await db.query<{
        id: string;
        run_code: string;
        status: string;
        finished_at: Date;
      }>(
        `SELECT id, run_code, status, finished_at
         FROM backup_runs
         WHERE policy_key = $1
           AND status IN ('integrity_verified', 'awaiting_restore_drill', 'restore_verified')
           AND finished_at IS NOT NULL
         ORDER BY (status = 'restore_verified') DESC, finished_at DESC
         LIMIT 1`,
        [policy.policy_key],
      )
    ).rows[0] ?? null;

    const ageSeconds = latestGoodRun
      ? Math.max(0, Math.round((now.getTime() - new Date(latestGoodRun.finished_at).getTime()) / 1000))
      : null;

    let alertCode: string | null = null;
    let severity: "warning" | "critical" = "warning";
    let titleEn = "";
    let titleZh = "";
    let summary = "";
    let runbookHint = "Configure SOURCE_DATABASE_URL, RECOVERY_ISOLATED_ADMIN_URL, and QCW_BACKUP_EXECUTOR_ENABLED=1 on the controlled worker or run manual backup & restore verification.";

    if (scheduleError) {
      alertCode = "BACKUP_POLICY_SCHEDULE_INVALID";
      severity = "warning";
      titleEn = `Backup policy ${policy.policy_key} has an invalid schedule`;
      titleZh = `备份策略 ${policy.policy_key} 调度配置无效`;
      summary = `Schedule validation failed (${scheduleError}) for cron='${policy.schedule_cron}' timezone='${policy.timezone}'.`;
      runbookHint = "Fix schedule_cron or timezone in /admin/backups policy settings.";
    } else if (executionError) {
      alertCode = "BACKUP_SCHEDULE_EXECUTION_FAILED";
      severity = "critical";
      titleEn = `Scheduled backup execution failed for ${policy.policy_key}`;
      titleZh = `定时备份执行失败（${policy.policy_key}）`;
      summary = `Controlled backup dispatch at slot ${slot ?? "n/a"} failed: ${executionError}. Latest good run: ${latestGoodRun?.run_code ?? "none"}.`;
    } else if (latestRun?.status === "failed") {
      alertCode = "BACKUP_SCHEDULED_RUN_FAILED";
      severity = "critical";
      titleEn = `Latest backup run failed (${policy.policy_key})`;
      titleZh = `最近一次备份运行失败（${policy.policy_key}）`;
      summary = `Latest backup run ${latestRun.run_code} failed (${latestRun.error_code ?? "UNKNOWN"}: ${latestRun.error_summary ?? "no details"}).`;
    } else if (!latestGoodRun) {
      alertCode = "BACKUP_RPO_MISSING_VERIFIED_RUN";
      severity = "warning";
      titleEn = `No verified backup run within RPO (${policy.policy_key})`;
      titleZh = `尚无满足 RPO 的有效备份记录（${policy.policy_key}）`;
      summary = `Policy ${policy.policy_key} (target RPO ${policy.target_rpo_seconds}s) has no completed backup run. executor_configured=${Boolean(opts?.executeBackup)}.`;
    } else if (ageSeconds !== null && ageSeconds > policy.target_rpo_seconds) {
      alertCode = "BACKUP_RPO_OVERDUE";
      severity = ageSeconds > policy.target_rpo_seconds * 2 ? "critical" : "warning";
      titleEn = `Backup RPO overdue (${policy.policy_key})`;
      titleZh = `系统备份已超过 RPO 时限（${policy.policy_key}）`;
      summary = `Latest completed backup ${latestGoodRun.run_code} is ${ageSeconds}s old, exceeding target RPO ${policy.target_rpo_seconds}s. executor_configured=${Boolean(opts?.executeBackup)}.`;
    }

    const dedupKey = `backup_schedule_overdue:${policy.policy_key}`.slice(0, 160);
    if (alertCode) {
      await db.query(
        `INSERT INTO monitoring_alerts (
           id, dedup_key, domain_key, severity, status, alert_code,
           title_en, title_zh, summary, runbook_hint,
           linked_entity_type, linked_entity_id
         ) VALUES ($1, $2, 'backup_recovery', $3, 'open', $4, $5, $6, $7, $8, 'backup_policy', $9)
         ON CONFLICT (dedup_key) WHERE status IN ('open', 'acknowledged') DO UPDATE
         SET severity = CASE
               WHEN monitoring_alerts.severity = 'critical' OR EXCLUDED.severity = 'critical' THEN 'critical'
               ELSE EXCLUDED.severity
             END,
             alert_code = EXCLUDED.alert_code,
             title_en = EXCLUDED.title_en,
             title_zh = EXCLUDED.title_zh,
             summary = EXCLUDED.summary,
             runbook_hint = EXCLUDED.runbook_hint,
             last_seen_at = now(),
             occurrence_count = monitoring_alerts.occurrence_count + 1,
             updated_at = now()`,
        [
          uuid(),
          dedupKey,
          severity,
          alertCode,
          titleEn,
          titleZh,
          summary,
          runbookHint,
          policy.policy_key,
        ],
      );
      alertsOpenedOrUpdated += 1;
    } else {
      const resolvedRes = await db.query(
        `UPDATE monitoring_alerts
         SET status = 'resolved',
             resolved_at = now(),
             resolution_source = 'probe_recovery',
             updated_at = now()
         WHERE dedup_key = $1
           AND status IN ('open', 'acknowledged')`,
        [dedupKey],
      );
      if ((resolvedRes.rowCount ?? 0) > 0) {
        alertsResolved += resolvedRes.rowCount ?? 0;
      }
    }

    results.push({
      policy_key: policy.policy_key,
      schedule_slot: slot,
      executed,
      healthy: alertCode === null,
      alert_code: alertCode,
      latest_run_id: latestRun?.id ?? null,
      latest_run_status: latestRun?.status ?? null,
      execution_error: executionError,
    });
  }

  return {
    policies_checked: policies.length,
    executed_count: executedCount,
    alerts_opened_or_updated: alertsOpenedOrUpdated,
    alerts_resolved: alertsResolved,
    affected: executedCount + alertsOpenedOrUpdated + alertsResolved,
    results,
  };
}
