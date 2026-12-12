import type { DB } from "../db";
import { migrationCatalog } from "../db/migration-catalog.js";

declare const QCW_BUILT_MIGRATIONS: string;
type Migration = { name: string; sha256: string };
const migrations: Migration[] = typeof QCW_BUILT_MIGRATIONS === "string"
  ? JSON.parse(QCW_BUILT_MIGRATIONS) : migrationCatalog();

// The table matters as much as the trigger name. Keep parity with gate.sh.
const pairs = [
  ["public.audit_events", "immutable_audit"],
  ["public.tracking_snapshots", "immutable_logistics"],
  ["public.report_versions", "freeze_report"],
  ["public.template_versions", "freeze_template"],
  ["public.inspection_quotes", "freeze_inspection_quote"],
  ["public.dispatch_quote_versions", "freeze_dispatch_quote"],
];
export async function deploymentHealth(db: Pick<DB, "query">) {
  const rows = (await db.query<Migration>("SELECT name, sha256 FROM public.qc_migrations")).rows;
  const applied = new Map(rows.map(row => [row.name, row.sha256]));
  const matches = migrations.length > 0 && migrations.length === rows.length &&
    migrations.every(row => applied.get(row.name) === row.sha256);
  const triggers = (await db.query<{ name: string }>(
    `SELECT required.name FROM unnest($1::text[], $2::text[]) AS required(relation, name)
       JOIN pg_catalog.pg_trigger t ON t.tgrelid = to_regclass(required.relation)
       AND t.tgname = required.name AND NOT t.tgisinternal AND t.tgenabled IN ('O','A')
       ORDER BY required.name`, [pairs.map(pair => pair[0]), pairs.map(pair => pair[1])],
  )).rows.map(row => row.name);
  return {
    ready: matches && triggers.length === pairs.length, migrations_match: matches,
    applied: rows.length, expected: migrations.length, latest: [...applied.keys()].sort().at(-1) ?? null,
    triggers, required_triggers: pairs.length,
  };
}

// Same fact used for the dashboard, named receipt, application and second
// approval. Keep earlier verified history; it is not perpetual authorization.
export const recoveryEvidenceSql = `
  SELECT v.*, COALESCE(
    v.measured_rpo_seconds BETWEEN 0 AND p.target_rpo_seconds
    AND v.measured_rto_ms BETWEEN 1 AND p.target_rto_seconds::bigint * 1000
    AND (b.manifest_json->>'archived_at')::timestamptz BETWEEN now() - make_interval(secs => p.target_rpo_seconds) AND now()
    AND p.backup_target_instance_id = b.independent_copy_storage_instance_id
    AND s.visibility_scope = 'private_evidence'
    AND EXISTS (SELECT 1 FROM storage_instances a WHERE a.storage_role = 'primary' AND a.lifecycle_state = 'active'
      AND a.visibility_scope = 'private_evidence' AND a.environment = s.environment)
    AND NOT EXISTS (SELECT 1 FROM storage_instances a WHERE a.storage_role = 'primary' AND a.lifecycle_state = 'active'
      AND a.bucket = s.bucket), false) AS meets_target
  FROM trusted_restore_verifications v JOIN backup_runs b ON b.id = v.backup_run_id
  JOIN backup_policies p ON p.policy_key = b.policy_key
  JOIN storage_instances s ON s.id = b.independent_copy_storage_instance_id`;

export async function recoveryObjective(db: Pick<DB, "query">, reviewedOnly: boolean) {
  return (await db.query<{
    backup_run_id: string; reviewed: boolean; finished_at: Date; archived_at: Date; manifest_sha256: string;
    run_code: string; age_seconds: number; measured_rpo_seconds: number; measured_rto_ms: number;
    target_rpo_seconds: number; target_rto_seconds: number; meets_target: boolean;
  }>(
    `SELECT v.backup_run_id, r.id IS NOT NULL AS reviewed, v.finished_at, b.run_code, b.manifest_sha256,
       (b.manifest_json->>'archived_at')::timestamptz AS archived_at,
       extract(epoch FROM now() - (b.manifest_json->>'archived_at')::timestamptz)::int AS age_seconds,
       v.measured_rpo_seconds, v.measured_rto_ms, p.target_rpo_seconds, p.target_rto_seconds,
       v.meets_target
     FROM (${recoveryEvidenceSql}) v JOIN backup_runs b ON b.id = v.backup_run_id
     JOIN backup_policies p ON p.policy_key = b.policy_key
     LEFT JOIN trusted_reviewed_recoveries r ON r.restore_verification_run_id = v.id
     WHERE NOT $1::boolean OR r.id IS NOT NULL ORDER BY v.finished_at DESC, v.id DESC LIMIT 1`,
    [reviewedOnly],
  )).rows[0] ?? null;
}
