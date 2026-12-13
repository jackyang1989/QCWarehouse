import type { DB } from "../db";
import { requireStaffMfa } from "./auth";
import { getEffectiveCommercialApproval } from "./commercial-approval";
import { audit, guard, lock, one, role, type Actor } from "./common";
import { verifiedDeployedAcceptance } from "./production-acceptance";
import { matchesProductionBuild } from "./production-build.mjs";

declare const QCW_BUILT_RELEASE_SHA: string;
declare const QCW_BUILT_RELEASE_TREE: string;
async function currentAcceptance() {
  // Next replaces this server-only identifier at build time. An unbundled
  // process cannot become a release by setting environment variables.
  const built = typeof QCW_BUILT_RELEASE_SHA === "string" ? QCW_BUILT_RELEASE_SHA : "";
  const tree = typeof QCW_BUILT_RELEASE_TREE === "string" ? QCW_BUILT_RELEASE_TREE : "";
  if (!built || !tree || built !== process.env.QCW_RELEASE_GIT_SHA || !await matchesProductionBuild(built)) return null;
  return verifiedDeployedAcceptance(built, tree);
}
type Acceptance = NonNullable<Awaited<ReturnType<typeof verifiedDeployedAcceptance>>>;

type AcceptedVersions = {
  book_id: string;
  policy_id: string;
  pricing_version_id: string;
  sla_version_id: string;
};

// Same snapshot as the current commercial approval, for publication *and*
// every subsequent read. A signed report is not a substitute for consumption.
// No credentials, addresses, raw webhooks or provider IDs leave the database.
const verifiedChannels = `
  NOT EXISTS (
    SELECT FROM jsonb_to_recordset($14::jsonb->'stripe') AS proof(
      environment text, merchant_instance_id uuid, payment_event_id uuid, payment_summary_sha256 text,
      billing_intent_id uuid, statement_id uuid, payment_audit_id bigint,
      currency text, amount_cents integer, allocated_cents integer[], observed_at timestamptz
    )
    WHERE NOT EXISTS (
      SELECT FROM merchant_instances merchant
      JOIN payment_events ev ON ev.merchant_instance_id = merchant.id AND ev.provider = 'stripe'
        AND ev.environment = merchant.environment AND ev.external_account_id = merchant.external_account_id
      JOIN billing_payment_intents pay ON pay.id = proof.billing_intent_id
        AND pay.id::text = ev.payload #>> '{data,object,metadata,billing_intent_id}'
        AND pay.merchant_instance_id = merchant.id AND pay.legal_entity_id = merchant.legal_entity_id
        AND pay.environment = merchant.environment AND pay.provider = 'stripe'
      JOIN billing_statements stmt ON stmt.id = pay.statement_id AND stmt.applied_payment_intent_id = pay.id
        AND stmt.org_id = pay.org_id AND stmt.legal_entity_id = pay.legal_entity_id
        AND stmt.merchant_instance_id = pay.merchant_instance_id
        AND stmt.total_cents = pay.amount_cents AND stmt.currency = pay.currency
      JOIN audit_events paid ON paid.id = proof.payment_audit_id AND paid.actor_type = 'system'
        AND paid.action = 'billing_statement_paid' AND paid.entity_type = 'billing_statement'
        AND paid.entity_id = stmt.id AND paid.at <= proof.observed_at
        AND paid.after @> jsonb_build_object('payment_intent_id', pay.id, 'amount_cents', pay.amount_cents,
          'merchant_instance_id', merchant.id)
      WHERE merchant.id = proof.merchant_instance_id AND merchant.provider = 'stripe'
        AND merchant.environment = proof.environment AND merchant.legal_entity_id = m.legal_entity_id
        -- A grace signature can settle an existing bill, never prove a
        -- new release. Start at the intent, not just delivery: a delayed
        -- pre-rotation checkout must not certify a replacement credential.
        -- merchant.updated_at also moves on unrelated health checks.
        AND (proof.environment = 'sandbox' OR (
          merchant.id = m.id AND NOT ev.matched_via_grace_secret
          AND pay.created_at <= ev.received_at AND pay.confirmed_at <= proof.observed_at
          AND EXISTS (
            SELECT FROM merchant_instance_secrets signing
            JOIN merchant_instance_secrets api ON api.merchant_instance_id = signing.merchant_instance_id
              AND api.secret_name = 'secret_key' AND api.status = 'active'
              AND api.rotated_at IS NULL AND api.revoked_at IS NULL
              AND api.created_at <= pay.created_at AND date_trunc('second', api.created_at) <= pay.confirmed_at
            WHERE signing.merchant_instance_id = merchant.id AND signing.secret_name = 'webhook_secret'
              AND signing.status = 'active' AND signing.rotated_at IS NULL AND signing.revoked_at IS NULL
              AND signing.created_at <= pay.created_at AND date_trunc('second', signing.created_at) <= pay.confirmed_at
              AND NOT EXISTS (
                SELECT FROM merchant_instance_secrets replacement
                WHERE replacement.merchant_instance_id = merchant.id
                  AND ((replacement.secret_name = 'webhook_secret' AND replacement.key_version > signing.key_version)
                    OR (replacement.secret_name = 'secret_key' AND
                      (replacement.key_version > api.key_version OR
                        greatest(replacement.created_at, replacement.rotated_at, replacement.revoked_at) > pay.created_at)))
              )
          )
        ))
        AND merchant.webhook_verified_at <= proof.observed_at
        AND ev.id = proof.payment_event_id AND ev.processed_at BETWEEN ev.received_at AND proof.observed_at
        AND ev.type IN ('checkout.session.completed', 'checkout.session.async_payment_succeeded')
        AND ev.payload #>> '{data,object,payment_status}' = 'paid' AND ev.payload->>'summary_version' = '1'
        AND encode(sha256(convert_to(ev.payload::text, 'UTF8')), 'hex') = proof.payment_summary_sha256
        AND pay.confirmed_by_server AND pay.state IN ('succeeded', 'partially_refunded', 'refunded')
        AND pay.reconciliation_reason IS NULL AND coalesce(pay.provider_data->>'demo','false') <> 'true'
        AND starts_with(pay.provider_ref, CASE WHEN proof.environment = 'live' THEN 'cs_live_' ELSE 'cs_test_' END)
        AND pay.provider_ref = ev.payload #>> '{data,object,id}'
        AND pay.provider_payment_intent_id = ev.payload #>> '{data,object,payment_intent}'
        AND pay.provider_data->>'event_id' = ev.event_id
        AND ev.payload->>'created' = extract(epoch FROM pay.confirmed_at)::bigint::text
        AND pay.amount_cents = proof.amount_cents AND pay.currency = proof.currency AND stmt.id = proof.statement_id
        AND (SELECT bool_and(al.statement_id = stmt.id AND al.org_id = pay.org_id AND al.merchant_instance_id = merchant.id
                     AND al.legal_entity_id = merchant.legal_entity_id AND al.currency = pay.currency AND item.id IS NOT NULL)
                   AND array_agg(al.allocated_cents ORDER BY al.allocated_cents) = ARRAY(SELECT unnest(proof.allocated_cents) ORDER BY 1)
             FROM billing_payment_allocations al
             LEFT JOIN billing_statement_items item ON item.statement_id = stmt.id AND item.obligation_id = al.obligation_id
               AND item.org_id = pay.org_id AND item.amount_cents = al.allocated_cents
             WHERE al.payment_intent_id = pay.id)
    )
  )
  AND NOT EXISTS (
    SELECT FROM jsonb_each($14::jsonb) ch
    WHERE ch.key IN ('email', 'whatsapp') AND ch.value <> 'null'::jsonb AND NOT EXISTS (
      SELECT FROM notification_channel_deliveries d
      JOIN notification_masters n ON n.id = d.notification_id AND NOT n.is_test
      JOIN notification_delivery_attempts attempt ON attempt.channel_delivery_id = d.id
        AND attempt.id = (ch.value->>'attempt_id')::uuid AND attempt.provider = d.provider
        AND attempt.provider_message_id = d.provider_message_id AND attempt.state IN ('delivered', 'read')
      WHERE d.id = (ch.value->>'delivery_id')::uuid AND d.channel = ch.key AND NOT d.is_test
        AND d.state IN ('delivered', 'read') AND d.delivered_at <= (ch.value->>'observed_at')::timestamptz
        AND d.provider = ch.value->>'provider' AND length(trim(d.provider_message_id)) > 0
        AND encode(sha256(convert_to(d.provider_message_id, 'UTF8')), 'hex') = ch.value->>'message_sha256'
        AND ((ch.key = 'email' AND EXISTS (
          SELECT FROM email_webhook_inbox inbox
          JOIN email_deliveries sent ON sent.id = d.legacy_email_delivery_id AND sent.provider = inbox.provider
            AND sent.provider_message_id = d.provider_message_id AND sent.attempt = attempt.attempt_no
            AND sent.state = 'delivered' AND attempt.idempotency_key = concat('notification-', sent.id)
          WHERE inbox.id = (ch.value->>'webhook_id')::uuid
            AND inbox.provider = d.provider AND inbox.event_key = attempt.provider_event_id
            AND inbox.processed_at BETWEEN inbox.received_at AND (ch.value->>'observed_at')::timestamptz
        )) OR (ch.key = 'whatsapp' AND EXISTS (
          SELECT FROM whatsapp_webhook_events wh
          JOIN whatsapp_channel_config cfg ON cfg.config_code = 'WHATSAPP-CLOUD-DEFAULT' AND cfg.enabled
            AND cfg.environment = 'live' AND cfg.verification_status = 'verified'
          WHERE wh.id = (ch.value->>'webhook_id')::uuid AND wh.event_kind = 'status'
            AND wh.processed_at BETWEEN wh.received_at AND (ch.value->>'observed_at')::timestamptz
            AND NOT starts_with(d.provider_message_id, 'wamid.test.') AND NOT starts_with(d.provider_message_id, 'wamid.sandbox.')
            AND cfg.business_account_id <> '' AND cfg.phone_number_id <> ''
            AND jsonb_path_exists(wh.payload,
              '$.entry[*] ? (@.id == $account).changes[*].value ? (@.metadata.phone_number_id == $phone).statuses[*] ? (@.id == $message && @.status == $state)',
              jsonb_build_object('account', cfg.business_account_id, 'phone', cfg.phone_number_id,
                'message', d.provider_message_id, 'state', attempt.state), true)
            AND left(wh.event_hash, 24) = attempt.provider_event_id
            AND attempt.idempotency_key = concat('wa-wh:', wh.event_hash, ':', d.id, ':', attempt.attempt_no)
        )))
    )
  )
  AND EXISTS (
    SELECT FROM ai_invocations inv
    JOIN ai_provider_instances ai ON ai.id = inv.instance_id AND ai.id = ($14::jsonb #>> '{ai,instance_id}')::uuid
      AND ai.environment = 'production' AND ai.status = 'approved' AND ai.approved_by IS NOT NULL
      AND ai.approved_at <= inv.created_at AND inv.purpose_code = ANY(ai.allowed_purposes)
    JOIN ai_models model ON model.id = inv.model_id AND model.id = ($14::jsonb #>> '{ai,model_id}')::uuid
      AND model.instance_id = ai.id AND model.enabled AND model.approved AND NOT model.deprecated
      AND model.approved_by IS NOT NULL AND model.approved_at <= inv.created_at
    WHERE inv.id = ($14::jsonb #>> '{ai,invocation_id}')::uuid AND inv.environment = 'production'
      AND inv.invocation_kind = 'production_translation' AND inv.status = 'succeeded' AND NOT inv.cache_hit
      AND inv.created_at <= ($14::jsonb #>> '{ai,observed_at}')::timestamptz AND length(trim(inv.provider_request_id)) > 0
      AND encode(sha256(convert_to(inv.provider_request_id, 'UTF8')), 'hex') = $14::jsonb #>> '{ai,request_sha256}'
  )`;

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
       AND v.reviewed_at <= $12::timestamptz
     JOIN staff_work_shifts shift ON shift.id = v.shift_id AND shift.status = 'completed'
       AND v.ended_at - v.started_at >= make_interval(mins => shift.available_minutes)
     JOIN users shift_reviewer ON shift_reviewer.id = v.reviewed_by AND shift_reviewer.status = 'active'
     JOIN staff_roles shift_role ON shift_role.user_id = shift_reviewer.id AND shift_role.role = 'reviewer'
     JOIN staff_profiles shift_profile ON shift_profile.user_id = shift_reviewer.id
       AND shift_profile.employment_status = 'active' AND shift_profile.account_security_status = 'active'
     JOIN merchant_instances m ON m.id = $13 AND m.provider = 'stripe' AND m.environment = 'live'
       AND m.status = 'accepting_new' AND m.is_primary_for_new_orders
     JOIN legal_entities entity ON entity.id = m.legal_entity_id AND entity.status = 'active'
     WHERE NOT EXISTS (
       SELECT 1 FROM jsonb_to_recordset($10::jsonb) AS executor(id uuid, role text)
       WHERE NOT EXISTS (
         SELECT 1 FROM users e JOIN staff_profiles profile ON profile.user_id = e.id
         JOIN staff_roles role ON role.user_id = e.id AND role.role = executor.role
         WHERE e.id = executor.id AND e.status = 'active' AND profile.employment_status = 'active'
           AND profile.account_security_status = 'active'
       )
     )
       AND (NOT $11::boolean OR (
         NOT EXISTS (SELECT 1 FROM whatsapp_channel_config WHERE enabled)
         AND NOT EXISTS (SELECT 1 FROM public_contact_settings WHERE whatsapp_enabled)
       ))
       AND ${verifiedChannels}
       AND p.id = $1 AND p.state = 'PUBLISHED' AND p.publication_scope = 'production_pending_197b' AND p.effective_from <= now()
       AND s.id = $2 AND s.state = 'PUBLISHED' AND s.snapshot->>'model_provenance' = 'field_calibrated'
       AND s.snapshot->>'warehouse_id' IS NULL
       AND u.id NOT IN ($4, $5, p.author_id, s.author_id) AND a.approved_at <= $7::timestamptz
       AND a.domain_snapshots_json #> '{legal_entity_and_merchant,merchant_instances}' @> jsonb_build_array(
         jsonb_build_object('id', m.id, 'provider', m.provider, 'environment', m.environment,
           'is_primary_for_new_orders', true, 'config_version', m.config_version))
       AND a.domain_snapshots_json #> '{pricing_tariffs,pricing_book_versions}' @> jsonb_build_array(jsonb_build_object('id', p.id))
       AND a.domain_snapshots_json #> '{capacity_sla,capacity_sla_policies}' @> jsonb_build_array(jsonb_build_object('id', s.id))`,
    [acceptance.pricing_version_id, acceptance.sla_version_id, acceptance.reviewer_user_id, approved.prepared_by, approved.approved_by, approved.id,
      acceptance.businessObservedAt, acceptance.shiftCandidate, acceptance.shiftDigest,
      JSON.stringify(acceptance.executors), acceptance.whatsappPending, acceptance.assessmentObservedAt, acceptance.merchantId,
      JSON.stringify(acceptance.channels)],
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

export type ProductionTarget = { bookId: string } | { policyId: string };

// Called after serializing the actor/path/key. The session and role captured
// before reading the HTTP body may no longer be current after either wait.
export async function requireCurrentLaunchOperator(
  db: DB, actor: Actor, sessionHash: string, mode: "production" | "staging_only",
) {
  role(actor, "super_admin");
  await lock(db, mode === "production" ? "commercial_approval:197b" : "launch:signoff");
  // Older rehearsal accounts need not have a staff profile. A production
  // publisher must have one, and a disabled profile never confers access.
  const active = await db.query(
    `SELECT 1 FROM sessions s JOIN users u ON u.id = s.user_id AND u.status = 'active'
       JOIN staff_roles r ON r.user_id = u.id AND r.role = 'super_admin'
       LEFT JOIN staff_profiles p ON p.user_id = u.id
     WHERE s.token_hash = $1 AND s.user_id = $2 AND s.kind = 'staff'
       AND s.revoked_at IS NULL AND s.expires_at > statement_timestamp() AND s.auth_version = u.auth_version
       AND (($3::boolean AND p.user_id IS NULL)
         OR (p.employment_status = 'active' AND p.account_security_status = 'active'))`,
    [sessionHash, actor.id, mode === "staging_only"],
  );
  guard(active.rowCount === 1, "FORBIDDEN", "A current administrator session is required.", 403);
  if (mode === "production") await requireStaffMfa(db, actor, sessionHash, 15, "statement");
}

async function publicationContext(db: DB, actor: Actor, target: ProductionTarget) {
  role(actor, "super_admin");
  await lock(db, "commercial_approval:197b");
  const acceptance = await currentAcceptance();
  guard(acceptance && actor.id !== acceptance.reviewer_user_id, "PRODUCTION_APPROVAL_REQUIRED", "Production publication requires independently signed TASK-243 acceptance for the deployed candidate.", 403);
  const versions = await resolveAcceptedVersions(db, acceptance);
  guard(versions && ("bookId" in target ? versions.book_id === target.bookId : versions.policy_id === target.policyId),
    "PRODUCTION_APPROVAL_REQUIRED", "A current TASK-197B approval and matching accepted pricing and SLA versions are required.", 403);

  return { acceptance, versions, existing: await acceptedPublication(db, acceptance) };
}

// A cached success is historical evidence, never authority to insert a
// replacement publication. Return only a projection of current facts.
export async function revalidatePublishedCommerce(db: DB, actor: Actor, target: ProductionTarget, receipt: unknown) {
  const { versions, existing } = await publicationContext(db, actor, target);
  guard(existing && receipt && typeof receipt === "object", "PRODUCTION_APPROVAL_REQUIRED",
    "The accepted publication is no longer available.", 403);
  const current = { publication_id: existing.id, ...versions, publication_scope: "production" as const };
  guard(Object.entries(current).every(([key, value]) => (receipt as Record<string, unknown>)[key] === value),
    "PRODUCTION_APPROVAL_REQUIRED", "The receipt does not match the current publication.", 403);
  return current;
}

export async function publishProductionCommerce(db: DB, actor: Actor, target: ProductionTarget) {
  const { acceptance, versions, existing } = await publicationContext(db, actor, target);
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
