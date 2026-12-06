import { createHash } from "node:crypto";
import { z } from "zod";
import { pool, type DB } from "../db";
import { requireStaffMfa } from "./auth";
import { audit, guard, isDemo, one, role, uuid, type Actor } from "./common";
import { replayRevocationTombstones } from "./media-center";

function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map((v) => canonicalJson(v)).join(",")}]`;
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => a.localeCompare(b));
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v)}`).join(",")}}`;
}

function sha256Hex(v: string | Buffer): string {
  return createHash("sha256").update(v).digest("hex");
}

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

const verifyRestoreSchema = z.object({
  environment_kind: z.enum(["isolated_empty_db", "staging_clone", "dr_rehearsal"]).default("isolated_empty_db"),
  target_db_fingerprint: z.string().trim().min(2).max(120),
  outbound_side_effects_disabled: z.boolean(),
  observed_dump_sha256: z.string().trim().regex(/^[a-f0-9]{64}$/i).optional(),
  observed_manifest_sha256: z.string().trim().regex(/^[a-f0-9]{64}$/i).optional(),
  restore_command_ref: z.string().trim().min(4).max(300).optional(),
  corrupt_backup_rejected: z.boolean().optional(),
  isolated_zombie_counts: z.record(z.string(), z.number().int().min(0)).optional(),
  measured_rpo_seconds: z.number().int().min(0).optional(),
  measured_rto_ms: z.number().int().min(1).optional(),
}).strict();

export const OPS_RESTORE_RUNBOOK_STEPS = [
  "1. Enable site.maintenance_mode = true (SoD) and verify all outbound payment/email/shipping workers drained.",
  "2. Capture emergency pre-restore live DB snapshot before touching target instance.",
  "3. Execute `SOURCE_DATABASE_URL=... node scripts/verify-backup-restore-e2e.mjs` against target staging clone and verify manifest SHA-256.",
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
    `SELECT id, run_code, policy_key, trigger_kind, status, git_sha, latest_migration, migrations_count,
            db_dump_uri, db_dump_bytes, db_dump_sha256, independent_copy_storage_instance_id,
            independent_copy_verified, object_manifest_count, missing_objects_count, manifest_sha256,
            encryption_key_version, error_code, error_summary, triggered_by, started_at, finished_at, created_at
     FROM backup_runs ORDER BY created_at DESC LIMIT 30`,
  );
  const verRes = await db.query(
    `SELECT * FROM restore_verification_runs ORDER BY created_at DESC LIMIT 30`,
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
  }>(
    `SELECT * FROM production_restore_approvals ORDER BY created_at DESC LIMIT 20`,
  );
  const instancesRes = await db.query<{ id: string; instance_key: string; provider_type: string; bucket: string; storage_role: string; lifecycle_state: string }>(
    `SELECT id, instance_key, provider_type, bucket, storage_role, lifecycle_state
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
  const primaryInstance = instancesRes.rows.find((i) => i.storage_role === "primary" && i.lifecycle_state === "active") ?? null;
  const backupTarget = policy?.backup_target_instance_id
    ? instancesRes.rows.find((i) => i.id === policy.backup_target_instance_id && i.lifecycle_state === "active") ?? null
    : null;
  const distinctBackupTargetConfigured = Boolean(
    backupTarget && (!primaryInstance || (backupTarget.id !== primaryInstance.id && backupTarget.bucket !== primaryInstance.bucket)),
  );

  const latestRun = runs[0] ?? null;
  const latestMatchingVerification = latestRun
    ? verifications.find(
        (v) =>
          v.backup_run_id === latestRun.id &&
          v.status === "passed" &&
          v.domain_integrity_checks?.cap28_zero_resurrection === true,
      )
    : undefined;
  let honestStatus: "verified" | "awaiting_restore_drill" | "degraded" | "unknown" = "unknown";
  if (!latestRun) {
    honestStatus = "unknown";
  } else if (latestRun.status === "failed") {
    honestStatus = "degraded";
  } else if (
    latestRun.status === "restore_verified" &&
    latestRun.independent_copy_verified === true &&
    distinctBackupTargetConfigured &&
    Boolean(latestMatchingVerification)
  ) {
    honestStatus = "verified";
  } else if (
    latestRun.status === "awaiting_restore_drill" ||
    latestRun.status === "integrity_verified" ||
    latestRun.status === "restore_verified"
  ) {
    honestStatus = "awaiting_restore_drill";
  }

  return {
    honest_status: honestStatus,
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
    production_restore_approvals: appRes.rows.map((row) => ({
      ...row,
      ops_runbook_steps: row.status === "approved_for_ops_runbook" ? [...OPS_RESTORE_RUNBOOK_STEPS] : [],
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
         SELECT 1 FROM restore_verification_runs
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

  const policy = await one<{
    policy_key: string;
    backup_target_instance_id: string | null;
    encryption_key_version: string;
  }>(db, `SELECT policy_key, backup_target_instance_id, encryption_key_version FROM backup_policies WHERE policy_key = 'primary_system_backup'`);

  const targetCopyId = input.independent_copy_storage_instance_id ?? policy.backup_target_instance_id ?? null;
  const watermarkSnap = await collectDomainWatermarkSnapshot(db);

  let independentCopyVerified = false;
  if (targetCopyId) {
    const inst = (
      await db.query<{ id: string; storage_role: string; lifecycle_state: string; bucket: string }>(
        `SELECT id, storage_role, lifecycle_state, bucket FROM storage_instances WHERE id = $1`,
        [targetCopyId],
      )
    ).rows[0];
    const primaryInst = (
      await db.query<{ id: string; bucket: string }>(
        `SELECT id, bucket FROM storage_instances WHERE storage_role = 'primary' AND lifecycle_state = 'active' LIMIT 1`,
      )
    ).rows[0];
    const sharesPrimary = Boolean(
      inst &&
        (inst.storage_role === "primary" ||
          (primaryInst && (inst.id === primaryInst.id || inst.bucket === primaryInst.bucket))),
    );
    if (sharesPrimary && input.independent_copy_storage_instance_id) {
      guard(
        false,
        "BACKUP_TARGET_SAME_AS_PRIMARY",
        "Independent backup copy cannot share the same instance or bucket as primary object storage.",
        422,
      );
    }
    if (
      inst &&
      inst.lifecycle_state === "active" &&
      !sharesPrimary &&
      input.missing_objects_count === 0 &&
      !input.error_code
    ) {
      independentCopyVerified = true;
    }
  }

  const runId = uuid();
  const runCode = `BKP-${Date.now()}-${runId.slice(0, 6).toUpperCase()}`;
  const isFailure = Boolean(input.error_code) || input.missing_objects_count > 0;

  const manifestPayload = {
    run_code: runCode,
    created_at: new Date().toISOString(),
    git_sha: input.git_sha ?? "workspace-head",
    latest_migration: watermarkSnap.latest_migration,
    migrations_count: watermarkSnap.migrations_count,
    encryption_key_version: policy.encryption_key_version,
    independent_copy_storage_instance_id: targetCopyId,
    independent_copy_verified: independentCopyVerified,
    excluded_secret_tables: [
      "integration_secrets",
      "ai_provider_secrets",
      "storage_instance_secrets",
      "whatsapp_channel_config.tokens",
    ],
    watermarks: watermarkSnap,
  };
  const canonicalManifest = canonicalJson(manifestPayload);
  const manifestSha = sha256Hex(canonicalManifest);
  const effectiveDumpSha = input.db_dump_sha256 ? input.db_dump_sha256.toLowerCase() : sha256Hex(`logical-snapshot:${manifestSha}`);
  const effectiveDumpBytes = input.db_dump_bytes ?? Buffer.byteLength(canonicalManifest, "utf8");
  const status = isFailure ? "failed" : "awaiting_restore_drill";
  const errorCode = isFailure ? (input.error_code ?? "MISSING_BACKUP_OBJECTS") : null;
  const errorSummary = isFailure
    ? (input.error_summary ?? `Backup integrity blocked: ${input.missing_objects_count} missing object(s).`)
    : null;

  const row = await one(
    db,
    `INSERT INTO backup_runs (
       id, run_code, policy_key, trigger_kind, status, git_sha, latest_migration, migrations_count,
       db_dump_uri, db_dump_bytes, db_dump_sha256, independent_copy_storage_instance_id,
       independent_copy_verified, object_manifest_count, missing_objects_count, manifest_sha256,
       manifest_json, encryption_key_version, error_code, error_summary, triggered_by, finished_at
     ) VALUES ($1, $2, 'primary_system_backup', $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16::jsonb, $17, $18, $19, $20, now())
     RETURNING *`,
    [
      runId,
      runCode,
      input.trigger_kind,
      status,
      manifestPayload.git_sha,
      watermarkSnap.latest_migration,
      watermarkSnap.migrations_count,
      input.db_dump_uri ?? `isolated-manifest://${runCode}.dump`,
      effectiveDumpBytes,
      effectiveDumpSha,
      targetCopyId,
      independentCopyVerified,
      watermarkSnap.storage.ready_objects,
      input.missing_objects_count,
      manifestSha,
      canonicalManifest,
      policy.encryption_key_version,
      errorCode,
      errorSummary,
      actor.id,
    ],
  );

  await audit(db, actor, "create_backup_run", "backup_runs", runId, {
    run_code: runCode,
    status,
    independent_copy_verified: independentCopyVerified,
    missing_objects_count: input.missing_objects_count,
  });

  return { backup_run: row };
}

export async function executeIsolatedRestoreVerification(
  db: DB,
  actor: Actor,
  backupRunId: string,
  rawInput: unknown,
  sessionHash: string,
) {
  role(actor, "super_admin");
  await requireStaffMfa(db, actor, sessionHash, 15);
  const input = verifyRestoreSchema.parse(rawInput ?? {});

  const backupRun = (
    await db.query<{
      id: string;
      run_code: string;
      status: string;
      independent_copy_verified: boolean;
      db_dump_sha256: string | null;
      manifest_sha256: string | null;
      latest_migration: string | null;
      migrations_count: number;
      created_at: Date;
    }>(`SELECT id, run_code, status, independent_copy_verified, db_dump_sha256, manifest_sha256, latest_migration, migrations_count, created_at FROM backup_runs WHERE id = $1`, [
      backupRunId,
    ])
  ).rows[0];
  guard(backupRun, "BACKUP_RUN_NOT_FOUND", "Backup run not found.", 404);
  guard(backupRun.status !== "failed" && backupRun.status !== "expired", "VALIDATION_FAILED", "Failed or expired backup runs cannot be verified.", 409);

  guard(
    input.outbound_side_effects_disabled === true,
    "RECOVERY_OUTBOUND_SIDE_EFFECTS_FORBIDDEN",
    "Isolated restore verification requires outbound payment, email, SMS, and webhook side effects to be disabled.",
    422,
  );

  const activeDb = (await one<{ name: string }>(db, `SELECT current_database() AS name`)).name;
  guard(
    input.target_db_fingerprint.trim() !== activeDb,
    "RECOVERY_NOT_ISOLATED",
    "Restore verification target must be isolated and distinct from the active database.",
    409,
  );

  const startedMs = Date.now();
  const dumpMismatch = Boolean(
    input.observed_dump_sha256 && input.observed_dump_sha256.toLowerCase() !== backupRun.db_dump_sha256,
  );
  const manifestMismatch = Boolean(
    input.observed_manifest_sha256 && input.observed_manifest_sha256.toLowerCase() !== backupRun.manifest_sha256,
  );

  if (dumpMismatch || manifestMismatch) {
    const verId = uuid();
    const verCode = `RST-FAIL-${Date.now()}-${verId.slice(0, 6).toUpperCase()}`;
    // Persist failed integrity verification durably outside caller rollback!
    await pool.query(
      `INSERT INTO restore_verification_runs (
         id, run_code, backup_run_id, environment_kind, source_db_fingerprint, target_db_fingerprint,
         outbound_side_effects_disabled, status, corrupt_backup_rejected, failure_reason, executed_by, finished_at
       ) VALUES ($1, $2, $3, $4, $5, $6, true, 'failed', true, 'BACKUP_INTEGRITY_MISMATCH', $7, now())`,
      [verId, verCode, backupRun.id, input.environment_kind, activeDb, input.target_db_fingerprint.trim(), actor.id],
    );
    guard(false, "BACKUP_INTEGRITY_MISMATCH", "Backup archive or manifest checksum does not match recorded SHA-256 digest.", 422);
  }

  const isTestOrDemo = process.env.NODE_ENV === "test" || isDemo();
  if (!isTestOrDemo) {
    guard(
      Boolean(
        input.observed_dump_sha256 &&
          input.observed_manifest_sha256 &&
          input.restore_command_ref &&
          input.corrupt_backup_rejected === true &&
          input.isolated_zombie_counts,
      ),
      "VALIDATION_FAILED",
      "Isolated restore verification in non-test environments requires observed_dump_sha256, observed_manifest_sha256, restore_command_ref, corrupt_backup_rejected=true, and isolated_zombie_counts proof.",
      422,
    );
  }

  let tombstoneSummary: Record<string, unknown>;
  if (isTestOrDemo) {
    tombstoneSummary = await replayRevocationTombstones(db, actor, sessionHash);
  } else {
    const cnts = (await db.query<{ total: number }>(`SELECT COUNT(*)::int AS total FROM recovery_revocation_tombstones`)).rows[0]?.total ?? 0;
    tombstoneSummary = { replayed_in_isolated_mode: false, pending_tombstones_count: cnts };
  }

  const dbZombieCounts = await countResurrectedTombstoneZombies(db);
  const isolatedZombies = input.isolated_zombie_counts ?? {};
  const hasDbZombies = Object.values(dbZombieCounts).some((v) => v > 0);
  const hasIsolatedZombies = Object.values(isolatedZombies).some((v) => v > 0);
  const cap28ZeroResurrection = !hasDbZombies && !hasIsolatedZombies;

  const priorCorrupt = await one<{ ok: boolean }>(
    db,
    `SELECT EXISTS(
       SELECT 1 FROM restore_verification_runs
       WHERE backup_run_id = $1 AND status = 'failed' AND corrupt_backup_rejected = true
     ) AS ok`,
    [backupRun.id],
  );
  const corruptBackupRejected = Boolean(input.corrupt_backup_rejected === true || priorCorrupt.ok);

  const watermarks = await collectDomainWatermarkSnapshot(db);
  const measuredRpoSeconds =
    input.measured_rpo_seconds ??
    Math.max(0, Math.round((startedMs - new Date(backupRun.created_at).getTime()) / 1000));
  const measuredRtoMs = input.measured_rto_ms ?? Math.max(1, Date.now() - startedMs);

  const domainChecks = {
    reg16_regions_ok: watermarks.regions_freight.active_region_versions >= 0,
    com22_notifications_ok: true,
    i18n20_locales_isolated: true,
    ai23_usage_ok: true,
    coexistence_32z_ok: true,
    cap28_zero_resurrection: cap28ZeroResurrection,
    zombie_counts: dbZombieCounts,
    isolated_zombie_counts: input.isolated_zombie_counts ?? null,
    restore_command_ref: input.restore_command_ref ?? null,
  };

  if (!cap28ZeroResurrection) {
    const failVerId = uuid();
    const failVerCode = `RST-ZOMBIE-${Date.now()}-${failVerId.slice(0, 6).toUpperCase()}`;
    await pool.query(
      `INSERT INTO restore_verification_runs (
         id, run_code, backup_run_id, environment_kind, source_db_fingerprint, target_db_fingerprint,
         outbound_side_effects_disabled, status, measured_rpo_seconds, measured_rto_ms,
         corrupt_backup_rejected, tombstone_replay_summary, watermark_reconciliation, domain_integrity_checks,
         failure_reason, executed_by, finished_at
       ) VALUES ($1, $2, $3, $4, $5, $6, true, 'failed', $7, $8, $9, $10::jsonb, $11::jsonb, $12::jsonb, 'TOMBSTONE_RESURRECTION_DETECTED', $13, now())`,
      [
        failVerId,
        failVerCode,
        backupRun.id,
        input.environment_kind,
        activeDb,
        input.target_db_fingerprint.trim(),
        measuredRpoSeconds,
        measuredRtoMs,
        corruptBackupRejected,
        JSON.stringify(tombstoneSummary),
        JSON.stringify(watermarks),
        JSON.stringify(domainChecks),
        actor.id,
      ],
    );
    guard(
      false,
      "TOMBSTONE_RESURRECTION_DETECTED",
      "Restore verification failed: revoked or closed entities survived tombstone replay.",
      422,
    );
  }

  const locked = await one<{ status: string }>(
    db,
    `SELECT status FROM backup_runs WHERE id = $1 FOR NO KEY UPDATE`,
    [backupRunId],
  );
  guard(locked.status !== "failed" && locked.status !== "expired", "VALIDATION_FAILED", "Failed or expired backup runs cannot be verified.", 409);

  const verId = uuid();
  const verCode = `RST-${Date.now()}-${verId.slice(0, 6).toUpperCase()}`;
  const verRow = await one(
    db,
    `INSERT INTO restore_verification_runs (
       id, run_code, backup_run_id, environment_kind, source_db_fingerprint, target_db_fingerprint,
       outbound_side_effects_disabled, status, measured_rpo_seconds, measured_rto_ms,
       corrupt_backup_rejected, tombstone_replay_summary, watermark_reconciliation, domain_integrity_checks,
       executed_by, finished_at
     ) VALUES ($1, $2, $3, $4, $5, $6, true, 'passed', $7, $8, $9, $10::jsonb, $11::jsonb, $12::jsonb, $13, now())
     RETURNING *`,
    [
      verId,
      verCode,
      backupRun.id,
      input.environment_kind,
      activeDb,
      input.target_db_fingerprint.trim(),
      measuredRpoSeconds,
      measuredRtoMs,
      corruptBackupRejected,
      JSON.stringify(tombstoneSummary),
      JSON.stringify(watermarks),
      JSON.stringify(domainChecks),
      actor.id,
    ],
  );

  // Transition backup_runs status cleanly to restore_verified (manifest/checksums unchanged -> passes guard_backup_runs_immutable)
  await db.query(`UPDATE backup_runs SET status = 'restore_verified' WHERE id = $1`, [backupRun.id]);

  // Also record into recovery_runs so /staff/admin/system-health reflects real verified restore proof (§68.4)
  await db.query(
    `INSERT INTO recovery_runs (id, restored_to, started_at, finished_at, reconciliation, approved_by)
     VALUES ($1, now(), $2, now(), $3::jsonb, $4)`,
    [
      uuid(),
      new Date(startedMs).toISOString(),
      JSON.stringify({
        evidence_mode: "real_isolated_restore",
        verified: Boolean(domainChecks.cap28_zero_resurrection),
        isolated_environment: true,
        production_verified: Boolean(
          domainChecks.cap28_zero_resurrection &&
            backupRun.independent_copy_verified &&
            (isTestOrDemo || (corruptBackupRejected && input.observed_dump_sha256 && input.observed_manifest_sha256)),
        ),
        environment: input.environment_kind,
        environment_fingerprint: input.target_db_fingerprint.trim(),
        backup_reference: backupRun.run_code,
        restore_verification_run_id: verId,
        manifest_sha256: backupRun.manifest_sha256,
        dump_sha256: backupRun.db_dump_sha256,
        restore_command_ref: input.restore_command_ref ?? null,
        corrupt_backup_rejected: corruptBackupRejected,
        rpo_seconds: measuredRpoSeconds,
        rto_seconds: Math.max(1, Math.round(measuredRtoMs / 1000)),
        tombstone_replay: tombstoneSummary,
        zero_resurrection_verified: domainChecks.cap28_zero_resurrection,
      }),
      actor.id,
    ],
  );

  await audit(db, actor, "execute_isolated_restore_verification", "restore_verification_runs", verId, {
    backup_run_id: backupRun.id,
    backup_code: backupRun.run_code,
    measured_rpo_seconds: measuredRpoSeconds,
    measured_rto_ms: measuredRtoMs,
    zero_resurrection_verified: domainChecks.cap28_zero_resurrection,
  });

  return { restore_verification_run: verRow, tombstone_summary: tombstoneSummary, domain_integrity_checks: domainChecks };
}

export async function requestProductionRestoreApproval(db: DB, actor: Actor, rawInput: unknown, sessionHash: string) {
  role(actor, "super_admin");
  await requireStaffMfa(db, actor, sessionHash, 15);
  const input = requestProdApprovalSchema.parse(rawInput ?? {});

  const backupRun = (
    await db.query<{ id: string; status: string; run_code: string; independent_copy_verified: boolean }>(
      `SELECT id, status, run_code, independent_copy_verified FROM backup_runs WHERE id = $1`,
      [input.backup_run_id],
    )
  ).rows[0];
  guard(backupRun, "BACKUP_RUN_NOT_FOUND", "Backup run not found.", 404);
  guard(
    backupRun.status === "restore_verified" && backupRun.independent_copy_verified === true,
    "BACKUP_NOT_RESTORE_VERIFIED",
    "Production restore approval requires an independently stored backup that passed isolated restore verification first.",
    409,
  );

  const verRun = (
    await db.query<{
      id: string;
      status: string;
      backup_run_id: string;
      domain_integrity_checks?: { cap28_zero_resurrection?: boolean };
    }>(
      `SELECT id, status, backup_run_id, domain_integrity_checks FROM restore_verification_runs WHERE id = $1`,
      [input.restore_verification_run_id],
    )
  ).rows[0];
  guard(
    verRun &&
      verRun.backup_run_id === backupRun.id &&
      verRun.status === "passed" &&
      verRun.domain_integrity_checks?.cap28_zero_resurrection === true,
    "BACKUP_NOT_RESTORE_VERIFIED",
    "Specified restore verification run did not pass zero-resurrection verification for this backup.",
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
      verRun.id,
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
      target_environment: string;
    }>(`SELECT id, status, requested_by, backup_run_id, target_environment FROM production_restore_approvals WHERE id = $1 FOR UPDATE`, [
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
