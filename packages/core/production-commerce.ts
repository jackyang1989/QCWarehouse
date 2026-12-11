import { createPublicKey, verify } from "node:crypto";
import { z } from "zod";
import type { DB } from "../db";
import { getEffectiveCommercialApproval } from "./commercial-approval";
import { audit, guard, hash, lock, one, role, type Actor } from "./common";

const acceptanceSchema = z.object({
  task: z.literal("TASK-243"),
  verdict: z.literal("PRODUCTION_APPROVED"),
  candidate_git_sha: z.string().regex(/^[0-9a-f]{40}$/),
  commercial_approval_id: z.uuid(),
  pricing_version_id: z.uuid(),
  sla_version_id: z.uuid(),
  reviewer_user_id: z.uuid(),
  reviewed_at: z.iso.datetime(),
  report_sha256: z.string().regex(/^[0-9a-f]{64}$/),
}).strict();

function verifiedAcceptance() {
  const { QCW_RELEASE_GIT_SHA, TASK243_ACCEPTANCE_BASE64URL, TASK243_ACCEPTANCE_SIGNATURE,
    TASK243_REVIEWER_USER_ID, TASK243_REVIEW_PUBLIC_KEY } = process.env;
  if (!QCW_RELEASE_GIT_SHA || !TASK243_ACCEPTANCE_BASE64URL || TASK243_ACCEPTANCE_BASE64URL.length > 4096 ||
      !TASK243_ACCEPTANCE_SIGNATURE || !TASK243_REVIEWER_USER_ID || !TASK243_REVIEW_PUBLIC_KEY) return null;
  try {
    const bytes = Buffer.from(TASK243_ACCEPTANCE_BASE64URL, "base64url");
    const signature = Buffer.from(TASK243_ACCEPTANCE_SIGNATURE, "base64url");
    const key = createPublicKey(TASK243_REVIEW_PUBLIC_KEY);
    if (key.asymmetricKeyType !== "ed25519" || signature.length !== 64 || !verify(null, bytes, key, signature)) return null;
    const json = bytes.toString("utf8");
    const parsed = acceptanceSchema.safeParse(JSON.parse(json));
    if (!parsed.success || parsed.data.candidate_git_sha !== QCW_RELEASE_GIT_SHA ||
        parsed.data.reviewer_user_id !== TASK243_REVIEWER_USER_ID || Date.parse(parsed.data.reviewed_at) > Date.now()) return null;
    return { ...parsed.data, sha256: hash(json) };
  } catch {
    return null;
  }
}

type AcceptedVersions = {
  book_id: string;
  policy_id: string;
  pricing_version_id: string;
  sla_version_id: string;
};

async function resolveAcceptedVersions(db: DB, acceptance: NonNullable<ReturnType<typeof verifiedAcceptance>>) {
  const approval = await getEffectiveCommercialApproval(db);
  if (!approval?.valid || approval.approved.id !== acceptance.commercial_approval_id) return null;
  const { approved } = approval;
  return (await db.query<AcceptedVersions>(
    `SELECT p.book_id, s.policy_id, p.id AS pricing_version_id, s.id AS sla_version_id
     FROM pricing_book_versions p JOIN pricing_books b ON b.id = p.book_id AND b.status <> 'retired'
     CROSS JOIN capacity_sla_policy_versions s
     JOIN capacity_sla_policies c ON c.id = s.policy_id AND c.status <> 'retired'
     JOIN users u ON u.id = $3 AND u.status = 'active'
     JOIN staff_roles r ON r.user_id = u.id AND r.role = 'reviewer'
     JOIN commercial_approval_packages a ON a.id = $6 AND a.decision_state = 'BUSINESS_APPROVED'
     WHERE p.id = $1 AND p.state = 'PUBLISHED' AND p.publication_scope = 'production_pending_197b' AND p.effective_from <= now()
       AND s.id = $2 AND s.state = 'PUBLISHED' AND s.snapshot->>'model_provenance' = 'field_calibrated'
       AND s.snapshot->>'warehouse_id' IS NULL
       AND u.id NOT IN ($4, $5, p.author_id, s.author_id) AND a.approved_at <= $7::timestamptz
       AND a.domain_snapshots_json #> '{pricing_tariffs,pricing_book_versions}' @> jsonb_build_array(jsonb_build_object('id', p.id))
       AND a.domain_snapshots_json #> '{capacity_sla,capacity_sla_policies}' @> jsonb_build_array(jsonb_build_object('id', s.id))`,
    [acceptance.pricing_version_id, acceptance.sla_version_id, acceptance.reviewer_user_id, approved.prepared_by, approved.approved_by, approved.id, acceptance.reviewed_at],
  )).rows[0] ?? null;
}

export async function publishProductionCommerce(
  db: DB, actor: Actor, target: { bookId: string } | { policyId: string },
) {
  role(actor, "super_admin");
  const acceptance = verifiedAcceptance();
  guard(acceptance, "PRODUCTION_APPROVAL_REQUIRED", "Production publication requires independently signed TASK-243 acceptance for the deployed candidate.", 403);
  await lock(db, "commercial_approval:197b");
  const versions = await resolveAcceptedVersions(db, acceptance);
  guard(versions && ("bookId" in target ? versions.book_id === target.bookId : versions.policy_id === target.policyId),
    "PRODUCTION_APPROVAL_REQUIRED", "A current TASK-197B approval and matching accepted pricing and SLA versions are required.", 403);

  const existing = (await db.query<{ id: string }>(
    "SELECT id FROM production_commercial_publications WHERE acceptance_sha256 = $1", [acceptance.sha256],
  )).rows[0];
  if (existing) return { publication_id: existing.id, ...versions, publication_scope: "production" as const };

  const publication = await one<{ id: string }>(db,
    `INSERT INTO production_commercial_publications (
       commercial_approval_id, pricing_version_id, sla_version_id, candidate_git_sha, acceptance_sha256,
       acceptance_report_sha256, reviewed_by, reviewed_at, published_by
     ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) RETURNING id`,
    [acceptance.commercial_approval_id, versions.pricing_version_id, versions.sla_version_id, acceptance.candidate_git_sha,
      acceptance.sha256, acceptance.report_sha256, acceptance.reviewer_user_id, acceptance.reviewed_at, actor.id],
  );
  await audit(db, actor, "publish_production_commerce", "production_commercial_publications", publication.id, versions);
  return { publication_id: publication.id, ...versions, publication_scope: "production" as const };
}

export async function resolveProductionCommerce(db: DB) {
  const acceptance = verifiedAcceptance();
  if (!acceptance) return null;
  const publication = (await db.query<{ id: string }>(
    `SELECT id FROM production_commercial_publications WHERE acceptance_sha256 = $1
       AND commercial_approval_id = $2 AND candidate_git_sha = $3 AND pricing_version_id = $4 AND sla_version_id = $5`,
    [acceptance.sha256, acceptance.commercial_approval_id, acceptance.candidate_git_sha,
      acceptance.pricing_version_id, acceptance.sla_version_id],
  )).rows[0];
  if (!publication) return null;
  const versions = await resolveAcceptedVersions(db, acceptance);
  return versions ? { publication_id: publication.id, ...versions } : null;
}

export async function requireProductionCommerce(db: DB, pricingVersionId: unknown) {
  const release = await resolveProductionCommerce(db);
  guard(release && release.pricing_version_id === pricingVersionId, "PRODUCTION_APPROVAL_REQUIRED",
    "Online payment requires the pricing and SLA versions approved for this production candidate.", 409);
  return release;
}
