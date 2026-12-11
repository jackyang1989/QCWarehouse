import { createHash } from "node:crypto";
import { z } from "zod";
import type { DB } from "../db";
import { currentTerms, requireStaffMfa } from "./auth";
import { audit, guard, lock, one, role, uuid, type Actor } from "./common";
import { EFFECTIVE_FREIGHT_VERSION_SQL } from "./freight-engine";

const preparePackageSchema = z.object({
  package_code: z.string().trim().regex(/^[A-Z0-9_-]{4,64}$/),
  r06_campaign_id: z.string().uuid().optional(),
  rux10_preflight_id: z.string().uuid().optional(),
  shift_trial_evidence_ref: z.uuid().optional(),
  decision_note: z.string().trim().max(1000).optional(),
}).strict();

const decidePackageSchema = z.object({
  decision: z.enum(["approve", "reject"]),
  shift_trial_evidence_ref: z.uuid().optional(),
  business_owner_attestation: z.string().trim().min(12).max(1000).optional(),
  decision_note: z.string().trim().min(5).max(1000).optional(),
}).strict();

function sha256Hex(v: string) {
  return createHash("sha256").update(v).digest("hex");
}

const businessOwnerKey = "commercial.business_owner_user_id";

type ShiftVerification = {
  id: string; shift_id: string; r06_snapshot_id: string; campaign_id: string; warehouse_id: string;
  reviewed_by: string; reviewed_at: Date; candidate_git_sha: string;
};

async function verifiedShifts(db: DB, id?: string) {
  return (await db.query<ShiftVerification>(
    `SELECT v.id, v.shift_id, v.r06_snapshot_id, s.campaign_id, w.warehouse_id, v.reviewed_by, v.reviewed_at, v.candidate_git_sha
     FROM task240_shift_verifications v
     JOIN staff_work_shifts w ON w.id = v.shift_id AND w.status = 'completed'
     JOIN labor_verification_snapshots s ON s.id = v.r06_snapshot_id AND s.warehouse_id = w.warehouse_id
     WHERE ($1::uuid IS NULL OR v.id = $1)
       AND NOT EXISTS (SELECT 1 FROM labor_verification_snapshots newer
                       WHERE newer.campaign_id = s.campaign_id AND newer.snapshot_seq > s.snapshot_seq)
     ORDER BY v.reviewed_at DESC, v.id LIMIT 25`, [id ?? null],
  )).rows;
}

export type CommercialReadinessSnapshot = {
  config_capability_fingerprint: string;
  domains: Record<string, Record<string, unknown>>;
  missing_prerequisites: Array<{ domain: string; code: string; detail: string }>;
  all_prerequisites_met: boolean;
  resolved_r06_campaign_id: string | null;
  resolved_r06_snapshot_id: string | null;
  resolved_rux10_preflight_id: string | null;
  business_owner_user_id: string | null;
  task240_shift_verification_id: string | null;
};

/**
 * Live 8-domain commercial configuration & capability readiness probe (§10/§11/§43/§85/§108/§112.2).
 * Produces a deterministic SHA-256 fingerprint so ANY config or capability change automatically
 * invalidates a prior BUSINESS_APPROVED decision and requires re-approval.
 */
export async function evaluateCommercialReadinessSnapshot(
  db: DB,
  opts: { r06_campaign_id?: string | null; rux10_preflight_id?: string | null; shift_verification_id?: string | null } = {},
): Promise<CommercialReadinessSnapshot> {
  const missing: Array<{ domain: string; code: string; detail: string }> = [];

  // 1. Legal Entity & Primary Merchant (§108.1-108.4)
  const legalEntities = (
    await db.query<{ id: string; entity_code: string; version: number; is_default_for_new_orders: boolean }>(
      `SELECT id, entity_code, version, is_default_for_new_orders
       FROM legal_entities
       WHERE status = 'active'
       ORDER BY entity_code ASC`,
    )
  ).rows;
  const merchants = (
    await db.query<{ id: string; instance_code: string; provider: string; environment: string; config_version: number; is_primary_for_new_orders: boolean }>(
      `SELECT id, instance_code, provider, environment, config_version, is_primary_for_new_orders
       FROM merchant_instances
       WHERE status = 'accepting_new'
       ORDER BY instance_code ASC`,
    )
  ).rows;
  if (legalEntities.length === 0) {
    missing.push({ domain: "legal_entity_and_merchant", code: "MISSING_ACTIVE_LEGAL_ENTITY", detail: "At least one active legal entity is required." });
  }
  if (merchants.length === 0) {
    missing.push({ domain: "legal_entity_and_merchant", code: "MISSING_ACTIVE_MERCHANT_INSTANCE", detail: "At least one merchant_instance in accepting_new status is required." });
  }

  // 2. Pricing Books & Published Cost Models (§43 / TASK-197)
  const pricingBooks = (
    await db.query<{ id: string; book_code: string; version: number; content_hash: string; publication_scope: string }>(
      `SELECT DISTINCT ON (v.book_id) v.id, v.book_code, v.version, v.content_hash, v.publication_scope
       FROM pricing_book_versions v JOIN pricing_books b ON b.id = v.book_id AND b.status <> 'retired'
       WHERE v.state = 'PUBLISHED' AND v.effective_from <= now()
       ORDER BY v.book_id, v.effective_from DESC, v.version DESC`,
    )
  ).rows;
  const costModels = (
    await db.query<{ id: string; code: string; currency: string; labor_hourly_rate_cents: number; qa_hourly_rate_cents: number; fx_cny_per_usd: string; current_draft_version: number }>(
      `SELECT id, code, currency, labor_hourly_rate_cents, qa_hourly_rate_cents, fx_cny_per_usd::text, current_draft_version
       FROM cost_models
       WHERE status = 'published'
       ORDER BY code ASC`,
    )
  ).rows;
  if (pricingBooks.length === 0) {
    missing.push({ domain: "pricing_tariffs", code: "MISSING_PUBLISHED_PRICING_BOOK", detail: "Published pricing_book_versions entry is required." });
  }
  if (costModels.length === 0) {
    missing.push({ domain: "pricing_tariffs", code: "MISSING_PUBLISHED_COST_MODEL", detail: "Published cost_models entry is required." });
  }

  // 3. Capacity & Dynamic SLA Policies (§11 / TASK-199)
  const slaPolicies = (
    await db.query<{ id: string; policy_code: string; version: number; content_hash: string }>(
      `SELECT DISTINCT ON (v.policy_id) v.id, v.policy_code, v.version, v.content_hash
       FROM capacity_sla_policy_versions v JOIN capacity_sla_policies p ON p.id = v.policy_id
       WHERE v.state = 'PUBLISHED' AND p.status <> 'retired'
       ORDER BY v.policy_id, v.version DESC`,
    )
  ).rows;
  if (slaPolicies.length === 0) {
    missing.push({ domain: "capacity_sla", code: "MISSING_PUBLISHED_CAPACITY_SLA", detail: "An immutable published capacity SLA policy version is required." });
  }

  // 4. Ordinary & Golden Sample Storage Policies (§08 / TASK-227 / TASK-228)
  const storagePolicies = (
    await db.query<{ id: string; policy_code: string; version_no: number; config_hash: string }>(
      `SELECT id, policy_code, version_no, config_hash
       FROM storage_policy_versions
       WHERE status = 'published'
       ORDER BY policy_code ASC, version_no DESC`,
    )
  ).rows;
  const goldenPolicies = (
    await db.query<{ id: string; policy_code: string; version_no: number; config_hash: string }>(
      `SELECT id, policy_code, version_no, config_hash
       FROM golden_sample_storage_policies
       WHERE status = 'published'
       ORDER BY policy_code ASC, version_no DESC`,
    )
  ).rows;
  if (storagePolicies.length === 0) {
    missing.push({ domain: "storage_and_golden_custody", code: "MISSING_PUBLISHED_STORAGE_POLICY", detail: "Published ordinary storage_policy_versions entry is required." });
  }
  if (goldenPolicies.length === 0) {
    missing.push({ domain: "storage_and_golden_custody", code: "MISSING_PUBLISHED_GOLDEN_POLICY", detail: "Published golden_sample_storage_policies entry is required." });
  }

  // 5. Domestic Freight Templates & Active Warehouse Capabilities (TASK-223 / TASK-182)
  const freightTemplates = (
    await db.query<{ id: string; code: string; carrier_code: string; billing_mode: string }>(
      `SELECT id, code, carrier_code, billing_mode
       FROM freight_rate_templates
       WHERE status = 'active'
       ORDER BY code ASC`,
    )
  ).rows;
  const freightTemplateVersions = (
    await db.query<{
      id: string;
      template_id: string;
      version: number;
      billing_mode: string;
      handling_fee_sell_cny_cents: number;
      min_charge_sell_cny_cents: number;
    }>(
      `SELECT v.id, v.template_id, v.version, v.billing_mode, v.handling_fee_sell_cny_cents, v.min_charge_sell_cny_cents
       FROM freight_rate_template_versions v JOIN freight_rate_templates t ON t.id = v.template_id
       WHERE t.status = 'active' AND ${EFFECTIVE_FREIGHT_VERSION_SQL}
       ORDER BY v.template_id ASC, v.version DESC`,
    )
  ).rows;
  const activeWarehouses = (
    await db.query<{ id: string; warehouse_code: string; accept_new_orders: boolean; allow_fulfillment: boolean; allow_dispatch: boolean }>(
      `SELECT id, warehouse_code, accept_new_orders, allow_fulfillment, allow_dispatch
       FROM warehouses
       WHERE status = 'active'
       ORDER BY warehouse_code ASC`,
    )
  ).rows;
  if (freightTemplates.length === 0) {
    missing.push({ domain: "freight_and_warehouses", code: "MISSING_ACTIVE_FREIGHT_TEMPLATE", detail: "At least one active freight_rate_templates entry is required." });
  }
  if (freightTemplateVersions.length === 0) {
    missing.push({ domain: "freight_and_warehouses", code: "MISSING_EFFECTIVE_FREIGHT_VERSION", detail: "An active freight template must have an effective published version." });
  }
  if (activeWarehouses.length === 0) {
    missing.push({ domain: "freight_and_warehouses", code: "MISSING_ACTIVE_WAREHOUSE", detail: "At least one active warehouse capability record is required." });
  }

  // 6. Report Templates & Copy Governance (TASK-218)
  const reportTemplates = (
    await db.query<{ id: string; template_id: string; version_no: number; config_hash: string }>(
      `SELECT id, template_id, version_no, config_hash
       FROM report_template_versions
       WHERE status = 'published'
       ORDER BY template_id ASC, version_no DESC`,
    )
  ).rows;
  if (reportTemplates.length === 0) {
    missing.push({ domain: "templates_and_copy", code: "MISSING_PUBLISHED_REPORT_TEMPLATE", detail: "Published report_template_versions entry is required." });
  }

  // 7. Legal Terms & Privacy Retention Policies (TASK-179 / TASK-233)
  const termsDocs = (await currentTerms(db, ["terms", "privacy"])).map(({ id, kind, version, content_md, effective_at }) => ({
    id, kind, version, effective_at, content_hash: sha256Hex(content_md),
  }));
  const privacyPolicies = (
    await db.query<{ category_code: string; version: number; default_retention_days: number }>(
      `SELECT category_code, version, default_retention_days
       FROM privacy_retention_policies
       WHERE status = 'active'
       ORDER BY category_code ASC`,
    )
  ).rows;
  const termKinds = new Set(termsDocs.map((t) => t.kind));
  if (!termKinds.has("terms") || !termKinds.has("privacy")) {
    missing.push({ domain: "privacy_and_legal_terms", code: "MISSING_TERMS_OR_PRIVACY_DOC", detail: "Published terms and privacy documents are required." });
  }
  if (privacyPolicies.length === 0) {
    missing.push({ domain: "privacy_and_legal_terms", code: "MISSING_ACTIVE_PRIVACY_RETENTION", detail: "Active privacy_retention_policies records are required." });
  }

  const owner = (await db.query<{ user_id: string; version_id: string }>(
    `SELECT u.id AS user_id, v.id AS version_id FROM app_config c
     JOIN app_config_versions v ON v.config_key = c.key AND v.status = 'published' AND v.value_json = c.value
     JOIN users u ON u.id::text = (c.value #>> '{}') AND u.status = 'active'
     JOIN staff_roles r ON r.user_id = u.id AND r.role = 'super_admin'
     WHERE c.key = $1 AND v.requires_sod AND v.authored_by <> v.published_by
     ORDER BY v.version DESC LIMIT 1`, [businessOwnerKey],
  )).rows[0];
  if (!owner) {
    missing.push({ domain: "commercial_authorization", code: "MISSING_DESIGNATED_BUSINESS_OWNER", detail: "An active business owner must be designated through the published dual-approval setting." });
  }

  // 8. R06 and RUX10 are independent prerequisites, and the field review must bind the current R06 snapshot.
  const shift = opts.shift_verification_id ? (await verifiedShifts(db, opts.shift_verification_id))[0] : undefined;
  const campaignId = opts.r06_campaign_id ?? shift?.campaign_id ?? null;
  const r06 = (await db.query<{
    campaign_id: string; warehouse_id: string; snapshot_id: string; snapshot_seq: number;
  }>(
    `SELECT c.id AS campaign_id, c.warehouse_id, s.id AS snapshot_id, s.snapshot_seq
     FROM labor_verification_campaigns c
     JOIN LATERAL (SELECT id, snapshot_seq, warehouse_id, field_observations, readiness_verdict
       FROM labor_verification_snapshots WHERE campaign_id = c.id ORDER BY snapshot_seq DESC LIMIT 1) s ON true
     WHERE ($1::uuid IS NULL OR c.id = $1) AND c.evidence_mode = 'real_physical_trial'
       AND c.status <> 'superseded' AND c.readiness_verdict = 'READY_FOR_197B_BUSINESS_REVIEW'
       AND s.warehouse_id = c.warehouse_id AND s.field_observations > 0 AND s.readiness_verdict = c.readiness_verdict
     ORDER BY c.updated_at DESC, c.id LIMIT 1`, [campaignId],
  )).rows[0];
  if (!r06) {
    missing.push({
      domain: "r06_and_rux10_evidence",
      code: "MISSING_REAL_R06_PHYSICAL_TRIAL",
      detail: "TASK-199B requires the latest immutable, passing real-physical-trial snapshot with field observations.",
    });
  }

  const matchedShift = shift && r06 && shift.r06_snapshot_id === r06.snapshot_id && shift.warehouse_id === r06.warehouse_id
    && shift.reviewed_by !== owner?.user_id ? shift : undefined;
  if (!matchedShift) {
    missing.push({ domain: "r06_and_rux10_evidence", code: "MISSING_VERIFIED_TASK240_SHIFT", detail: "A verified TASK-240 warehouse shift bound to this R06 snapshot and reviewed independently of the business owner is required." });
  }

  const rux10Run = opts.rux10_preflight_id
    ? (
        await db.query<{ id: string; run_code: string; verdict: string; duplicate_charge_detected: boolean; negative_margin_detected: boolean }>(
          `SELECT id, run_code, verdict, duplicate_charge_detected, negative_margin_detected
           FROM profit_preflight_rux10_runs
           WHERE id = $1`,
          [opts.rux10_preflight_id],
        )
      ).rows[0] ?? null
    : (
        await db.query<{ id: string; run_code: string; verdict: string; duplicate_charge_detected: boolean; negative_margin_detected: boolean }>(
          `SELECT id, run_code, verdict, duplicate_charge_detected, negative_margin_detected
           FROM profit_preflight_rux10_runs
           WHERE verdict = 'PASS_PREFLIGHT_DRAFT_ONLY'
           ORDER BY created_at DESC
           LIMIT 1`,
        )
      ).rows[0] ?? null;

  const rux10Valid =
    rux10Run !== null &&
    rux10Run.verdict === "PASS_PREFLIGHT_DRAFT_ONLY" &&
    !rux10Run.duplicate_charge_detected &&
    !rux10Run.negative_margin_detected;
  if (!rux10Valid) {
    missing.push({
      domain: "r06_and_rux10_evidence",
      code: "MISSING_PASSING_RUX10_PREFLIGHT",
      detail: "TASK-239 profit_preflight_rux10_runs with PASS_PREFLIGHT_DRAFT_ONLY is required.",
    });
  }

  // Also include governed app_config snapshot keys so any runtime config/capability mutation triggers drift detection!
  const appConfigRows = (
    await db.query<{ key: string; value_json: unknown }>(
      `SELECT key, value AS value_json FROM app_config ORDER BY key ASC`,
    )
  ).rows;

  const domains: Record<string, Record<string, unknown>> = {
    legal_entity_and_merchant: { legal_entities: legalEntities, merchant_instances: merchants },
    pricing_tariffs: { pricing_book_versions: pricingBooks, cost_models: costModels },
    capacity_sla: { capacity_sla_policies: slaPolicies },
    storage_and_golden_custody: { storage_policy_versions: storagePolicies, golden_sample_storage_policies: goldenPolicies },
    freight_and_warehouses: {
      freight_rate_templates: freightTemplates,
      freight_rate_template_versions: freightTemplateVersions,
      active_warehouses: activeWarehouses,
    },
    templates_and_copy: { report_template_versions: reportTemplates },
    privacy_and_legal_terms: { terms_versions: termsDocs, privacy_retention_policies: privacyPolicies },
    r06_and_rux10_evidence: {
      r06_snapshot: r06 ?? null,
      task240_shift_verification: matchedShift ?? null,
      rux10_preflight: rux10Run,
      rux10_valid: rux10Valid,
    },
    commercial_authorization: { owner: owner ?? null },
    governed_app_config: { fingerprint: sha256Hex(JSON.stringify(appConfigRows)) },
  };

  const fingerprint = sha256Hex(JSON.stringify(domains));
  return {
    config_capability_fingerprint: fingerprint,
    domains,
    missing_prerequisites: missing,
    all_prerequisites_met: missing.length === 0,
    resolved_r06_campaign_id: r06?.campaign_id ?? null,
    resolved_r06_snapshot_id: r06?.snapshot_id ?? null,
    business_owner_user_id: owner?.user_id ?? null,
    task240_shift_verification_id: matchedShift?.id ?? null,
    resolved_rux10_preflight_id: rux10Valid ? rux10Run!.id : null,
  };
}

export async function getEffectiveCommercialApproval(db: DB) {
  const approved = (await db.query<{
    id: string; config_capability_fingerprint: string; r06_campaign_id: string | null;
    rux10_preflight_id: string | null; business_owner_user_id: string | null; prepared_by: string;
    approved_by: string; r06_snapshot_id: string | null; task240_shift_verification_id: string | null;
  }>(`SELECT * FROM commercial_approval_packages WHERE decision_state = 'BUSINESS_APPROVED'`)).rows[0] ?? null;
  if (!approved) return null;
  const live = await evaluateCommercialReadinessSnapshot(db, {
    r06_campaign_id: approved.r06_campaign_id,
    rux10_preflight_id: approved.rux10_preflight_id,
    shift_verification_id: approved.task240_shift_verification_id,
  });
  const valid = live.all_prerequisites_met &&
    approved.config_capability_fingerprint === live.config_capability_fingerprint &&
    approved.approved_by === live.business_owner_user_id &&
    approved.business_owner_user_id === live.business_owner_user_id &&
    approved.r06_snapshot_id === live.resolved_r06_snapshot_id &&
    approved.task240_shift_verification_id === live.task240_shift_verification_id;
  return { approved, live, valid };
}

export async function getCommercialApprovalOverview(db: DB, actor: Actor) {
  role(actor, "super_admin", "finance", "reviewer");
  const packages = (await db.query(
    `SELECT * FROM commercial_approval_packages ORDER BY created_at DESC LIMIT 25`,
  )).rows;
  const approval = await getEffectiveCommercialApproval(db);
  const activeApproved = approval?.approved ?? null;
  const shifts = await verifiedShifts(db);
  const live = approval?.live ?? await evaluateCommercialReadinessSnapshot(db, { shift_verification_id: shifts[0]?.id });
  const driftDetected = approval?.valid === false;
  const effectiveStatus = !approval ? "PENDING_BUSINESS_OWNER_APPROVAL"
    : driftDetected ? "REAPPROVAL_REQUIRED_CONFIG_DRIFT" : "BUSINESS_APPROVED_READY_FOR_OFFICIAL_CONFIG";

  return {
    effective_commercial_status: effectiveStatus,
    config_drift_detected: driftDetected,
    live_fingerprint: live.config_capability_fingerprint,
    approved_fingerprint: activeApproved ? String(activeApproved.config_capability_fingerprint) : null,
    missing_prerequisites: live.missing_prerequisites,
    all_prerequisites_met: live.all_prerequisites_met,
    domain_summary: Object.fromEntries(
      Object.entries(live.domains).map(([k, v]) => [k, v]),
    ),
    active_approved_package: activeApproved,
    business_owner_user_id: live.business_owner_user_id,
    verified_shift_choices: shifts,
    packages,
    production_release_state: "PRODUCTION_NOT_READY",
    production_approval_owner: "TASK-243",
  };
}

export async function prepareCommercialApprovalPackage(db: DB, actor: Actor, rawInput: unknown) {
  role(actor, "super_admin");
  const input = preparePackageSchema.parse(rawInput ?? {});
  await lock(db, "commercial_approval:197b");

  const dup = (
    await db.query<{ id: string }>(`SELECT id FROM commercial_approval_packages WHERE package_code = $1`, [input.package_code])
  ).rows[0];
  guard(!dup, "CONFLICT", `Commercial approval package_code '${input.package_code}' already exists.`, 409);

  if (input.r06_campaign_id) {
    const c = (await db.query(`SELECT id FROM labor_verification_campaigns WHERE id = $1`, [input.r06_campaign_id])).rows[0];
    guard(c, "NOT_FOUND", "Referenced r06_campaign_id not found.", 404);
  }
  if (input.rux10_preflight_id) {
    const r = (await db.query(`SELECT id FROM profit_preflight_rux10_runs WHERE id = $1`, [input.rux10_preflight_id])).rows[0];
    guard(r, "NOT_FOUND", "Referenced rux10_preflight_id not found.", 404);
  }

  const live = await evaluateCommercialReadinessSnapshot(db, {
    r06_campaign_id: input.r06_campaign_id ?? null,
    rux10_preflight_id: input.rux10_preflight_id ?? null,
    shift_verification_id: input.shift_trial_evidence_ref,
  });

  const created = await one<Record<string, unknown>>(
    db,
    `INSERT INTO commercial_approval_packages (
       id, package_code, decision_state, production_release_state,
       config_capability_fingerprint, domain_snapshots_json,
       r06_campaign_id, rux10_preflight_id, shift_trial_evidence_ref,
       missing_prerequisites_json, prepared_by, decision_note, business_owner_user_id, r06_snapshot_id, task240_shift_verification_id
     ) VALUES ($1,$2,'DRAFT_CANDIDATE','PRODUCTION_NOT_READY',$3,$4::jsonb,$5,$6,$7,$8::jsonb,$9,$10,$11,$12,$13)
     RETURNING *`,
    [
      uuid(),
      input.package_code,
      live.config_capability_fingerprint,
      JSON.stringify(live.domains),
      input.r06_campaign_id ?? live.resolved_r06_campaign_id,
      input.rux10_preflight_id ?? live.resolved_rux10_preflight_id,
      input.shift_trial_evidence_ref ?? null,
      JSON.stringify(live.missing_prerequisites),
      actor.id,
      input.decision_note ?? null,
      live.business_owner_user_id,
      live.resolved_r06_snapshot_id,
      live.task240_shift_verification_id,
    ],
  );

  await audit(db, actor, "prepare_commercial_approval_package", "commercial_approval_packages", String(created.id), {
    package_code: input.package_code,
    fingerprint: live.config_capability_fingerprint,
    missing_count: live.missing_prerequisites.length,
  });

  return {
    package: created,
    missing_prerequisites: live.missing_prerequisites,
    production_release_state: "PRODUCTION_NOT_READY",
  };
}

export async function decideCommercialApprovalPackage(
  db: DB,
  actor: Actor,
  sessionHash: string,
  packageId: string,
  rawInput: unknown,
) {
  role(actor, "super_admin");
  await requireStaffMfa(db, actor, sessionHash, 15);
  const input = decidePackageSchema.parse(rawInput ?? {});
  await lock(db, "commercial_approval:197b");

  const pkg = (
    await db.query<{
      id: string;
      package_code: string;
      decision_state: string;
      config_capability_fingerprint: string;
      r06_campaign_id: string | null;
      rux10_preflight_id: string | null;
      business_owner_user_id: string | null;
      r06_snapshot_id: string | null;
      task240_shift_verification_id: string | null;
      missing_prerequisites_json: unknown[];
      prepared_by: string;
    }>(
      `SELECT id, package_code, decision_state, config_capability_fingerprint,
              r06_campaign_id, rux10_preflight_id, business_owner_user_id, r06_snapshot_id, task240_shift_verification_id,
              missing_prerequisites_json, prepared_by
       FROM commercial_approval_packages
       WHERE id = $1
       FOR UPDATE`,
      [packageId],
    )
  ).rows[0];
  guard(pkg, "NOT_FOUND", "Commercial approval package not found.", 404);
  guard(
    pkg.decision_state === "DRAFT_CANDIDATE",
    "INVALID_STATE",
    `Package '${pkg.package_code}' is in state '${pkg.decision_state}' and cannot be decided.`,
    409,
  );
  guard(
    pkg.prepared_by !== actor.id,
    "COMMERCIAL_APPROVAL_SOD_VIOLATION",
    "Business-owner approver must be distinct from the package preparer (SoD).",
    403,
  );

  if (input.decision === "reject") {
    guard(
      Boolean(input.decision_note && input.decision_note.trim().length >= 5),
      "INVALID_REQUEST",
      "Rejecting a commercial approval package requires a decision_note (>= 5 chars).",
      422,
    );
    const rejected = await one<Record<string, unknown>>(
      db,
      `UPDATE commercial_approval_packages
       SET decision_state = 'REJECTED', approved_by = $2, decision_note = $3, updated_at = now()
       WHERE id = $1
       RETURNING *`,
      [pkg.id, actor.id, input.decision_note!.trim()],
    );
    await audit(db, actor, "reject_commercial_approval_package", "commercial_approval_packages", pkg.id, {
      package_code: pkg.package_code,
      decision_note: input.decision_note,
    });
    return { package: rejected, production_release_state: "PRODUCTION_NOT_READY" };
  }

  guard(
    pkg.business_owner_user_id && pkg.r06_snapshot_id && pkg.task240_shift_verification_id && pkg.r06_campaign_id
      && pkg.rux10_preflight_id && pkg.missing_prerequisites_json.length === 0,
    "COMMERCIAL_APPROVAL_PREREQUISITES_INCOMPLETE",
    "Prepare a complete candidate bound to a designated owner, immutable R06 snapshot, and verified TASK-240 shift.",
    409,
  );
  if (input.shift_trial_evidence_ref) {
    guard(input.shift_trial_evidence_ref === pkg.task240_shift_verification_id,
      "COMMERCIAL_APPROVAL_PREREQUISITES_INCOMPLETE", "Shift evidence is frozen on the prepared candidate.", 409);
  }
  await lock(db, `cfg:${businessOwnerKey}`);
  await db.query(
    `SELECT u.id FROM users u JOIN staff_roles r ON r.user_id = u.id AND r.role = 'super_admin'
     WHERE u.id = $1 FOR SHARE OF u, r`, [pkg.business_owner_user_id],
  );
  await db.query("SELECT id FROM labor_verification_campaigns WHERE id = $1 FOR SHARE", [pkg.r06_campaign_id]);
  await db.query(
    `SELECT s.id FROM staff_work_shifts s JOIN task240_shift_verifications v ON v.shift_id = s.id
     WHERE v.id = $1 FOR SHARE OF s`, [pkg.task240_shift_verification_id],
  );
  const live = await evaluateCommercialReadinessSnapshot(db, {
    r06_campaign_id: pkg.r06_campaign_id,
    rux10_preflight_id: pkg.rux10_preflight_id,
    shift_verification_id: pkg.task240_shift_verification_id,
  });
  guard(
    live.all_prerequisites_met &&
      live.config_capability_fingerprint === pkg.config_capability_fingerprint &&
      live.business_owner_user_id === pkg.business_owner_user_id &&
      live.resolved_r06_snapshot_id === pkg.r06_snapshot_id &&
      live.task240_shift_verification_id === pkg.task240_shift_verification_id,
    "COMMERCIAL_CONFIG_DRIFT_DETECTED",
    "Commercial configuration or verified evidence changed. Prepare a new candidate.",
    409,
  );
  guard(actor.id === live.business_owner_user_id, "COMMERCIAL_APPROVAL_DESIGNATED_OWNER_REQUIRED",
    "Only the designated business owner can approve this candidate.", 403);
  guard(input.business_owner_attestation, "INVALID_REQUEST",
    "Approving requires the designated business owner's attestation.", 422);

  // Supersede any previously active BUSINESS_APPROVED package before activating this one
  await db.query(
    `UPDATE commercial_approval_packages
     SET decision_state = 'SUPERSEDED', updated_at = now()
     WHERE decision_state = 'BUSINESS_APPROVED'`,
  );

  const approved = await one<Record<string, unknown>>(
    db,
    `UPDATE commercial_approval_packages
     SET decision_state = 'BUSINESS_APPROVED',
         approved_by = $2,
         business_owner_attestation = $3,
         decision_note = COALESCE($4, decision_note),
         approved_at = now(),
         updated_at = now()
     WHERE id = $1
     RETURNING *`,
    [pkg.id, actor.id, input.business_owner_attestation, input.decision_note ?? null],
  );

  await audit(db, actor, "approve_commercial_approval_package", "commercial_approval_packages", pkg.id, {
    package_code: pkg.package_code,
    fingerprint: pkg.config_capability_fingerprint,
    r06_campaign_id: pkg.r06_campaign_id,
    rux10_preflight_id: pkg.rux10_preflight_id,
    r06_snapshot_id: pkg.r06_snapshot_id,
    task240_shift_verification_id: pkg.task240_shift_verification_id,
    production_release_state: "PRODUCTION_NOT_READY",
  });

  return {
    package: approved,
    production_release_state: "PRODUCTION_NOT_READY",
    production_approval_owner: "TASK-243",
  };
}
