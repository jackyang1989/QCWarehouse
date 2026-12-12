import type { DB } from "../db";
import { getEffectiveCommercialApproval } from "./commercial-approval";
import { audit, guard, lock, one, role, type Actor } from "./common";
import { verifiedAcceptance } from "./production-acceptance";

declare const QCW_BUILT_RELEASE_SHA: string;
function currentAcceptance() {
  // Next replaces this server-only identifier at build time. An unbundled
  // process cannot become a release by setting environment variables.
  return verifiedAcceptance(typeof QCW_BUILT_RELEASE_SHA === "string" ? QCW_BUILT_RELEASE_SHA : "");
}
type Acceptance = NonNullable<Awaited<ReturnType<typeof verifiedAcceptance>>>;

type AcceptedVersions = {
  book_id: string;
  policy_id: string;
  pricing_version_id: string;
  sla_version_id: string;
};

async function resolveAcceptedVersions(db: DB, acceptance: Acceptance) {
  const approval = await getEffectiveCommercialApproval(db);
  if (!approval?.valid || approval.approved.id !== acceptance.commercial_approval_id) return null;
  const { approved } = approval;
  if (acceptance.businessOwner !== approved.approved_by ||
      acceptance.shiftId !== approved.task240_shift_verification_id) return null;
  return (await db.query<AcceptedVersions>(
    `SELECT p.book_id, s.policy_id, p.id AS pricing_version_id, s.id AS sla_version_id
     FROM pricing_book_versions p JOIN pricing_books b ON b.id = p.book_id AND b.status <> 'retired'
     CROSS JOIN capacity_sla_policy_versions s
     JOIN capacity_sla_policies c ON c.id = s.policy_id AND c.status <> 'retired'
     JOIN users u ON u.id = $3 AND u.status = 'active'
     JOIN staff_roles r ON r.user_id = u.id AND r.role = 'reviewer'
     JOIN staff_profiles reviewer ON reviewer.user_id = u.id AND reviewer.employment_status = 'active'
       AND reviewer.account_security_status = 'active'
     JOIN commercial_approval_packages a ON a.id = $6 AND a.decision_state = 'BUSINESS_APPROVED'
     JOIN task240_shift_verifications v ON v.id = a.task240_shift_verification_id
       AND v.candidate_git_sha = $8 AND v.trial_report_sha256 = $9 AND v.reviewed_at <= a.approved_at
     WHERE NOT EXISTS (
       SELECT 1 FROM unnest($10::uuid[]) AS executor(id)
       WHERE NOT EXISTS (
         SELECT 1 FROM users e JOIN staff_profiles profile ON profile.user_id = e.id
         JOIN staff_roles role ON role.user_id = e.id
         WHERE e.id = executor.id AND e.status = 'active' AND profile.employment_status = 'active'
           AND profile.account_security_status = 'active'
       )
     )
       AND (NOT $11::boolean OR (
         NOT EXISTS (SELECT 1 FROM whatsapp_channel_config WHERE enabled)
         AND NOT EXISTS (SELECT 1 FROM public_contact_settings WHERE whatsapp_enabled)
       ))
       AND p.id = $1 AND p.state = 'PUBLISHED' AND p.publication_scope = 'production_pending_197b' AND p.effective_from <= now()
       AND s.id = $2 AND s.state = 'PUBLISHED' AND s.snapshot->>'model_provenance' = 'field_calibrated'
       AND s.snapshot->>'warehouse_id' IS NULL
       AND u.id NOT IN ($4, $5, p.author_id, s.author_id) AND a.approved_at <= $7::timestamptz
       AND a.domain_snapshots_json #> '{pricing_tariffs,pricing_book_versions}' @> jsonb_build_array(jsonb_build_object('id', p.id))
       AND a.domain_snapshots_json #> '{capacity_sla,capacity_sla_policies}' @> jsonb_build_array(jsonb_build_object('id', s.id))`,
    [acceptance.pricing_version_id, acceptance.sla_version_id, acceptance.reviewer_user_id, approved.prepared_by, approved.approved_by, approved.id,
      acceptance.businessObservedAt, acceptance.shiftCandidate, acceptance.shiftDigest,
      acceptance.executors, acceptance.whatsappPending],
  )).rows[0] ?? null;
}

async function acceptedPublication(db: DB, acceptance: Acceptance) {
  return (await db.query<{ id: string }>(
    `SELECT id FROM production_commercial_publications WHERE acceptance_sha256 = $1
       AND commercial_approval_id = $2 AND candidate_git_sha = $3 AND pricing_version_id = $4 AND sla_version_id = $5
       AND acceptance_report_sha256 = $6 AND reviewed_by = $7 AND reviewed_at = $8::timestamptz AND published_by <> $7`,
    [acceptance.sha256, acceptance.commercial_approval_id, acceptance.candidate_git_sha,
      acceptance.pricing_version_id, acceptance.sla_version_id, acceptance.report_sha256,
      acceptance.reviewer_user_id, acceptance.reviewed_at],
  )).rows[0] ?? null;
}

export async function publishProductionCommerce(
  db: DB, actor: Actor, target: { bookId: string } | { policyId: string },
) {
  role(actor, "super_admin");
  await lock(db, "commercial_approval:197b");
  const acceptance = await currentAcceptance();
  guard(acceptance && actor.id !== acceptance.reviewer_user_id, "PRODUCTION_APPROVAL_REQUIRED", "Production publication requires independently signed TASK-243 acceptance for the deployed candidate.", 403);
  const versions = await resolveAcceptedVersions(db, acceptance);
  guard(versions && ("bookId" in target ? versions.book_id === target.bookId : versions.policy_id === target.policyId),
    "PRODUCTION_APPROVAL_REQUIRED", "A current TASK-197B approval and matching accepted pricing and SLA versions are required.", 403);

  const existing = await acceptedPublication(db, acceptance);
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
  const acceptance = await currentAcceptance();
  if (!acceptance) return null;
  const publication = await acceptedPublication(db, acceptance);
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
