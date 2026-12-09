import { createHash } from "node:crypto";
import { z } from "zod";
import type { DB } from "../db";
import { requireStaffMfa } from "./auth";
import { audit, guard, lock, one, role, uuid, type Actor } from "./common";

const preparePackageSchema = z.object({
  package_code: z.string().trim().regex(/^[A-Z0-9_-]{4,64}$/),
  r06_campaign_id: z.string().uuid().optional(),
  rux10_preflight_id: z.string().uuid().optional(),
  shift_trial_evidence_ref: z.string().trim().min(6).max(200).optional(),
  decision_note: z.string().trim().max(1000).optional(),
}).strict();

const decidePackageSchema = z.object({
  decision: z.enum(["approve", "reject"]),
  shift_trial_evidence_ref: z.string().trim().min(6).max(200).optional(),
  business_owner_attestation: z.string().trim().min(12).max(1000).optional(),
  decision_note: z.string().trim().min(5).max(1000).optional(),
}).strict();

function sha256Hex(v: string) {
  return createHash("sha256").update(v).digest("hex");
}

export type CommercialReadinessSnapshot = {
  config_capability_fingerprint: string;
  domains: Record<string, Record<string, unknown>>;
  missing_prerequisites: Array<{ domain: string; code: string; detail: string }>;
  all_prerequisites_met: boolean;
  resolved_r06_campaign_id: string | null;
  resolved_rux10_preflight_id: string | null;
};

/**
 * Live 8-domain commercial configuration & capability readiness probe (§10/§11/§43/§85/§108/§112.2).
 * Produces a deterministic SHA-256 fingerprint so ANY config or capability change automatically
 * invalidates a prior BUSINESS_APPROVED decision and requires re-approval.
 */
export async function evaluateCommercialReadinessSnapshot(
  db: DB,
  opts: { r06_campaign_id?: string | null; rux10_preflight_id?: string | null } = {},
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
      `SELECT id, book_code, version, content_hash, publication_scope
       FROM pricing_book_versions
       WHERE state = 'PUBLISHED'
       ORDER BY book_code ASC, version DESC`,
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
    await db.query<{ id: string; policy_code: string; current_version: number; model_provenance: string; default_daily_inspector_minutes: number }>(
      `SELECT id, policy_code, current_version, model_provenance, default_daily_inspector_minutes
       FROM capacity_sla_policies
       WHERE status = 'published'
       ORDER BY policy_code ASC`,
    )
  ).rows;
  if (slaPolicies.length === 0) {
    missing.push({ domain: "capacity_sla", code: "MISSING_PUBLISHED_CAPACITY_SLA", detail: "Published capacity_sla_policies entry is required." });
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
      `SELECT id, template_id, version, billing_mode, handling_fee_sell_cny_cents, min_charge_sell_cny_cents
       FROM freight_rate_template_versions
       WHERE status = 'published'
       ORDER BY template_id ASC, version DESC`,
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
  const termsDocs = (
    await db.query<{ kind: string; version: number; content_hash: string }>(
      `SELECT DISTINCT ON (kind) kind, version, content_hash
       FROM terms_versions
       ORDER BY kind ASC, version DESC`,
    )
  ).rows;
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

  // 8. Real R06 Physical Labor Trial (TASK-199B) & RUX10 Profit Preflight (TASK-239)
  const r06Campaign = opts.r06_campaign_id
    ? (
        await db.query<{ id: string; campaign_code: string; evidence_mode: string; readiness_verdict: string }>(
          `SELECT id, campaign_code, evidence_mode, readiness_verdict
           FROM labor_verification_campaigns
           WHERE id = $1`,
          [opts.r06_campaign_id],
        )
      ).rows[0] ?? null
    : (
        await db.query<{ id: string; campaign_code: string; evidence_mode: string; readiness_verdict: string }>(
          `SELECT id, campaign_code, evidence_mode, readiness_verdict
           FROM labor_verification_campaigns
           WHERE evidence_mode = 'real_physical_trial'
             AND readiness_verdict = 'READY_FOR_197B_BUSINESS_REVIEW'
           ORDER BY updated_at DESC
           LIMIT 1`,
        )
      ).rows[0] ?? null;

  const r06Valid =
    r06Campaign !== null &&
    r06Campaign.evidence_mode === "real_physical_trial" &&
    r06Campaign.readiness_verdict === "READY_FOR_197B_BUSINESS_REVIEW";
  if (!r06Valid) {
    missing.push({
      domain: "r06_and_rux10_evidence",
      code: "MISSING_REAL_R06_PHYSICAL_TRIAL",
      detail: "TASK-199B real_physical_trial campaign reaching READY_FOR_197B_BUSINESS_REVIEW is required (isolated_benchmark cannot substitute).",
    });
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
      r06_campaign: r06Campaign,
      r06_valid: r06Valid,
      rux10_preflight: rux10Run,
      rux10_valid: rux10Valid,
    },
    governed_app_config: { entries: appConfigRows },
  };

  const fingerprint = sha256Hex(JSON.stringify(domains));
  return {
    config_capability_fingerprint: fingerprint,
    domains,
    missing_prerequisites: missing,
    all_prerequisites_met: missing.length === 0,
    resolved_r06_campaign_id: r06Valid ? r06Campaign!.id : null,
    resolved_rux10_preflight_id: rux10Valid ? rux10Run!.id : null,
  };
}

export async function getCommercialApprovalOverview(db: DB, actor: Actor) {
  role(actor, "super_admin", "finance", "reviewer");
  const packages = (
    await db.query<Record<string, unknown>>(
      `SELECT * FROM commercial_approval_packages ORDER BY created_at DESC LIMIT 25`,
    )
  ).rows;
  const activeApproved = packages.find((p) => p.decision_state === "BUSINESS_APPROVED") ?? null;
  const live = await evaluateCommercialReadinessSnapshot(db, {
    r06_campaign_id: activeApproved?.r06_campaign_id ? String(activeApproved.r06_campaign_id) : undefined,
    rux10_preflight_id: activeApproved?.rux10_preflight_id ? String(activeApproved.rux10_preflight_id) : undefined,
  });

  let effectiveStatus:
    | "PENDING_BUSINESS_OWNER_APPROVAL"
    | "BUSINESS_APPROVED_READY_FOR_OFFICIAL_CONFIG"
    | "REAPPROVAL_REQUIRED_CONFIG_DRIFT" = "PENDING_BUSINESS_OWNER_APPROVAL";
  let driftDetected = false;

  if (activeApproved) {
    if (
      String(activeApproved.config_capability_fingerprint) !== live.config_capability_fingerprint ||
      !live.all_prerequisites_met
    ) {
      effectiveStatus = "REAPPROVAL_REQUIRED_CONFIG_DRIFT";
      driftDetected = true;
    } else {
      effectiveStatus = "BUSINESS_APPROVED_READY_FOR_OFFICIAL_CONFIG";
    }
  }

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
  });

  const created = await one<Record<string, unknown>>(
    db,
    `INSERT INTO commercial_approval_packages (
       id, package_code, decision_state, production_release_state,
       config_capability_fingerprint, domain_snapshots_json,
       r06_campaign_id, rux10_preflight_id, shift_trial_evidence_ref,
       missing_prerequisites_json, prepared_by, decision_note
     ) VALUES ($1,$2,'DRAFT_CANDIDATE','PRODUCTION_NOT_READY',$3,$4::jsonb,$5,$6,$7,$8::jsonb,$9,$10)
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
      shift_trial_evidence_ref: string | null;
      missing_prerequisites_json: unknown[];
      prepared_by: string;
    }>(
      `SELECT id, package_code, decision_state, config_capability_fingerprint,
              r06_campaign_id, rux10_preflight_id, shift_trial_evidence_ref,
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

  // Approve branch: strict live verification (no stale drift, zero missing prereqs, real shift evidence + business attestation)
  const shiftRef = input.shift_trial_evidence_ref ?? pkg.shift_trial_evidence_ref;
  guard(
    Boolean(shiftRef && shiftRef.trim().length >= 6),
    "COMMERCIAL_APPROVAL_PREREQUISITES_INCOMPLETE",
    "Approving BUSINESS_APPROVED requires TASK-240 real warehouse shift_trial_evidence_ref.",
    409,
  );
  guard(
    Boolean(input.business_owner_attestation && input.business_owner_attestation.trim().length >= 12),
    "INVALID_REQUEST",
    "Approving BUSINESS_APPROVED requires explicit business_owner_attestation (>= 12 chars).",
    422,
  );

  const live = await evaluateCommercialReadinessSnapshot(db, {
    r06_campaign_id: pkg.r06_campaign_id,
    rux10_preflight_id: pkg.rux10_preflight_id,
  });

  guard(
    live.config_capability_fingerprint === pkg.config_capability_fingerprint,
    "COMMERCIAL_CONFIG_DRIFT_DETECTED",
    "Live configuration or capability state has drifted since this candidate package was prepared; prepare a fresh candidate package before approval.",
    409,
  );
  guard(
    live.all_prerequisites_met &&
      Array.isArray(pkg.missing_prerequisites_json) &&
      pkg.missing_prerequisites_json.length === 0 &&
      Boolean(pkg.r06_campaign_id) &&
      Boolean(pkg.rux10_preflight_id),
    "COMMERCIAL_APPROVAL_PREREQUISITES_INCOMPLETE",
    `Cannot record BUSINESS_APPROVED while prerequisites remain incomplete (${live.missing_prerequisites.map((m) => m.code).join(", ") || "missing_evidence"}).`,
    409,
  );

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
         shift_trial_evidence_ref = $3,
         business_owner_attestation = $4,
         decision_note = COALESCE($5, decision_note),
         approved_at = now(),
         updated_at = now()
     WHERE id = $1
     RETURNING *`,
    [pkg.id, actor.id, shiftRef!.trim(), input.business_owner_attestation!.trim(), input.decision_note ?? null],
  );

  await audit(db, actor, "approve_commercial_approval_package", "commercial_approval_packages", pkg.id, {
    package_code: pkg.package_code,
    fingerprint: pkg.config_capability_fingerprint,
    r06_campaign_id: pkg.r06_campaign_id,
    rux10_preflight_id: pkg.rux10_preflight_id,
    shift_trial_evidence_ref: shiftRef,
    production_release_state: "PRODUCTION_NOT_READY",
  });

  return {
    package: approved,
    production_release_state: "PRODUCTION_NOT_READY",
    production_approval_owner: "TASK-243",
  };
}
