import { randomBytes } from "node:crypto";
import { z } from "zod";
import type { DB } from "../db";
import { requireStaffMfa } from "./auth";
import {
  audit,
  guard,
  lock,
  organization,
  Problem,
  role,
  type Actor,
} from "./common";
import {
  calculateUnifiedQuote,
  loadCatalogPricingContext,
  quoteRequestSchema,
  resolveCurrentEffectiveVersion,
} from "./pricing-engine";

export const SUPPORTED_COMMERCE_LOCALES = ["en-US", "zh-CN"] as const;
export type CommerceLocale = (typeof SUPPORTED_COMMERCE_LOCALES)[number];

export const COMMERCE_SERVICE_TYPES = ["inspection", "compare", "reference_match"] as const;
export type CommerceServiceType = (typeof COMMERCE_SERVICE_TYPES)[number];

export const SAMPLING_STRATEGIES = [
  "full",
  "per_sku",
  "percentage",
  "designated_samples",
  "random_seeded",
] as const;

export const OVERLAP_MODES = ["allow_overlap", "dedicated_sample"] as const;

export const CUSTOMER_PROFILE_STAFF_READ_ROLES = ["super_admin", "support", "finance"] as const;
export const RECEIVING_CODE_ROTATE_ROLES = ["super_admin", "warehouse_admin"] as const;
export const RECEIVING_CODE_RESOLVE_ROLES = ["super_admin", "warehouse_admin", "receiver", "support"] as const;

function firstRow<T>(res: { rows: T[] }): T | null {
  return res.rows[0] ?? null;
}

const localeEnum = z.enum(SUPPORTED_COMMERCE_LOCALES);

const contactInfoSchema = z.object({
  name: z.string().trim().max(120).optional(),
  email: z.string().trim().email().max(254).optional(),
  phone: z.string().trim().max(40).optional(),
  role_label: z.string().trim().max(80).optional(),
}).strict();

const billingDetailsSchema = z.object({
  billing_name: z.string().trim().max(160).optional(),
  tax_id: z.string().trim().max(80).optional(),
  billing_address: z.string().trim().max(500).optional(),
  invoice_email: z.string().trim().email().max(254).optional(),
  country: z.string().trim().max(64).optional(),
}).strict();

export const b2bProfileUpdateSchema = z.object({
  business_name: z.string().trim().max(160).nullable().optional(),
  brand_or_store_name: z.string().trim().max(160).nullable().optional(),
  business_country: z.string().trim().max(64).nullable().optional(),
  billing_details: billingDetailsSchema.optional(),
  primary_business_contact: contactInfoSchema.optional(),
  logistics_aftersales_contact: contactInfoSchema.optional(),
  preferred_supplier_aliases: z.array(z.string().trim().min(1).max(120)).max(30).optional(),
  ui_locale: localeEnum.optional(),
  notification_locale: localeEnum.optional(),
  default_report_locale: localeEnum.optional(),
  default_report_locale_set: z.array(localeEnum).min(1).max(2).optional(),
  timezone: z.string().trim().max(64).nullable().optional(),
  expected_version: z.number().int().min(1).optional(),
}).strict();

export const staffCustomerRestrictionSchema = z.object({
  service_restriction_status: z.enum(["active", "restricted", "closed"]),
  reason: z.string().trim().min(3).max(500),
}).strict();

export const rotateReceivingCodeSchema = z.object({
  org_id: z.string().uuid(),
  reason: z.string().trim().min(4).max(500),
  in_transit_grace_days: z.number().int().min(1).max(365).default(90),
  warehouse_address_version_ref: z.string().uuid().nullable().optional(),
}).strict();

export const precipitateHistoryProductSchema = z.object({
  catalog_product_type_id: z.string().uuid(),
  display_alias: z.string().trim().max(160).nullable().optional(),
  notes: z.string().trim().max(1000).nullable().optional(),
  supplier_alias: z.string().trim().max(160).nullable().optional(),
  external_sku_ref: z.string().trim().max(120).nullable().optional(),
  color_size_hint: z.record(z.string(), z.unknown()).optional(),
  spec_snapshot: z.record(z.string(), z.unknown()).optional(),
  default_module_codes: z.array(z.string().trim().min(1).max(80)).max(30).optional(),
  provenance: z.enum(["auto_precipitated", "customer_confirmed_link"]).default("auto_precipitated"),
  source_order_id: z.string().uuid().nullable().optional(),
  source_warehouse_item_id: z.string().uuid().nullable().optional(),
  rationale: z.string().trim().max(500).optional(),
}).strict();

export const updateHistoryProductSchema = z.object({
  display_alias: z.string().trim().max(160).nullable().optional(),
  notes: z.string().trim().max(1000).nullable().optional(),
  supplier_alias: z.string().trim().max(160).nullable().optional(),
  favorite: z.boolean().optional(),
  archived: z.boolean().optional(),
  rationale: z.string().trim().max(500).optional(),
}).strict();

export const splitHistoryProductSchema = z.object({
  display_alias: z.string().trim().min(1).max(160),
  notes: z.string().trim().max(1000).nullable().optional(),
  supplier_alias: z.string().trim().max(160).nullable().optional(),
  external_sku_ref: z.string().trim().max(120).nullable().optional(),
  rationale: z.string().trim().min(3).max(500),
}).strict();

export const createCommerceCartSchema = z.object({
  source_estimate_draft_id: z.string().uuid().nullable().optional(),
  source_manual_quote_id: z.string().uuid().nullable().optional(),
  ui_locale_at_creation: localeEnum.optional(),
  report_locale_set: z.array(localeEnum).min(1).max(2).optional(),
  primary_report_locale: localeEnum.optional(),
  selected_warehouse_id: z.string().uuid().nullable().optional(),
  selected_legal_entity_id: z.string().uuid().nullable().optional(),
  selected_merchant_instance_id: z.string().uuid().nullable().optional(),
}).strict();

export const moduleCoverageInputSchema = z.object({
  module_code: z.string().trim().min(1).max(80),
  coverage_qty: z.number().int().min(1).max(100000),
  overlap_mode: z.enum(OVERLAP_MODES).default("allow_overlap"),
  unit_cents: z.number().int().min(0).default(0),
  subtotal_cents: z.number().int().min(0).default(0),
  pricing_snapshot: z.record(z.string(), z.unknown()).optional(),
}).strict();

export const addCartServiceGroupSchema = z.object({
  service_type: z.enum(COMMERCE_SERVICE_TYPES).default("inspection"),
  group_label: z.string().trim().min(1).max(160).optional(),
  catalog_product_type_id: z.string().uuid(),
  history_product_id: z.string().uuid().nullable().optional(),
  reference_sample_id: z.string().uuid().nullable().optional(),
  optional_sku_ref: z.string().trim().max(120).nullable().optional(),
  optional_supplier_alias: z.string().trim().max(160).nullable().optional(),
  optional_po_ref: z.string().trim().max(120).nullable().optional(),
  optional_variant_matrix: z.array(z.record(z.string(), z.unknown())).max(200).optional(),
  structure_answers: z.record(z.string(), z.unknown()).optional(),
  expected_inbound_qty: z.number().int().min(1).max(100000),
  purchased_base_inspection_qty: z.number().int().min(1).max(100000),
  is_full_batch_inbound: z.boolean().optional(),
  uninspected_custody_policy: z.record(z.string(), z.unknown()).optional(),
  sampling_strategy: z.enum(SAMPLING_STRATEGIES).default("full"),
  sampling_plan: z.record(z.string(), z.unknown()).optional(),
  pricing_book_version_id: z.string().uuid().nullable().optional(),
  pricing_quote_id: z.string().uuid().nullable().optional(),
  quoted_total_cents: z.number().int().min(0).nullable().optional(),
  module_coverages: z.array(moduleCoverageInputSchema).max(50).optional(),
}).strict();

export const freezeCartQuoteReceivableLinkSchema = z.object({
  service_group_id: z.string().uuid().nullable().optional(),
  order_id: z.string().uuid().nullable().optional(),
  pricing_quote_id: z.string().uuid().nullable().optional(),
  charge_item_id: z.string().uuid().nullable().optional(),
  legal_entity_id: z.string().uuid(),
  merchant_instance_id: z.string().uuid(),
  amount_cents: z.number().int().min(0).optional(),
  terms_version_id: z.string().uuid().nullable().optional(),
  storage_policy_snapshot: z.record(z.string(), z.unknown()).optional(),
  expires_in_hours: z.number().int().min(1).max(720).default(72),
}).strict();

function normalizeLocaleSet(
  setInput?: readonly CommerceLocale[],
  primaryInput?: CommerceLocale,
): { localeSet: CommerceLocale[]; primary: CommerceLocale } {
  const deduped = Array.from(new Set(setInput && setInput.length > 0 ? setInput : ["en-US"])) as CommerceLocale[];
  const primary = primaryInput ?? deduped[0];
  guard(
    deduped.includes(primary),
    "INVALID_REPORT_LOCALE_SET",
    "Primary report locale must be included in report_locale_set.",
    422,
  );
  return { localeSet: deduped, primary };
}

function generateProtectedReceivingCode(): string {
  return `QCW-${randomBytes(4).toString("hex").toUpperCase()}`;
}

async function ensureReceivingCodeHistoryForOrg(db: DB, orgId: string): Promise<void> {
  await db.query(
    `INSERT INTO customer_receiving_code_history (org_id, user_id, receiving_code, status, created_at)
     SELECT crp.org_id, crp.user_id, crp.receiving_code, 'active', crp.created_at
     FROM customer_receiving_profiles crp
     WHERE crp.org_id = $1
     ON CONFLICT (receiving_code) DO NOTHING`,
    [orgId],
  );
}

async function assertOrgCommerceActive(db: DB, orgId: string): Promise<void> {
  const row = firstRow(
    await db.query<{ service_restriction_status: string; service_restriction_reason: string | null }>(
      `SELECT service_restriction_status, service_restriction_reason
       FROM customer_b2b_profiles
       WHERE org_id = $1`,
      [orgId],
    ),
  );
  if (row && row.service_restriction_status !== "active") {
    throw new Problem(
      "ACCOUNT_SERVICE_RESTRICTED",
      `Organization commerce access is '${row.service_restriction_status}'${row.service_restriction_reason ? `: ${row.service_restriction_reason}` : "."}`,
      403,
    );
  }
}

// ============================================================================
// 1. Optional B2B Customer Profile & Receiving Code Lifecycle (§46, §110)
// ============================================================================

export async function getCustomerB2bProfile(db: DB, actor: Actor) {
  const orgId = organization(actor);
  await ensureReceivingCodeHistoryForOrg(db, orgId);

  const profileRow = firstRow(
    await db.query<Record<string, unknown>>(
      `SELECT * FROM customer_b2b_profiles WHERE org_id = $1`,
      [orgId],
    ),
  );

  const receivingRows = (
    await db.query<Record<string, unknown>>(
      `SELECT id, receiving_code, status, warehouse_address_version_ref,
              in_transit_grace_until, rotation_reason, created_at, retired_at
       FROM customer_receiving_code_history
       WHERE org_id = $1
       ORDER BY created_at DESC`,
      [orgId],
    )
  ).rows;

  const activeCode = receivingRows.find((r) => r.status === "active") ?? null;

  return {
    org_id: orgId,
    profile_configured: Boolean(profileRow),
    profile: profileRow ?? {
      org_id: orgId,
      business_name: null,
      brand_or_store_name: null,
      business_country: null,
      billing_details: {},
      primary_business_contact: {},
      logistics_aftersales_contact: {},
      preferred_supplier_aliases: [],
      ui_locale: "en-US",
      notification_locale: "en-US",
      default_report_locale: "en-US",
      default_report_locale_set: ["en-US"],
      timezone: null,
      service_restriction_status: "active",
      service_restriction_reason: null,
      profile_version: 1,
    },
    receiving_identity: {
      active_receiving_code: activeCode ? String(activeCode.receiving_code) : null,
      is_auth_credential: false,
      history: receivingRows,
    },
  };
}

export async function updateCustomerB2bProfile(
  db: DB,
  actor: Actor,
  rawInput: z.infer<typeof b2bProfileUpdateSchema>,
) {
  const input = b2bProfileUpdateSchema.parse(rawInput);
  const orgId = organization(actor);
  await lock(db, `customer_b2b_profile:${orgId}`);
  await assertOrgCommerceActive(db, orgId);

  const existing = firstRow(
    await db.query<{
      profile_version: number;
      ui_locale: CommerceLocale;
      notification_locale: CommerceLocale;
      default_report_locale: CommerceLocale;
      default_report_locale_set: CommerceLocale[];
      business_name: string | null;
      brand_or_store_name: string | null;
      business_country: string | null;
      billing_details: Record<string, unknown>;
      primary_business_contact: Record<string, unknown>;
      logistics_aftersales_contact: Record<string, unknown>;
      preferred_supplier_aliases: string[];
      timezone: string | null;
      service_restriction_status: string;
    }>(
      `SELECT * FROM customer_b2b_profiles WHERE org_id = $1`,
      [orgId],
    ),
  );

  if (existing && input.expected_version !== undefined) {
    guard(
      existing.profile_version === input.expected_version,
      "PROFILE_VERSION_CONFLICT",
      "Customer B2B profile was updated concurrently; refresh and retry.",
      409,
    );
  }

  const nextLocaleSetInput = input.default_report_locale_set ?? existing?.default_report_locale_set ?? ["en-US"];
  const nextPrimaryInput = input.default_report_locale ?? existing?.default_report_locale ?? nextLocaleSetInput[0];
  const { localeSet, primary } = normalizeLocaleSet(nextLocaleSetInput, nextPrimaryInput);

  // Enforce §110: additional billing/contact emails NEVER become auth principals
  const nextBilling = input.billing_details !== undefined
    ? { ...input.billing_details, is_auth_principal: false }
    : (existing?.billing_details ?? {});
  const nextPrimaryContact = input.primary_business_contact !== undefined
    ? { ...input.primary_business_contact, is_auth_principal: false }
    : (existing?.primary_business_contact ?? {});
  const nextLogisticsContact = input.logistics_aftersales_contact !== undefined
    ? { ...input.logistics_aftersales_contact, is_auth_principal: false }
    : (existing?.logistics_aftersales_contact ?? {});

  const nextVersion = existing ? existing.profile_version + 1 : 1;

  const saved = firstRow(
    await db.query<Record<string, unknown>>(
      `INSERT INTO customer_b2b_profiles (
         org_id, business_name, brand_or_store_name, business_country,
         billing_details, primary_business_contact, logistics_aftersales_contact,
         preferred_supplier_aliases, ui_locale, notification_locale,
         default_report_locale, default_report_locale_set, timezone,
         profile_version, updated_by, updated_at
       ) VALUES (
         $1, $2, $3, $4, $5::jsonb, $6::jsonb, $7::jsonb, $8::jsonb,
         $9, $10, $11, $12::text[], $13, $14, $15, now()
       )
       ON CONFLICT (org_id) DO UPDATE SET
         business_name = EXCLUDED.business_name,
         brand_or_store_name = EXCLUDED.brand_or_store_name,
         business_country = EXCLUDED.business_country,
         billing_details = EXCLUDED.billing_details,
         primary_business_contact = EXCLUDED.primary_business_contact,
         logistics_aftersales_contact = EXCLUDED.logistics_aftersales_contact,
         preferred_supplier_aliases = EXCLUDED.preferred_supplier_aliases,
         ui_locale = EXCLUDED.ui_locale,
         notification_locale = EXCLUDED.notification_locale,
         default_report_locale = EXCLUDED.default_report_locale,
         default_report_locale_set = EXCLUDED.default_report_locale_set,
         timezone = EXCLUDED.timezone,
         profile_version = EXCLUDED.profile_version,
         updated_by = EXCLUDED.updated_by,
         updated_at = now()
       RETURNING *`,
      [
        orgId,
        input.business_name !== undefined ? input.business_name : (existing?.business_name ?? null),
        input.brand_or_store_name !== undefined ? input.brand_or_store_name : (existing?.brand_or_store_name ?? null),
        input.business_country !== undefined ? input.business_country : (existing?.business_country ?? null),
        JSON.stringify(nextBilling),
        JSON.stringify(nextPrimaryContact),
        JSON.stringify(nextLogisticsContact),
        JSON.stringify(input.preferred_supplier_aliases ?? existing?.preferred_supplier_aliases ?? []),
        input.ui_locale ?? existing?.ui_locale ?? "en-US",
        input.notification_locale ?? existing?.notification_locale ?? "en-US",
        primary,
        localeSet,
        input.timezone !== undefined ? input.timezone : (existing?.timezone ?? null),
        nextVersion,
        actor.id,
      ],
    ),
  )!;

  await db.query(
    `INSERT INTO customer_profile_audit_snapshots (
       org_id, snapshot_kind, profile_version, snapshot_payload, actor_user_id, reason
     ) VALUES ($1, 'b2b_profile_update', $2, $3::jsonb, $4, $5)`,
    [orgId, nextVersion, JSON.stringify(saved), actor.id, "customer_self_update"],
  );

  await audit(db, actor, "customer_b2b_profile.updated", "organization", orgId, {
    profile_version: nextVersion,
    default_report_locale: primary,
    default_report_locale_set: localeSet,
  });
  return { profile: saved, historical_snapshots_untouched: true };
}

export async function getAdminCustomerB2bProfile(db: DB, actor: Actor, orgId: string) {
  role(actor, ...CUSTOMER_PROFILE_STAFF_READ_ROLES);
  const orgRow = firstRow(
    await db.query<{ id: string; name: string; kind: string }>(`SELECT id, name, kind FROM organizations WHERE id = $1`, [orgId]),
  );
  guard(orgRow, "ORGANIZATION_NOT_FOUND", "Customer organization not found.", 404);

  await ensureReceivingCodeHistoryForOrg(db, orgId);

  const profile = firstRow(await db.query<Record<string, unknown>>(`SELECT * FROM customer_b2b_profiles WHERE org_id = $1`, [orgId]));
  const receivingHistory = (
    await db.query<Record<string, unknown>>(
      `SELECT * FROM customer_receiving_code_history WHERE org_id = $1 ORDER BY created_at DESC`,
      [orgId],
    )
  ).rows;
  const auditSnapshots = (
    await db.query<Record<string, unknown>>(
      `SELECT id, snapshot_kind, profile_version, actor_user_id, reason, created_at
       FROM customer_profile_audit_snapshots
       WHERE org_id = $1
       ORDER BY created_at DESC
       LIMIT 30`,
      [orgId],
    )
  ).rows;

  return {
    organization: orgRow,
    profile: profile ?? null,
    receiving_code_history: receivingHistory,
    audit_snapshots: auditSnapshots,
  };
}

export async function updateAdminCustomerRestriction(
  db: DB,
  actor: Actor,
  orgId: string,
  rawInput: z.infer<typeof staffCustomerRestrictionSchema>,
  sessionHash: string,
) {
  role(actor, "super_admin", "support");
  await requireStaffMfa(db, actor, sessionHash, 15);
  const input = staffCustomerRestrictionSchema.parse(rawInput);
  await lock(db, `customer_b2b_profile:${orgId}`);

  const orgRow = firstRow(await db.query<{ id: string }>(`SELECT id FROM organizations WHERE id = $1`, [orgId]));
  guard(orgRow, "ORGANIZATION_NOT_FOUND", "Customer organization not found.", 404);

  const existing = firstRow(
    await db.query<{ profile_version: number; service_restriction_status: string }>(
      `SELECT profile_version, service_restriction_status FROM customer_b2b_profiles WHERE org_id = $1`,
      [orgId],
    ),
  );
  const nextVersion = existing ? existing.profile_version + 1 : 1;

  const saved = firstRow(
    await db.query<Record<string, unknown>>(
      `INSERT INTO customer_b2b_profiles (
         org_id, service_restriction_status, service_restriction_reason, profile_version, updated_by, updated_at
       ) VALUES ($1, $2, $3, $4, $5, now())
       ON CONFLICT (org_id) DO UPDATE SET
         service_restriction_status = EXCLUDED.service_restriction_status,
         service_restriction_reason = EXCLUDED.service_restriction_reason,
         profile_version = EXCLUDED.profile_version,
         updated_by = EXCLUDED.updated_by,
         updated_at = now()
       RETURNING *`,
      [orgId, input.service_restriction_status, input.reason, nextVersion, actor.id],
    ),
  )!;

  await db.query(
    `INSERT INTO customer_profile_audit_snapshots (
       org_id, snapshot_kind, profile_version, snapshot_payload, actor_user_id, reason
     ) VALUES ($1, 'service_restriction_change', $2, $3::jsonb, $4, $5)`,
    [orgId, nextVersion, JSON.stringify(saved), actor.id, input.reason],
  );

  await audit(db, actor, "customer.restriction_updated", "organization", orgId, {
    service_restriction_status: input.service_restriction_status,
    reason: input.reason,
  });
  return { profile: saved };
}

export async function rotateCustomerReceivingCode(
  db: DB,
  actor: Actor,
  rawInput: z.infer<typeof rotateReceivingCodeSchema>,
  sessionHash: string,
) {
  role(actor, ...RECEIVING_CODE_ROTATE_ROLES);
  await requireStaffMfa(db, actor, sessionHash, 15);
  const input = rotateReceivingCodeSchema.parse(rawInput);

  await lock(db, `receiving_code:${input.org_id}`);
  await ensureReceivingCodeHistoryForOrg(db, input.org_id);

  const currentProfile = firstRow(
    await db.query<{ user_id: string; org_id: string; receiving_code: string }>(
      `SELECT user_id, org_id, receiving_code FROM customer_receiving_profiles WHERE org_id = $1 LIMIT 1`,
      [input.org_id],
    ),
  );
  guard(currentProfile, "RECEIVING_PROFILE_NOT_FOUND", "Customer receiving profile not found.", 404);

  const graceUntil = new Date(Date.now() + input.in_transit_grace_days * 24 * 60 * 60 * 1000).toISOString();

  // Retire current active code into retired_in_transit (stays permanently bound to original org_id)
  const retired = firstRow(
    await db.query<Record<string, unknown>>(
      `UPDATE customer_receiving_code_history
       SET status = 'retired_in_transit',
           in_transit_grace_until = $2::timestamptz,
           rotation_reason = $3,
           approved_by = $4,
           approved_at = now(),
           retired_at = now()
       WHERE org_id = $1 AND status = 'active'
       RETURNING *`,
      [input.org_id, graceUntil, input.reason, actor.id],
    ),
  );

  // Allocate a globally unique new receiving code (never collides with historical retired codes)
  let newCode = generateProtectedReceivingCode();
  for (let attempt = 0; attempt < 5; attempt++) {
    const collision = firstRow(
      await db.query<{ id: string }>(
        `SELECT id FROM customer_receiving_code_history WHERE receiving_code = $1`,
        [newCode],
      ),
    );
    if (!collision) break;
    newCode = generateProtectedReceivingCode();
  }

  const inserted = firstRow(
    await db.query<Record<string, unknown>>(
      `INSERT INTO customer_receiving_code_history (
         org_id, user_id, receiving_code, status, warehouse_address_version_ref,
         rotation_reason, approved_by, approved_at
       ) VALUES ($1, $2, $3, 'active', $4, $5, $6, now())
       RETURNING *`,
      [
        input.org_id,
        currentProfile.user_id,
        newCode,
        input.warehouse_address_version_ref ?? null,
        input.reason,
        actor.id,
      ],
    ),
  )!;

  await db.query(
    `UPDATE customer_receiving_profiles SET receiving_code = $2 WHERE user_id = $1`,
    [currentProfile.user_id, newCode],
  );

  const versionRow = firstRow(
    await db.query<{ profile_version: number }>(
      `SELECT profile_version FROM customer_b2b_profiles WHERE org_id = $1`,
      [input.org_id],
    ),
  );
  const snapshotVersion = versionRow?.profile_version ?? 1;

  await db.query(
    `INSERT INTO customer_profile_audit_snapshots (
       org_id, snapshot_kind, profile_version, snapshot_payload, actor_user_id, reason
     ) VALUES ($1, 'receiving_code_rotation', $2, $3::jsonb, $4, $5)`,
    [
      input.org_id,
      snapshotVersion,
      JSON.stringify({
        previous_code: currentProfile.receiving_code,
        new_code: newCode,
        in_transit_grace_until: graceUntil,
        approved_by: actor.id,
      }),
      actor.id,
      input.reason,
    ],
  );

  await audit(db, actor, "customer.receiving_code_rotated", "organization", input.org_id, {
    previous_receiving_code: currentProfile.receiving_code,
    new_receiving_code: newCode,
    in_transit_grace_until: graceUntil,
  });

  return {
    org_id: input.org_id,
    previous_code: retired ?? { receiving_code: currentProfile.receiving_code, status: "retired_in_transit" },
    active_code: inserted,
  };
}

export async function resolveReceivingCodeAttribution(db: DB, actor: Actor, receivingCode: string) {
  // Receiving code is a physical warehouse identifier, NEVER a customer auth credential!
  guard(actor.kind === "staff", "FORBIDDEN", "Receiving code lookup is restricted to authorized warehouse/support staff.", 403);
  role(actor, ...RECEIVING_CODE_RESOLVE_ROLES);

  const normalized = receivingCode.trim().toUpperCase();
  guard(normalized.length >= 4 && normalized.length <= 64, "INVALID_RECEIVING_CODE", "Invalid receiving code format.", 422);

  const histRow = firstRow(
    await db.query<{
      id: string;
      org_id: string;
      user_id: string;
      receiving_code: string;
      status: string;
      in_transit_grace_until: string | null;
      retired_at: string | null;
    }>(
      `SELECT id, org_id, user_id, receiving_code, status, in_transit_grace_until, retired_at
       FROM customer_receiving_code_history
       WHERE upper(receiving_code) = $1`,
      [normalized],
    ),
  );

  if (histRow) {
    const graceStillActive =
      histRow.status === "retired_in_transit" &&
      (histRow.in_transit_grace_until === null || new Date(histRow.in_transit_grace_until).getTime() > Date.now());
    return {
      matched: true,
      org_id: histRow.org_id,
      user_id: histRow.user_id,
      receiving_code: histRow.receiving_code,
      status: histRow.status,
      accepts_in_transit_parcel: histRow.status === "active" || graceStillActive,
      in_transit_grace_until: histRow.in_transit_grace_until,
      grants_customer_data_access: false,
    };
  }

  const legacyRow = firstRow(
    await db.query<{ org_id: string; user_id: string; receiving_code: string }>(
      `SELECT org_id, user_id, receiving_code
       FROM customer_receiving_profiles
       WHERE upper(receiving_code) = $1`,
      [normalized],
    ),
  );
  if (!legacyRow) {
    return { matched: false, grants_customer_data_access: false };
  }

  return {
    matched: true,
    org_id: legacyRow.org_id,
    user_id: legacyRow.user_id,
    receiving_code: legacyRow.receiving_code,
    status: "active",
    accepts_in_transit_parcel: true,
    in_transit_grace_until: null,
    grants_customer_data_access: false,
  };
}

// ============================================================================
// 2. Customer Product History (Four-Domain Separation & Strict Org Isolation)
// ============================================================================

export async function listCustomerProductHistory(
  db: DB,
  actor: Actor,
  opts?: { includeArchived?: boolean },
) {
  const orgId = organization(actor);
  const includeArchived = Boolean(opts?.includeArchived);
  const rows = (
    await db.query<Record<string, unknown>>(
      `SELECT h.*,
              c.code AS catalog_code,
              c.name_en AS catalog_name_en,
              c.name_zh AS catalog_name_zh
       FROM customer_product_history h
       JOIN catalog_product_types c ON c.id = h.catalog_product_type_id
       WHERE h.org_id = $1
         AND ($2::boolean OR h.archived = false)
       ORDER BY h.favorite DESC, h.updated_at DESC`,
      [orgId, includeArchived],
    )
  ).rows;
  return { items: rows };
}

export async function precipitateCustomerProductHistory(
  db: DB,
  actor: Actor,
  rawInput: z.infer<typeof precipitateHistoryProductSchema>,
) {
  const input = precipitateHistoryProductSchema.parse(rawInput);
  const orgId = organization(actor);
  await assertOrgCommerceActive(db, orgId);

  const catalogRow = firstRow(
    await db.query<{ id: string; code: string; name_en: string; name_zh: string }>(
      `SELECT id, code, name_en, name_zh FROM catalog_product_types WHERE id = $1`,
      [input.catalog_product_type_id],
    ),
  );
  guard(catalogRow, "CATALOG_PRODUCT_NOT_FOUND", "Standard catalog product type not found.", 404);

  if (input.source_order_id) {
    const ownedOrder = firstRow(
      await db.query<{ id: string }>(`SELECT id FROM orders WHERE id = $1 AND org_id = $2`, [input.source_order_id, orgId]),
    );
    guard(ownedOrder, "CROSS_TENANT_FORBIDDEN", "Referenced source order does not belong to this customer organization.", 403);
  }
  if (input.source_warehouse_item_id) {
    const ownedItem = firstRow(
      await db.query<{ id: string }>(
        `SELECT id FROM warehouse_items WHERE id = $1 AND org_id = $2`,
        [input.source_warehouse_item_id, orgId],
      ),
    );
    guard(
      ownedItem,
      "CROSS_TENANT_FORBIDDEN",
      "Referenced warehouse item does not belong to this customer organization.",
      403,
    );
  }

  const inserted = firstRow(
    await db.query<Record<string, unknown>>(
      `INSERT INTO customer_product_history (
         org_id, catalog_product_type_id, display_alias, notes, supplier_alias,
         external_sku_ref, color_size_hint, spec_snapshot, default_module_codes,
         provenance, source_order_id, source_warehouse_item_id, created_by
       ) VALUES (
         $1, $2, $3, $4, $5, $6, $7::jsonb, $8::jsonb, $9::text[], $10, $11, $12, $13
       )
       RETURNING *`,
      [
        orgId,
        input.catalog_product_type_id,
        input.display_alias ?? null,
        input.notes ?? null,
        input.supplier_alias ?? null,
        input.external_sku_ref ?? null,
        JSON.stringify(input.color_size_hint ?? {}),
        JSON.stringify(input.spec_snapshot ?? {}),
        input.default_module_codes ?? [],
        input.provenance,
        input.source_order_id ?? null,
        input.source_warehouse_item_id ?? null,
        actor.id,
      ],
    ),
  )!;

  await db.query(
    `INSERT INTO customer_product_history_links (
       org_id, history_product_id, action, related_order_id, related_warehouse_item_id, rationale, actor_user_id
     ) VALUES ($1, $2, $3, $4, $5, $6, $7)`,
    [
      orgId,
      String(inserted.id),
      input.provenance === "customer_confirmed_link" ? "confirmed_link" : "auto_precipitated",
      input.source_order_id ?? null,
      input.source_warehouse_item_id ?? null,
      input.rationale ?? null,
      actor.id,
    ],
  );

  return { item: inserted, catalog: catalogRow };
}

export async function updateCustomerProductHistory(
  db: DB,
  actor: Actor,
  historyId: string,
  rawInput: z.infer<typeof updateHistoryProductSchema>,
) {
  const input = updateHistoryProductSchema.parse(rawInput);
  const orgId = organization(actor);
  await assertOrgCommerceActive(db, orgId);

  const existing = firstRow(
    await db.query<Record<string, unknown>>(
      `SELECT * FROM customer_product_history WHERE id = $1 AND org_id = $2`,
      [historyId, orgId],
    ),
  );
  guard(existing, "HISTORY_PRODUCT_NOT_FOUND", "Customer product history item not found.", 404);

  const nextArchived = input.archived !== undefined ? input.archived : Boolean(existing.archived);
  const hasAlias = input.display_alias !== undefined;
  const hasNotes = input.notes !== undefined;
  const hasSupplier = input.supplier_alias !== undefined;
  const updated = firstRow(
    await db.query<Record<string, unknown>>(
      `UPDATE customer_product_history
       SET display_alias = CASE WHEN $3::boolean THEN $4 ELSE display_alias END,
           notes = CASE WHEN $5::boolean THEN $6 ELSE notes END,
           supplier_alias = CASE WHEN $7::boolean THEN $8 ELSE supplier_alias END,
           favorite = COALESCE($9, favorite),
           archived = $10,
           archived_at = CASE WHEN $10 THEN COALESCE(archived_at, now()) ELSE NULL END,
           updated_at = now()
       WHERE id = $1 AND org_id = $2
       RETURNING *`,
      [
        historyId,
        orgId,
        hasAlias,
        hasAlias ? input.display_alias : null,
        hasNotes,
        hasNotes ? input.notes : null,
        hasSupplier,
        hasSupplier ? input.supplier_alias : null,
        input.favorite !== undefined ? input.favorite : null,
        nextArchived,
      ],
    ),
  )!;

  const linkAction =
    input.archived === true
      ? "archived"
      : input.archived === false
        ? "unarchived"
        : "alias_updated";

  await db.query(
    `INSERT INTO customer_product_history_links (
       org_id, history_product_id, action, rationale, actor_user_id
     ) VALUES ($1, $2, $3, $4, $5)`,
    [orgId, historyId, linkAction, input.rationale ?? null, actor.id],
  );

  return { item: updated };
}

export async function splitCustomerProductHistory(
  db: DB,
  actor: Actor,
  historyId: string,
  rawInput: z.infer<typeof splitHistoryProductSchema>,
) {
  const input = splitHistoryProductSchema.parse(rawInput);
  const orgId = organization(actor);
  await assertOrgCommerceActive(db, orgId);

  const parent = firstRow(
    await db.query<{
      id: string;
      catalog_product_type_id: string;
      spec_snapshot: Record<string, unknown>;
      default_module_codes: string[];
    }>(
      `SELECT id, catalog_product_type_id, spec_snapshot, default_module_codes
       FROM customer_product_history
       WHERE id = $1 AND org_id = $2`,
      [historyId, orgId],
    ),
  );
  guard(parent, "HISTORY_PRODUCT_NOT_FOUND", "Parent customer product history item not found.", 404);

  const splitChild = firstRow(
    await db.query<Record<string, unknown>>(
      `INSERT INTO customer_product_history (
         org_id, catalog_product_type_id, display_alias, notes, supplier_alias,
         external_sku_ref, spec_snapshot, default_module_codes, provenance,
         parent_history_id, created_by
       ) VALUES (
         $1, $2, $3, $4, $5, $6, $7::jsonb, $8::text[], 'split_from_history', $9, $10
       )
       RETURNING *`,
      [
        orgId,
        parent.catalog_product_type_id,
        input.display_alias,
        input.notes ?? null,
        input.supplier_alias ?? null,
        input.external_sku_ref ?? null,
        JSON.stringify(parent.spec_snapshot ?? {}),
        parent.default_module_codes ?? [],
        parent.id,
        actor.id,
      ],
    ),
  )!;

  await db.query(
    `INSERT INTO customer_product_history_links (
       org_id, history_product_id, action, rationale, actor_user_id
     ) VALUES ($1, $2, 'split', $3, $4)`,
    [orgId, String(splitChild.id), input.rationale, actor.id],
  );

  return { item: splitChild, parent_history_id: parent.id };
}

// ============================================================================
// 3. Lightweight Commerce Cart, Service Groups, Coverages & Frozen Links (§57, §109)
// ============================================================================

export async function createCommerceCart(
  db: DB,
  actor: Actor,
  rawInput: z.infer<typeof createCommerceCartSchema>,
) {
  const input = createCommerceCartSchema.parse(rawInput);
  const orgId = organization(actor);
  await assertOrgCommerceActive(db, orgId);

  if (input.source_manual_quote_id) {
    const mqRow = firstRow(
      await db.query<{ id: string; org_id: string | null }>(
        `SELECT id, org_id FROM structured_manual_quotes WHERE id = $1`,
        [input.source_manual_quote_id],
      ),
    );
    guard(
      mqRow && mqRow.org_id === orgId,
      "CROSS_TENANT_FORBIDDEN",
      "Referenced manual quote does not belong to this customer organization.",
      403,
    );
  }

  if (input.source_estimate_draft_id) {
    const draftRow = firstRow(
      await db.query<{ id: string; status: string; expires_at: string; claimed_org_id: string | null }>(
        `SELECT id, status, expires_at, claimed_org_id
         FROM anonymous_estimate_drafts
         WHERE id = $1`,
        [input.source_estimate_draft_id],
      ),
    );
    guard(draftRow, "DRAFT_NOT_FOUND", "Referenced estimate draft was not found.", 404);
    guard(
      draftRow.status !== "revoked" && draftRow.status !== "expired" && new Date(draftRow.expires_at).getTime() > Date.now(),
      "DRAFT_EXPIRED_OR_REVOKED",
      "Referenced estimate draft is expired or revoked.",
      410,
    );
    guard(
      !draftRow.claimed_org_id || draftRow.claimed_org_id === orgId,
      "CROSS_TENANT_FORBIDDEN",
      "Referenced estimate draft belongs to another customer organization.",
      403,
    );
  }

  if (input.selected_legal_entity_id && input.selected_merchant_instance_id) {
    const merchantRow = firstRow(
      await db.query<{ id: string; legal_entity_id: string }>(
        `SELECT id, legal_entity_id FROM merchant_instances WHERE id = $1`,
        [input.selected_merchant_instance_id],
      ),
    );
    guard(merchantRow, "MERCHANT_INSTANCE_NOT_FOUND", "Merchant instance not found.", 404);
    guard(
      merchantRow.legal_entity_id === input.selected_legal_entity_id,
      "MERCHANT_LEGAL_ENTITY_MISMATCH",
      "Merchant instance does not belong to the specified legal entity.",
      422,
    );
  }

  // Inherit default report locale from optional B2B profile without coupling to UI locale (§46)
  const profileDefaults = firstRow(
    await db.query<{ default_report_locale: CommerceLocale; default_report_locale_set: CommerceLocale[] }>(
      `SELECT default_report_locale, default_report_locale_set FROM customer_b2b_profiles WHERE org_id = $1`,
      [orgId],
    ),
  );

  const { localeSet, primary } = normalizeLocaleSet(
    input.report_locale_set ?? profileDefaults?.default_report_locale_set ?? ["en-US"],
    input.primary_report_locale ?? profileDefaults?.default_report_locale ?? undefined,
  );

  const cart = firstRow(
    await db.query<Record<string, unknown>>(
      `INSERT INTO commerce_carts (
         org_id, created_by, source_estimate_draft_id, source_manual_quote_id,
         ui_locale_at_creation, report_locale_set, primary_report_locale,
         selected_warehouse_id, selected_legal_entity_id, selected_merchant_instance_id
       ) VALUES ($1, $2, $3, $4, $5, $6::text[], $7, $8, $9, $10)
       RETURNING *`,
      [
        orgId,
        actor.id,
        input.source_estimate_draft_id ?? null,
        input.source_manual_quote_id ?? null,
        input.ui_locale_at_creation ?? "en-US",
        localeSet,
        primary,
        input.selected_warehouse_id ?? null,
        input.selected_legal_entity_id ?? null,
        input.selected_merchant_instance_id ?? null,
      ],
    ),
  )!;

  return { cart, requires_product_profile: false };
}

export async function getCommerceCart(db: DB, actor: Actor, cartId: string) {
  const orgId = organization(actor);
  const cart = firstRow(
    await db.query<Record<string, unknown>>(
      `SELECT * FROM commerce_carts WHERE id = $1 AND org_id = $2`,
      [cartId, orgId],
    ),
  );
  guard(cart, "CART_NOT_FOUND", "Commerce cart not found.", 404);

  const groups = (
    await db.query<Record<string, unknown>>(
      `SELECT g.*,
              c.code AS catalog_code,
              c.name_en AS catalog_name_en,
              c.name_zh AS catalog_name_zh
       FROM commerce_service_groups g
       JOIN catalog_product_types c ON c.id = g.catalog_product_type_id
       WHERE g.cart_id = $1 AND g.org_id = $2
       ORDER BY g.created_at ASC`,
      [cartId, orgId],
    )
  ).rows;

  const coverages = (
    await db.query<Record<string, unknown>>(
      `SELECT mc.*
       FROM commerce_group_module_coverages mc
       JOIN commerce_service_groups g ON g.id = mc.service_group_id AND g.org_id = mc.org_id
       WHERE g.cart_id = $1 AND mc.org_id = $2
       ORDER BY mc.created_at ASC`,
      [cartId, orgId],
    )
  ).rows;

  const receivableLinks = (
    await db.query<Record<string, unknown>>(
      `SELECT * FROM commerce_quote_receivable_links
       WHERE cart_id = $1 AND org_id = $2
       ORDER BY created_at DESC`,
      [cartId, orgId],
    )
  ).rows;

  const coveragesByGroup = new Map<string, Record<string, unknown>[]>();
  for (const cov of coverages) {
    const gid = String(cov.service_group_id);
    const list = coveragesByGroup.get(gid) ?? [];
    list.push(cov);
    coveragesByGroup.set(gid, list);
  }

  return {
    cart,
    service_groups: groups.map((g) => ({
      ...g,
      module_coverages: coveragesByGroup.get(String(g.id)) ?? [],
    })),
    receivable_links: receivableLinks,
  };
}

export async function addCartServiceGroup(
  db: DB,
  actor: Actor,
  cartId: string,
  rawInput: z.infer<typeof addCartServiceGroupSchema>,
) {
  const input = addCartServiceGroupSchema.parse(rawInput);
  const orgId = organization(actor);
  await assertOrgCommerceActive(db, orgId);

  const cart = firstRow(
    await db.query<{ id: string; status: string }>(
      `SELECT id, status FROM commerce_carts WHERE id = $1 AND org_id = $2`,
      [cartId, orgId],
    ),
  );
  guard(cart, "CART_NOT_FOUND", "Commerce cart not found.", 404);
  guard(
    cart.status === "draft" || cart.status === "quoted",
    "CART_NOT_EDITABLE",
    "Only draft or quoted carts can accept service groups.",
    409,
  );

  guard(
    input.purchased_base_inspection_qty <= input.expected_inbound_qty,
    "INVALID_COVERAGE_QUANTITY",
    "purchased_base_inspection_qty cannot exceed expected_inbound_qty.",
    422,
  );

  const isFullBatchInbound =
    input.is_full_batch_inbound ?? input.expected_inbound_qty > input.purchased_base_inspection_qty;
  if (input.expected_inbound_qty > input.purchased_base_inspection_qty) {
    guard(
      isFullBatchInbound,
      "FULL_BATCH_DECLARATION_REQUIRED",
      "When expected_inbound_qty exceeds purchased_base_inspection_qty, is_full_batch_inbound must be true.",
      422,
    );
  }

  // Validate standard catalog product exists (NO product profile/SKU/PO required!)
  const catalog = firstRow(
    await db.query<{ id: string; code: string; name_en: string; name_zh: string }>(
      `SELECT id, code, name_en, name_zh FROM catalog_product_types WHERE id = $1`,
      [input.catalog_product_type_id],
    ),
  );
  guard(catalog, "CATALOG_PRODUCT_NOT_FOUND", "Standard catalog product type not found.", 404);

  // If optional history_product_id is supplied, enforce strict same-org ownership
  if (input.history_product_id) {
    const hist = firstRow(
      await db.query<{ id: string }>(
        `SELECT id FROM customer_product_history WHERE id = $1 AND org_id = $2`,
        [input.history_product_id, orgId],
      ),
    );
    guard(
      hist,
      "HISTORY_PRODUCT_CROSS_TENANT_FORBIDDEN",
      "Referenced history product does not belong to this customer organization.",
      403,
    );
  }

  // If optional reference_sample_id is supplied, enforce strict same-org ownership
  if (input.reference_sample_id) {
    const refSample = firstRow(
      await db.query<{ id: string }>(
        `SELECT id FROM reference_samples WHERE id = $1 AND org_id = $2`,
        [input.reference_sample_id, orgId],
      ),
    );
    guard(
      refSample,
      "CROSS_TENANT_FORBIDDEN",
      "Referenced golden sample does not belong to this customer organization.",
      403,
    );
  }

  for (const cov of input.module_coverages ?? []) {
    guard(
      cov.coverage_qty <= input.expected_inbound_qty,
      "MODULE_COVERAGE_EXCEEDS_INBOUND",
      `Module ${cov.module_code} coverage_qty (${cov.coverage_qty}) cannot exceed expected_inbound_qty (${input.expected_inbound_qty}).`,
      422,
    );
    guard(
      cov.subtotal_cents === cov.coverage_qty * cov.unit_cents,
      "INVALID_COVERAGE_SUBTOTAL",
      `Module ${cov.module_code} subtotal_cents must equal coverage_qty * unit_cents.`,
      422,
    );
  }

  // Resolve authoritative server-side pricing (NEVER trust client-supplied prices)
  let resolvedBookVersionId: string | null = null;
  let resolvedTotalCents: number | null = null;
  const resolvedModulePricing = new Map<
    string,
    { unit_cents: number; subtotal_cents: number; snapshot: Record<string, unknown> }
  >();

  if (input.pricing_quote_id) {
    const pqRow = firstRow(
      await db.query<{
        id: string;
        org_id: string | null;
        book_version_id: string;
        quote_kind: string;
        service_type: string;
        status: string;
        manual_quote_required: boolean;
        request_payload: Record<string, unknown>;
        line_items: Array<Record<string, any>>;
        total_cents: number;
        expires_at: string | null;
      }>(
        `SELECT id, org_id, book_version_id, quote_kind, service_type, status,
                manual_quote_required, request_payload, line_items, total_cents, expires_at
         FROM pricing_quotes
         WHERE id = $1`,
        [input.pricing_quote_id],
      ),
    );
    guard(
      pqRow && pqRow.org_id === orgId,
      "CROSS_TENANT_FORBIDDEN",
      "Referenced pricing quote does not belong to this customer organization.",
      403,
    );
    guard(
      pqRow.quote_kind !== "simulation",
      "INVALID_QUOTE_KIND",
      "Simulation pricing quotes cannot be attached to a commerce service group.",
      422,
    );
    guard(
      pqRow.status === "open" || pqRow.status === "locked",
      "QUOTE_STATUS_INVALID",
      `Referenced pricing quote status '${pqRow.status}' cannot be used.`,
      409,
    );
    guard(
      !pqRow.expires_at || new Date(pqRow.expires_at).getTime() > Date.now(),
      "QUOTE_EXPIRED",
      "Referenced pricing quote has expired.",
      409,
    );
    guard(
      !pqRow.manual_quote_required,
      "MANUAL_QUOTE_REQUIRED",
      "A quote requiring manual staff pricing review cannot be auto-attached as a self-serve price.",
      422,
    );
    const rp = (pqRow.request_payload ?? {}) as Record<string, unknown>;
    guard(
      pqRow.service_type === input.service_type &&
        rp.product_type_code === catalog.code &&
        Number(rp.base_qty) === input.purchased_base_inspection_qty,
      "QUOTE_SCOPE_MISMATCH",
      "Referenced pricing quote service_type, product_type_code, or base_qty does not match this service group.",
      409,
    );
    const quoteModMap = new Map<string, number>();
    const rawMods = Array.isArray(rp.modules) ? (rp.modules as Array<Record<string, unknown>>) : [];
    for (const rm of rawMods) {
      const code = String(rm.module_code ?? "");
      if (!code || code === "M01") continue;
      const qty = Number(rm.coverage_qty ?? (rm.coverage_mode === "exact_count" ? rm.coverage_qty : 0));
      quoteModMap.set(code, (quoteModMap.get(code) ?? 0) + qty);
    }
    const reqModMap = new Map<string, number>();
    for (const cov of input.module_coverages ?? []) {
      if (cov.module_code === "M01") continue;
      reqModMap.set(cov.module_code, (reqModMap.get(cov.module_code) ?? 0) + cov.coverage_qty);
    }
    const modMismatch =
      quoteModMap.size !== reqModMap.size ||
      Array.from(reqModMap.entries()).some(([k, qty]) => quoteModMap.get(k) !== qty);
    guard(
      !modMismatch,
      "QUOTE_SCOPE_MISMATCH",
      "Referenced pricing quote module coverages do not match this service group.",
      409,
    );

    if (input.quoted_total_cents !== undefined && input.quoted_total_cents !== null) {
      guard(
        input.quoted_total_cents === Number(pqRow.total_cents),
        "AMOUNT_MISMATCH",
        "Client quoted_total_cents does not match authoritative pricing quote.",
        409,
      );
    }
    resolvedBookVersionId = pqRow.book_version_id;
    resolvedTotalCents = Number(pqRow.total_cents);
    const quoteLines = Array.isArray(pqRow.line_items) ? pqRow.line_items : [];
    for (const cov of input.module_coverages ?? []) {
      const li =
        cov.module_code === "M01"
          ? quoteLines.find((item) => item.module_code === "M01")
          : quoteLines.find((item) => item.module_code === cov.module_code);
      if (li) {
        const unitCents =
          Number(li.quantity) === cov.coverage_qty
            ? Number(li.unit_cents)
            : Math.floor(Number(li.amount_cents) / cov.coverage_qty);
        resolvedModulePricing.set(cov.module_code, {
          unit_cents: unitCents,
          subtotal_cents: unitCents * cov.coverage_qty,
          snapshot: {
            ...(cov.pricing_snapshot ?? {}),
            pricing_quote_id: pqRow.id,
            book_version_id: pqRow.book_version_id,
            option_code: li.option_code,
            source_rule: li.source_rule,
            server_amount_cents: li.amount_cents,
          },
        });
      }
    }
  } else {
    const effectiveVer = await resolveCurrentEffectiveVersion(db);
    const catalogCtx = await loadCatalogPricingContext(db, catalog.code);
    const catalogSellable =
      catalogCtx.category_status.toUpperCase() === "ACTIVE" &&
      catalogCtx.product_type_status === "published" &&
      catalogCtx.public_sellable &&
      catalogCtx.capability_status === "ready";

    if (effectiveVer && catalogSellable) {
      const snap = effectiveVer.effective_snapshot ?? {};
      const modDefs = (snap.module_rates ?? {}) as Record<string, { default_option?: string }>;
      const calcModules = (input.module_coverages ?? [])
        .filter((cov) => cov.module_code !== "M01")
        .map((cov) => {
          const requestedOpt =
            typeof cov.pricing_snapshot?.option_code === "string" ? cov.pricing_snapshot.option_code : undefined;
          const optionCode = requestedOpt ?? modDefs[cov.module_code]?.default_option;
          return {
            module_code: cov.module_code,
            ...(optionCode ? { option_code: optionCode } : {}),
            coverage_mode: "exact_count" as const,
            coverage_qty: cov.coverage_qty,
          };
        });

      const calc = calculateUnifiedQuote(
        snap,
        catalogCtx,
        quoteRequestSchema.parse({
          service_type: input.service_type,
          product_type_code: catalog.code,
          base_qty: input.purchased_base_inspection_qty,
          org_id: orgId,
          modules: calcModules,
          quote_kind: "formal",
          allow_unpublished_catalog_in_sim: false,
          promo_codes: [],
        }),
        { callerIsStaff: false },
      );

      if (!calc.manual_quote_required) {
        if (input.quoted_total_cents !== undefined && input.quoted_total_cents !== null) {
          guard(
            input.quoted_total_cents === calc.total_cents,
            "AMOUNT_MISMATCH",
            "Client quoted_total_cents does not match server pricing calculation.",
            409,
          );
        }
        resolvedBookVersionId = effectiveVer.version_id;
        resolvedTotalCents = calc.total_cents;
        for (const cov of input.module_coverages ?? []) {
          const lineItem =
            cov.module_code === "M01"
              ? calc.line_items.find((li) => li.module_code === "M01")
              : calc.line_items.find((li) => li.module_code === cov.module_code);
          if (lineItem) {
            const unitCents =
              lineItem.quantity === cov.coverage_qty
                ? lineItem.unit_cents
                : Math.floor(lineItem.amount_cents / cov.coverage_qty);
            resolvedModulePricing.set(cov.module_code, {
              unit_cents: unitCents,
              subtotal_cents: unitCents * cov.coverage_qty,
              snapshot: {
                ...(cov.pricing_snapshot ?? {}),
                book_version_id: effectiveVer.version_id,
                option_code: lineItem.option_code,
                source_rule: lineItem.source_rule,
                server_amount_cents: lineItem.amount_cents,
              },
            });
          }
        }
      }
    }
  }

  const existingCount = firstRow(
    await db.query<{ cnt: string }>(
      `SELECT count(*)::text AS cnt FROM commerce_service_groups WHERE cart_id = $1 AND org_id = $2`,
      [cartId, orgId],
    ),
  );
  const autoLabel = `${catalog.name_en} Group ${Number(existingCount?.cnt ?? "0") + 1}`;

  const group = firstRow(
    await db.query<Record<string, unknown>>(
      `INSERT INTO commerce_service_groups (
         cart_id, org_id, service_type, group_label, catalog_product_type_id,
         history_product_id, reference_sample_id, optional_sku_ref, optional_supplier_alias,
         optional_po_ref, optional_variant_matrix, structure_answers,
         expected_inbound_qty, purchased_base_inspection_qty, is_full_batch_inbound,
         uninspected_custody_policy, sampling_strategy, sampling_plan,
         pricing_book_version_id, pricing_quote_id, quoted_total_cents
       ) VALUES (
         $1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11::jsonb, $12::jsonb,
         $13, $14, $15, $16::jsonb, $17, $18::jsonb, $19, $20, $21
       )
       RETURNING *`,
      [
        cartId,
        orgId,
        input.service_type,
        input.group_label ?? autoLabel,
        input.catalog_product_type_id,
        input.history_product_id ?? null,
        input.reference_sample_id ?? null,
        input.optional_sku_ref ?? null,
        input.optional_supplier_alias ?? null,
        input.optional_po_ref ?? null,
        JSON.stringify(input.optional_variant_matrix ?? []),
        JSON.stringify(input.structure_answers ?? {}),
        input.expected_inbound_qty,
        input.purchased_base_inspection_qty,
        isFullBatchInbound,
        JSON.stringify(input.uninspected_custody_policy ?? {}),
        input.sampling_strategy,
        JSON.stringify(input.sampling_plan ?? {}),
        resolvedBookVersionId,
        input.pricing_quote_id ?? null,
        resolvedTotalCents,
      ],
    ),
  )!;

  const insertedCoverages: Record<string, unknown>[] = [];
  for (const cov of input.module_coverages ?? []) {
    const serverMod = resolvedModulePricing.get(cov.module_code);
    const dbUnitCents = serverMod ? serverMod.unit_cents : 0;
    const dbSubtotalCents = serverMod ? serverMod.subtotal_cents : 0;
    const dbSnapshot = serverMod ? serverMod.snapshot : (cov.pricing_snapshot ?? {});
    const covRow = firstRow(
      await db.query<Record<string, unknown>>(
        `INSERT INTO commerce_group_module_coverages (
           service_group_id, org_id, module_code, coverage_qty, overlap_mode,
           unit_cents, subtotal_cents, pricing_snapshot
         ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8::jsonb)
         RETURNING *`,
        [
          String(group.id),
          orgId,
          cov.module_code,
          cov.coverage_qty,
          cov.overlap_mode,
          dbUnitCents,
          dbSubtotalCents,
          JSON.stringify(dbSnapshot),
        ],
      ),
    )!;
    insertedCoverages.push(covRow);
  }

  await db.query(
    `UPDATE commerce_carts SET revision = revision + 1, updated_at = now() WHERE id = $1 AND org_id = $2`,
    [cartId, orgId],
  );

  return { service_group: { ...group, module_coverages: insertedCoverages } };
}

export async function freezeCommerceQuoteReceivableLink(
  db: DB,
  actor: Actor,
  cartId: string,
  rawInput: z.infer<typeof freezeCartQuoteReceivableLinkSchema>,
) {
  const input = freezeCartQuoteReceivableLinkSchema.parse(rawInput);
  const orgId = organization(actor);
  await assertOrgCommerceActive(db, orgId);

  const loaded = await getCommerceCart(db, actor, cartId);
  const cart = loaded.cart;
  const serviceGroups = loaded.service_groups as Array<Record<string, any>>;
  guard(serviceGroups.length > 0, "EMPTY_CART", "Cannot freeze quote receivable link for an empty cart.", 422);

  if (input.service_group_id) {
    const ownedGroup = serviceGroups.find((g) => String(g.id) === input.service_group_id);
    guard(
      ownedGroup,
      "SERVICE_GROUP_NOT_FOUND",
      "Referenced service_group_id does not belong to this cart.",
      404,
    );
  }

  if (input.order_id) {
    const ownedOrder = firstRow(
      await db.query<{ id: string }>(`SELECT id FROM orders WHERE id = $1 AND org_id = $2`, [input.order_id, orgId]),
    );
    guard(
      ownedOrder,
      "CROSS_TENANT_FORBIDDEN",
      "Referenced order does not belong to this customer organization.",
      403,
    );
  }

  // Always verify and sum authoritative server-computed totals across all target service groups first
  const targetGroups = input.service_group_id
    ? serviceGroups.filter((g) => String(g.id) === input.service_group_id)
    : serviceGroups;
  let targetGroupSumCents = 0;
  for (const g of targetGroups) {
    const hasServerQuote =
      g.quoted_total_cents !== null &&
      g.quoted_total_cents !== undefined &&
      (g.pricing_book_version_id !== null || g.pricing_quote_id !== null);
    guard(
      hasServerQuote,
      "AUTHORITATIVE_PRICE_REQUIRED",
      "Cannot freeze receivable link without an authoritative server-computed service group quote.",
      422,
    );
    targetGroupSumCents += Number(g.quoted_total_cents);
  }

  if (input.pricing_quote_id) {
    const pqRow = firstRow(
      await db.query<{
        id: string;
        org_id: string | null;
        quote_kind: string;
        status: string;
        manual_quote_required: boolean;
        total_cents: number;
        expires_at: string | null;
      }>(
        `SELECT id, org_id, quote_kind, status, manual_quote_required, total_cents, expires_at
         FROM pricing_quotes WHERE id = $1`,
        [input.pricing_quote_id],
      ),
    );
    guard(
      pqRow && pqRow.org_id === orgId,
      "CROSS_TENANT_FORBIDDEN",
      "Referenced pricing quote does not belong to this customer organization.",
      403,
    );
    guard(
      pqRow.quote_kind !== "simulation",
      "INVALID_QUOTE_KIND",
      "Simulation pricing quotes cannot back a frozen receivable link.",
      422,
    );
    guard(
      pqRow.status === "open" || pqRow.status === "locked",
      "QUOTE_STATUS_INVALID",
      `Referenced pricing quote status '${pqRow.status}' cannot back a receivable link.`,
      409,
    );
    guard(
      !pqRow.expires_at || new Date(pqRow.expires_at).getTime() > Date.now(),
      "QUOTE_EXPIRED",
      "Referenced pricing quote has expired.",
      409,
    );
    guard(
      !pqRow.manual_quote_required,
      "MANUAL_QUOTE_REQUIRED",
      "A quote requiring manual pricing review cannot be frozen as an auto-priced receivable link.",
      422,
    );
    guard(
      Number(pqRow.total_cents) === targetGroupSumCents,
      "AMOUNT_MISMATCH",
      `Referenced pricing quote total (${pqRow.total_cents}) does not match cart target service groups (${targetGroupSumCents}).`,
      409,
    );
  }

  if (input.charge_item_id) {
    const chargeRow = firstRow(
      await db.query<{
        id: string;
        org_id: string;
        amount_cents: number;
        voided_at: string | null;
        applied_payment_id: string | null;
        inspection_quote_id: string | null;
      }>(
        `SELECT id, org_id, amount_cents, voided_at, applied_payment_id, inspection_quote_id
         FROM charge_items WHERE id = $1`,
        [input.charge_item_id],
      ),
    );
    guard(
      chargeRow && chargeRow.org_id === orgId,
      "CROSS_TENANT_FORBIDDEN",
      "Referenced charge item does not belong to this customer organization.",
      403,
    );
    guard(!chargeRow.voided_at, "CHARGE_VOIDED", "Referenced charge item has been voided.", 409);
    guard(
      !chargeRow.applied_payment_id,
      "CHARGE_ALREADY_PAID",
      "Already-paid charge items cannot be bound to a new cart receivable link.",
      409,
    );
    if (input.order_id && chargeRow.inspection_quote_id) {
      const linkedQuote = firstRow(
        await db.query<{ order_id: string }>(
          `SELECT order_id FROM inspection_quotes WHERE id = $1`,
          [chargeRow.inspection_quote_id],
        ),
      );
      guard(
        !linkedQuote || linkedQuote.order_id === input.order_id,
        "ORDER_CHARGE_MISMATCH",
        "Referenced charge item belongs to a different order than order_id.",
        409,
      );
    }
    guard(
      Number(chargeRow.amount_cents) === targetGroupSumCents,
      "AMOUNT_MISMATCH",
      `Referenced charge item amount (${chargeRow.amount_cents}) does not match cart target service groups (${targetGroupSumCents}).`,
      409,
    );
  }

  const authoritativeAmountCents = targetGroupSumCents;

  if (input.amount_cents !== undefined) {
    guard(
      input.amount_cents === authoritativeAmountCents,
      "AMOUNT_MISMATCH",
      `Submitted amount_cents (${input.amount_cents}) does not match authoritative server amount (${authoritativeAmountCents}).`,
      409,
    );
  }

  // Verify merchant instance belongs to the specified legal entity
  const merchantRow = firstRow(
    await db.query<{ id: string; legal_entity_id: string; status: string }>(
      `SELECT id, legal_entity_id, status FROM merchant_instances WHERE id = $1`,
      [input.merchant_instance_id],
    ),
  );
  guard(merchantRow, "MERCHANT_INSTANCE_NOT_FOUND", "Merchant instance not found.", 404);
  guard(
    merchantRow.legal_entity_id === input.legal_entity_id,
    "MERCHANT_LEGAL_ENTITY_MISMATCH",
    "Merchant instance does not belong to the specified legal entity.",
    422,
  );

  // Capture immutable point-in-time B2B profile snapshot so future profile edits never mutate history
  const profileRow = firstRow(
    await db.query<Record<string, unknown>>(
      `SELECT business_name, brand_or_store_name, business_country, billing_details,
              default_report_locale, default_report_locale_set, profile_version
       FROM customer_b2b_profiles WHERE org_id = $1`,
      [orgId],
    ),
  );

  const reportLocaleSet = cart.report_locale_set as CommerceLocale[];
  const primaryReportLocale = String(cart.primary_report_locale) as CommerceLocale;
  const expiresAt = new Date(Date.now() + input.expires_in_hours * 60 * 60 * 1000).toISOString();

  const frozenSnapshot = {
    frozen_at: new Date().toISOString(),
    cart_id: cartId,
    cart_revision: cart.revision,
    report_locale_set: reportLocaleSet,
    primary_report_locale: primaryReportLocale,
    legal_entity_id: input.legal_entity_id,
    merchant_instance_id: input.merchant_instance_id,
    authoritative_amount_cents: authoritativeAmountCents,
    terms_version_id: input.terms_version_id ?? null,
    storage_policy_snapshot: input.storage_policy_snapshot ?? {},
    customer_b2b_snapshot: profileRow ?? null,
    service_groups: loaded.service_groups,
  };

  const linkRow = firstRow(
    await db.query<Record<string, unknown>>(
      `INSERT INTO commerce_quote_receivable_links (
         org_id, cart_id, service_group_id, order_id, pricing_quote_id,
         charge_item_id, legal_entity_id, merchant_instance_id,
         report_locale_set, primary_report_locale, amount_cents, currency,
         frozen_snapshot, status, created_by
       ) VALUES (
         $1, $2, $3, $4, $5, $6, $7, $8, $9::text[], $10, $11, 'USD',
         $12::jsonb, 'linked', $13
       )
       RETURNING *`,
      [
        orgId,
        cartId,
        input.service_group_id ?? null,
        input.order_id ?? null,
        input.pricing_quote_id ?? null,
        input.charge_item_id ?? null,
        input.legal_entity_id,
        input.merchant_instance_id,
        reportLocaleSet,
        primaryReportLocale,
        authoritativeAmountCents,
        JSON.stringify(frozenSnapshot),
        actor.id,
      ],
    ),
  )!;

  await db.query(
    `UPDATE commerce_carts
     SET status = 'quoted',
         selected_legal_entity_id = $3,
         selected_merchant_instance_id = $4,
         terms_version_id = COALESCE($5, terms_version_id),
         storage_policy_snapshot = $6::jsonb,
         frozen_quote_snapshot = $7::jsonb,
         frozen_at = now(),
         expires_at = $8::timestamptz,
         revision = revision + 1,
         updated_at = now()
     WHERE id = $1 AND org_id = $2`,
    [
      cartId,
      orgId,
      input.legal_entity_id,
      input.merchant_instance_id,
      input.terms_version_id ?? null,
      JSON.stringify(input.storage_policy_snapshot ?? {}),
      JSON.stringify(frozenSnapshot),
      expiresAt,
    ],
  );

  await audit(db, actor, "commerce_cart.quote_receivable_linked", "commerce_cart", cartId, {
    link_id: linkRow.id,
    amount_cents: authoritativeAmountCents,
    legal_entity_id: input.legal_entity_id,
    merchant_instance_id: input.merchant_instance_id,
  });

  return { link: linkRow, expires_at: expiresAt };
}
