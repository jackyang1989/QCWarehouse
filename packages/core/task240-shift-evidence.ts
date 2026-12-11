import { createHash, createPublicKey, verify } from "node:crypto";
import { z } from "zod";
import type { DB } from "../db";
import { audit, guard, lock, one } from "./common";

const digest = z.string().regex(/^[0-9a-f]{64}$/);
const manifestSchema = z.object({
  task: z.literal("TASK-240"),
  verdict: z.literal("verified_real_shift"),
  shift_id: z.uuid(),
  r06_snapshot_id: z.uuid(),
  reviewer_user_id: z.uuid(),
  trial_report_sha256: digest,
  candidate_git_sha: z.string().regex(/^[0-9a-f]{40}$/),
  started_at: z.iso.datetime(),
  ended_at: z.iso.datetime(),
  reviewed_at: z.iso.datetime(),
}).strict();

// This is only called by the controlled importer, never by a staff HTTP endpoint.
export async function importVerifiedTask240Shift(db: DB, bytes: Buffer, detachedSignature: string) {
  guard(bytes.length <= 16_384, "TASK240_EVIDENCE_INVALID", "Shift evidence manifest is too large.", 422);
  const trustedReviewer = z.uuid().safeParse(process.env.TASK240_INDEPENDENT_REVIEWER_ID);
  const trustedPublicKey = process.env.TASK240_REVIEW_PUBLIC_KEY;
  guard(trustedReviewer.success && trustedPublicKey, "TASK240_REVIEWER_NOT_CONFIGURED", "A trusted independent reviewer must be configured.", 409);
  const key = createPublicKey(trustedPublicKey);
  const signature = Buffer.from(detachedSignature, "base64url");
  guard(key.asymmetricKeyType === "ed25519" && signature.length === 64 && verify(null, bytes, key, signature),
    "TASK240_EVIDENCE_INVALID", "The shift manifest signature is invalid.", 422);

  const manifest = manifestSchema.parse(JSON.parse(bytes.toString("utf8")));
  guard(manifest.reviewer_user_id === trustedReviewer.data,
    "TASK240_EVIDENCE_INVALID", "The signed manifest must identify the configured independent reviewer.", 422);
  const sha = createHash("sha256").update(bytes).digest("hex");
  await lock(db, `task240-shift:${manifest.shift_id}:${manifest.r06_snapshot_id}`);
  const existing = (await db.query<{ id: string; manifest_sha256: string }>(
    "SELECT id, manifest_sha256 FROM task240_shift_verifications WHERE shift_id = $1 AND r06_snapshot_id = $2",
    [manifest.shift_id, manifest.r06_snapshot_id],
  )).rows[0];
  if (existing) {
    guard(existing.manifest_sha256 === sha, "TASK240_EVIDENCE_INVALID", "This shift and snapshot already have a different verification.", 409);
    return existing;
  }

  const eligible = await db.query(
    `SELECT 1 FROM staff_work_shifts s JOIN warehouses w ON w.id = s.warehouse_id
     JOIN labor_verification_snapshots v ON v.id = $2 AND v.warehouse_id = s.warehouse_id
     JOIN labor_verification_campaigns c ON c.id = v.campaign_id AND c.warehouse_id = s.warehouse_id
     JOIN users u ON u.id = $3 AND u.status = 'active'
     JOIN staff_roles r ON r.user_id = u.id AND r.role = 'reviewer'
     WHERE s.id = $1 AND s.status = 'completed' AND w.status = 'active'
       AND s.shift_date = ($4::timestamptz AT TIME ZONE w.timezone)::date
       AND $4::timestamptz < $5::timestamptz AND $5::timestamptz <= $6::timestamptz AND $6::timestamptz <= now()
       AND u.id <> s.user_id AND u.id <> v.computed_by AND u.id <> c.created_by
       AND c.evidence_mode = 'real_physical_trial' AND c.status <> 'superseded'
       AND v.readiness_verdict = 'READY_FOR_197B_BUSINESS_REVIEW' AND v.field_observations > 0
       AND v.computed_at <= $6::timestamptz
       AND EXISTS (SELECT 1 FROM labor_verification_observations o
         WHERE o.campaign_id = c.id AND o.warehouse_id = s.warehouse_id AND o.operator_id = s.user_id
           AND o.provenance = 'measured_field' AND o.observed_at BETWEEN $4 AND $5 AND o.created_at <= v.computed_at)
     FOR SHARE OF s, c`,
    [manifest.shift_id, manifest.r06_snapshot_id, manifest.reviewer_user_id, manifest.started_at, manifest.ended_at, manifest.reviewed_at],
  );
  guard(eligible.rowCount, "TASK240_EVIDENCE_INVALID", "The signed review must match a completed physical warehouse shift and measured R06 snapshot.", 422);

  const evidence = await one<{ id: string; manifest_sha256: string }>(db,
    `INSERT INTO task240_shift_verifications (shift_id, r06_snapshot_id, reviewed_by, manifest_sha256, trial_report_sha256,
       candidate_git_sha, started_at, ended_at, reviewed_at)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) RETURNING id, manifest_sha256`,
    [manifest.shift_id, manifest.r06_snapshot_id, manifest.reviewer_user_id, sha, manifest.trial_report_sha256,
      manifest.candidate_git_sha, manifest.started_at, manifest.ended_at, manifest.reviewed_at],
  );
  await audit(db, null, "import_task240_shift_verification", "task240_shift_verifications", evidence.id, {
    reviewer_user_id: manifest.reviewer_user_id,
    shift_id: manifest.shift_id,
    r06_snapshot_id: manifest.r06_snapshot_id,
    manifest_sha256: sha,
  });
  return evidence;
}
