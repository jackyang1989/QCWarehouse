import { z } from "zod";
import type { DB } from "../db";
import { audit, event, guard, lock, one, organization, revision, uuid, type Actor } from "./common";
import { requireCustomerActive, requireStaffMfa } from "./auth";
import { computeEffectiveStaffPermissions, requireStaffPermission } from "./rbac-admin";
import { validateRegionPath } from "./regions";
import { assertCarrierQuoteBatch, sameItems } from "./dispatch";

export const FREIGHT_BILLING_MODES = [
  "actual_weight_kg",
  "volumetric_weight_kg",
  "direct_volume_cbm",
  "per_parcel_fixed",
  "manual_quote",
] as const;

export type FreightBillingMode = (typeof FREIGHT_BILLING_MODES)[number];

export const FREIGHT_PARCEL_SCOPES = ["per_parcel", "whole_shipment"] as const;
export type FreightParcelScope = (typeof FREIGHT_PARCEL_SCOPES)[number];

export const FREIGHT_RULE_SCOPES = [
  "township",
  "county",
  "prefecture",
  "province",
  "delivery_zone",
  "default",
] as const;

export type FreightRuleScope = (typeof FREIGHT_RULE_SCOPES)[number];

const MICRO = 1_000_000n;
const MICRO_CUBED = 1_000_000_000_000_000_000n;
const DIVISOR_SCALE = 1_000_000_000_000n;

/**
 * Exact decimal-string to micro-units (1e-6) parser — avoids IEEE-754 binary float drift.
 */
export function toMicroUnits(value: number | string, label: string, maxDecimals = 6): bigint {
  const raw = typeof value === "number" ? value.toString() : String(value).trim();
  guard(/^\d+(?:\.\d+)?$/.test(raw), "INVALID_NUMERIC_VALUE", `${label} must be a non-negative decimal number.`, 422);
  const [intPart, fracPart = ""] = raw.split(".");
  guard(fracPart.length <= maxDecimals, "TOO_MANY_DECIMALS", `${label} supports at most ${maxDecimals} decimal places.`, 422);
  const padded = fracPart.padEnd(6, "0");
  return BigInt(intPart) * MICRO + BigInt(padded);
}

export function microToDisplay(micro: bigint, decimals = 3): string {
  const whole = micro / MICRO;
  const frac = (micro % MICRO).toString().padStart(6, "0").slice(0, decimals);
  return decimals > 0 ? `${whole}.${frac}` : whole.toString();
}

export function ceilDivBigInt(numerator: bigint, denominator: bigint): bigint {
  guard(denominator > 0n, "INVALID_DIVISOR", "Divisor must be positive.", 422);
  if (numerator <= 0n) return 0n;
  return (numerator + denominator - 1n) / denominator;
}

/**
 * General first-unit + step pricing formula:
 * F + ceil(max(0, q - a) / b) * S
 */
export function computeTieredCnyCents(
  quantityMicro: bigint,
  firstUnitMicro: bigint,
  extraStepMicro: bigint,
  firstCents: number,
  extraCents: number,
): { total_cny_cents: number; extra_steps: number } {
  guard(firstUnitMicro > 0n && extraStepMicro > 0n, "INVALID_TIER_RULE", "First unit and extra step must be positive.", 422);
  if (quantityMicro <= firstUnitMicro) {
    return { total_cny_cents: firstCents, extra_steps: 0 };
  }
  const excess = quantityMicro - firstUnitMicro;
  const steps = Number(ceilDivBigInt(excess, extraStepMicro));
  return {
    total_cny_cents: firstCents + steps * extraCents,
    extra_steps: steps,
  };
}

/**
 * Half-up conversion from CNY fen (cents) to USD cents using exact locked micro rate.
 */
export function convertCnyCentsToUsdCents(cnyCents: number, cnyPerUsd: string | number): number {
  const rateMicro = toMicroUnits(cnyPerUsd, "cny_per_usd", 6);
  guard(rateMicro > 0n, "INVALID_FX_RATE", "FX rate must be positive.", 422);
  const num = BigInt(cnyCents) * MICRO + rateMicro / 2n;
  return Number(num / rateMicro);
}

function allocateUsdProportionally(cnyAmounts: number[], totalUsdCents: number, cnyPerUsd: string | number): number[] {
  if (cnyAmounts.length === 0) return [];
  const totalCny = cnyAmounts.reduce((sum, v) => sum + v, 0);
  if (totalCny === 0) return cnyAmounts.map(() => 0);
  const raw = cnyAmounts.map((cny, idx) => {
    const exactNum = BigInt(cny) * BigInt(totalUsdCents);
    const floorVal = Number(exactNum / BigInt(totalCny));
    const rem = exactNum % BigInt(totalCny);
    const independentUsd = convertCnyCentsToUsdCents(cny, cnyPerUsd);
    return { idx, floorVal, rem, independentUsd };
  });
  let residual = totalUsdCents - raw.reduce((s, r) => s + r.floorVal, 0);
  const ranked = [...raw].sort((a, b) => {
    if (b.rem !== a.rem) return b.rem > a.rem ? 1 : -1;
    const diffB = b.independentUsd - b.floorVal;
    const diffA = a.independentUsd - a.floorVal;
    if (diffB !== diffA) return diffB - diffA;
    return a.idx - b.idx;
  });
  const out = raw.map((r) => r.floorVal);
  for (let i = 0; i < ranked.length && residual > 0; i += 1) {
    out[ranked[i]!.idx] += 1;
    residual -= 1;
  }
  return out;
}

const decimalInput = z.union([z.number().positive(), z.string().trim().regex(/^\d+(?:\.\d{1,6})?$/)]).refine(
  (v) => Number(v) > 0,
  "Must be a positive number",
);

export const publishFreightFxSchema = z.object({
  cny_per_usd: decimalInput,
  source: z.string().trim().min(2).max(80).default("manual_treasury"),
  effective_at: z.string().datetime().optional(),
  expires_at: z.string().datetime(),
  note: z.string().trim().max(400).optional(),
});

export const createDeliveryZoneSchema = z.object({
  code: z.string().trim().regex(/^[A-Z0-9_]{2,40}$/),
  name_zh: z.string().trim().min(1).max(120),
  name_en: z.string().trim().min(1).max(120),
  priority: z.number().int().min(1).max(10000).default(100),
  description_zh: z.string().trim().max(400).optional(),
  description_en: z.string().trim().max(400).optional(),
  members: z
    .array(
      z.object({
        version_id: z.uuid().optional(),
        region_id: z.uuid(),
      }),
    )
    .min(1)
    .max(500),
});

export const freightRegionRuleInputSchema = z
  .object({
    match_scope: z.enum(FREIGHT_RULE_SCOPES),
    target_region_id: z.uuid().optional(),
    region_version_id: z.uuid().optional(),
    delivery_zone_id: z.uuid().optional(),
    rule_kind: z.enum(["rate", "blocked", "restricted_manual"]).default("rate"),
    is_explicit_exception: z.boolean().default(false),
    first_unit: decimalInput.optional(),
    extra_step: decimalInput.optional(),
    first_sell_cny_cents: z.number().int().min(0).max(50_000_000).optional(),
    extra_sell_cny_cents: z.number().int().min(0).max(50_000_000).optional(),
    first_cost_cny_cents: z.number().int().min(0).max(50_000_000).optional(),
    extra_cost_cny_cents: z.number().int().min(0).max(50_000_000).optional(),
    max_weight_kg: decimalInput.optional(),
    max_volume_cbm: decimalInput.optional(),
    reason_zh: z.string().trim().max(400).optional(),
    reason_en: z.string().trim().max(400).optional(),
    priority: z.number().int().min(1).max(10000).default(100),
  })
  .superRefine((rule, ctx) => {
    if (rule.match_scope === "default") {
      if (rule.target_region_id || rule.delivery_zone_id) {
        ctx.addIssue({ code: "custom", message: "default scope rule must not specify target_region_id or delivery_zone_id" });
      }
    } else if (rule.match_scope === "delivery_zone") {
      if (!rule.delivery_zone_id) {
        ctx.addIssue({ code: "custom", message: "delivery_zone scope rule requires delivery_zone_id" });
      }
    } else if (!rule.target_region_id) {
      ctx.addIssue({ code: "custom", message: `${rule.match_scope} scope rule requires target_region_id` });
    }
    if (rule.rule_kind === "rate") {
      if (
        rule.first_unit === undefined ||
        rule.extra_step === undefined ||
        rule.first_sell_cny_cents === undefined ||
        rule.extra_sell_cny_cents === undefined ||
        rule.first_cost_cny_cents === undefined ||
        rule.extra_cost_cny_cents === undefined
      ) {
        ctx.addIssue({
          code: "custom",
          message: "rate rule requires first_unit, extra_step, first/extra sell_cny_cents, and first/extra cost_cny_cents",
        });
      }
    }
  });

export const freightVersionDraftInputSchema = z
  .object({
    billing_mode: z.enum(FREIGHT_BILLING_MODES),
    parcel_scope: z.enum(FREIGHT_PARCEL_SCOPES).default("per_parcel"),
    volumetric_divisor: z.number().int().positive().max(100_000).optional(),
    volumetric_weight_policy: z.enum(["volumetric_only", "max_actual_or_volumetric"]).default("max_actual_or_volumetric"),
    supports_pickup: z.boolean().default(false),
    supports_self_pickup: z.boolean().default(false),
    handling_fee_sell_cny_cents: z.number().int().min(0).max(5_000_000).default(0),
    handling_fee_cost_cny_cents: z.number().int().min(0).max(5_000_000).default(0),
    min_charge_sell_cny_cents: z.number().int().min(0).max(5_000_000).default(0),
    pickup_fee_sell_cny_cents: z.number().int().min(0).max(5_000_000).default(0),
    pickup_fee_cost_cny_cents: z.number().int().min(0).max(5_000_000).default(0),
    pickup_fee_mode: z.enum(["per_parcel", "per_shipment"]).default("per_parcel"),
    self_pickup_discount_cny_cents: z.number().int().min(0).max(5_000_000).default(0),
    max_weight_kg: decimalInput.optional(),
    max_volume_cbm: decimalInput.optional(),
    max_single_edge_mm: z.number().int().positive().max(100_000).optional(),
    note_zh: z.string().trim().max(500).optional(),
    note_en: z.string().trim().max(500).optional(),
    effective_at: z.string().datetime().optional(),
    rules: z.array(freightRegionRuleInputSchema).min(1).max(500),
  })
  .superRefine((v, ctx) => {
    if (v.billing_mode === "volumetric_weight_kg" && !v.volumetric_divisor) {
      ctx.addIssue({
        code: "custom",
        path: ["volumetric_divisor"],
        message: "volumetric_divisor must be explicitly configured for volumetric_weight_kg templates",
      });
    }
  });

export const createFreightTemplateSchema = z.object({
  code: z.string().trim().regex(/^[A-Z0-9_]{2,50}$/),
  name_zh: z.string().trim().min(1).max(160),
  name_en: z.string().trim().min(1).max(160),
  carrier_code: z.string().trim().min(2).max(60),
  carrier_name_zh: z.string().trim().min(1).max(120),
  carrier_name_en: z.string().trim().min(1).max(120),
  service_tier: z.string().trim().min(2).max(60).default("standard_express"),
  public_visible: z.boolean().default(true),
  is_default: z.boolean().default(false),
  initial_version: freightVersionDraftInputSchema,
});

export const freightParcelInputSchema = z.object({
  parcel_label: z.string().trim().max(80).optional(),
  item_ids: z.array(z.uuid()).optional(),
  weight_kg: decimalInput.optional(),
  weight_g: z.number().int().positive().optional(),
  length_cm: decimalInput.optional(),
  width_cm: decimalInput.optional(),
  height_cm: decimalInput.optional(),
  volume_cbm: decimalInput.optional(),
});

export const calculateFreightInputSchema = z
  .object({
    template_id: z.uuid().optional(),
    template_version_id: z.uuid().optional(),
    address_snapshot_id: z.uuid().optional(),
    region_version_id: z.uuid().optional(),
    province_id: z.uuid().optional(),
    prefecture_id: z.uuid().optional(),
    county_id: z.uuid().optional(),
    township_id: z.uuid().optional(),
    pickup_requested: z.boolean().default(false),
    self_pickup_requested: z.boolean().default(false),
    parcels: z.array(freightParcelInputSchema).min(1).max(100),
  })
  .superRefine((input, ctx) => {
    if (input.pickup_requested && input.self_pickup_requested) {
      ctx.addIssue({
        code: "custom",
        message: "pickup_requested and self_pickup_requested cannot both be true",
      });
    }
    if (!input.address_snapshot_id && !input.township_id && !input.county_id && !input.prefecture_id && !input.province_id) {
      ctx.addIssue({
        code: "custom",
        message: "Destination address_snapshot_id or region ID path is required",
      });
    }
  });

export const formalBatchFreightQuoteSchema = calculateFreightInputSchema.safeExtend({
  revision: z.number().int().positive(),
  parcels: z
    .array(
      freightParcelInputSchema.safeExtend({
        item_ids: z.array(z.uuid()).min(1),
      }),
    )
    .min(1)
    .max(50),
});

interface RegionChainNode {
  id: string;
  version_id: string;
  stable_region_key: string;
  official_code: string;
  level: "province" | "prefecture" | "county" | "township";
  name_zh: string;
  name_en: string;
  market_scope: string;
  is_terminal_official: boolean;
}

interface FreightRuleRow {
  id: string;
  template_version_id: string;
  match_scope: FreightRuleScope;
  target_stable_region_key: string | null;
  target_region_id: string | null;
  delivery_zone_id: string | null;
  rule_kind: "rate" | "blocked" | "restricted_manual";
  is_explicit_exception: boolean;
  first_unit_micro: string | null;
  extra_step_micro: string | null;
  first_sell_cny_cents: number | null;
  extra_sell_cny_cents: number | null;
  first_cost_cny_cents: number | null;
  extra_cost_cny_cents: number | null;
  max_weight_kg_micro: string | null;
  max_volume_cbm_micro: string | null;
  reason_zh: string | null;
  reason_en: string | null;
  priority: number;
}

async function persistDraftVersionRules(
  db: DB,
  templateVersionId: string,
  rules: z.infer<typeof freightRegionRuleInputSchema>[],
) {
  const seenTargets = new Set<string>();
  for (const r of rules) {
    let targetStableKey: string | null = null;
    let targetRegionId: string | null = null;
    if (r.match_scope === "township" || r.match_scope === "county" || r.match_scope === "prefecture" || r.match_scope === "province") {
      const regionRow = await one<{
        id: string;
        level: string;
        stable_region_key: string;
        status: string;
      }>(
        db,
        `select id, level, stable_region_key, status from regions where id = $1`,
        [r.target_region_id],
      );
      guard(regionRow.status === "active", "INVALID_REGION_RULE", "Region rule target must be active.", 422);
      guard(
        regionRow.level === r.match_scope,
        "REGION_LEVEL_MISMATCH",
        `Rule scope '${r.match_scope}' does not match region level '${regionRow.level}'.`,
        422,
      );
      targetStableKey = regionRow.stable_region_key;
      targetRegionId = regionRow.id;
    }

    const dedupeKey =
      r.match_scope === "default"
        ? `default:${r.rule_kind}`
        : r.match_scope === "delivery_zone"
          ? `zone:${r.delivery_zone_id}:${r.rule_kind}`
          : `${r.match_scope}:${targetStableKey}:${r.rule_kind}`;
    guard(!seenTargets.has(dedupeKey), "DUPLICATE_FREIGHT_RULE", `Duplicate rule for target '${dedupeKey}'.`, 409);
    seenTargets.add(dedupeKey);

    if (r.delivery_zone_id) {
      await one(db, `select id from freight_delivery_zones where id = $1 and status = 'active'`, [r.delivery_zone_id]);
    }

    await db.query(
      `insert into freight_rate_region_rules(
        id, template_version_id, match_scope, target_stable_region_key, target_region_id, delivery_zone_id,
        rule_kind, is_explicit_exception, first_unit_micro, extra_step_micro,
        first_sell_cny_cents, extra_sell_cny_cents, first_cost_cny_cents, extra_cost_cny_cents,
        max_weight_kg_micro, max_volume_cbm_micro, reason_zh, reason_en, priority
      ) values($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19)`,
      [
        uuid(),
        templateVersionId,
        r.match_scope,
        targetStableKey,
        targetRegionId,
        r.delivery_zone_id ?? null,
        r.rule_kind,
        r.is_explicit_exception,
        r.first_unit !== undefined ? toMicroUnits(r.first_unit, "first_unit").toString() : null,
        r.extra_step !== undefined ? toMicroUnits(r.extra_step, "extra_step").toString() : null,
        r.first_sell_cny_cents ?? null,
        r.extra_sell_cny_cents ?? null,
        r.first_cost_cny_cents ?? null,
        r.extra_cost_cny_cents ?? null,
        r.max_weight_kg !== undefined ? toMicroUnits(r.max_weight_kg, "max_weight_kg").toString() : null,
        r.max_volume_cbm !== undefined ? toMicroUnits(r.max_volume_cbm, "max_volume_cbm").toString() : null,
        r.reason_zh ?? null,
        r.reason_en ?? null,
        r.priority,
      ],
    );
  }
}

export async function publishFreightFxRate(
  db: DB,
  actor: Actor,
  input: z.infer<typeof publishFreightFxSchema>,
  sessionHash: string,
) {
  await requireStaffPermission(db, actor, "freight.fx_manage");
  await requireStaffMfa(db, actor, sessionHash, 15);
  await lock(db, "freight:fx:CNY_USD");
  const rateMicro = toMicroUnits(input.cny_per_usd, "cny_per_usd", 6);
  guard(rateMicro > 0n, "INVALID_FX_RATE", "cny_per_usd must be positive.", 422);
  const effAt = input.effective_at ? new Date(input.effective_at) : new Date();
  const expAt = new Date(input.expires_at);
  guard(expAt.getTime() > effAt.getTime(), "INVALID_FX_EXPIRY", "FX expires_at must be strictly after effective_at.", 422);
  guard(expAt.getTime() > Date.now(), "FX_ALREADY_EXPIRED", "Published FX rate expires_at must be in the future.", 422);

  await db.query(
    `update freight_fx_rates set status = 'archived' where pair = 'CNY_USD' and status = 'active'`,
  );
  const id = uuid();
  const created = await one(
    db,
    `insert into freight_fx_rates(
      id, pair, cny_per_usd, source, effective_at, expires_at, status, note, created_by, published_by, published_at
    ) values($1,'CNY_USD',$2::numeric,$3,$4,$5,'active',$6,$7,$7,now())
    returning id, pair, cny_per_usd::text, source, effective_at, expires_at, status, note, published_at`,
    [id, microToDisplay(rateMicro, 6), input.source, effAt.toISOString(), expAt.toISOString(), input.note ?? null, actor.id],
  );
  await audit(db, actor, "publish_freight_fx_rate", "freight_fx_rates", id, {
    pair: "CNY_USD",
    cny_per_usd: created.cny_per_usd,
    source: input.source,
    expires_at: expAt.toISOString(),
  });
  return created;
}

export async function createFreightDeliveryZone(
  db: DB,
  actor: Actor,
  input: z.infer<typeof createDeliveryZoneSchema>,
  sessionHash: string,
) {
  await requireStaffPermission(db, actor, "freight.manage_draft");
  await requireStaffMfa(db, actor, sessionHash, 15);
  await lock(db, "freight:zones");
  const zoneId = uuid();
  const zone = await one(
    db,
    `insert into freight_delivery_zones(id, code, name_zh, name_en, priority, description_zh, description_en, status, created_by, updated_by)
     values($1,$2,$3,$4,$5,$6,$7,'active',$8,$8)
     returning id, code, name_zh, name_en, priority, status`,
    [zoneId, input.code, input.name_zh, input.name_en, input.priority, input.description_zh ?? null, input.description_en ?? null, actor.id],
  );

  const insertedKeys = new Set<string>();
  const members: Array<{ stable_region_key: string; admin_level: string; region_name_zh: string }> = [];
  for (const m of input.members) {
    const r = await one<{
      id: string;
      version_id: string;
      stable_region_key: string;
      level: "province" | "prefecture" | "county" | "township";
      name_zh: string;
      status: string;
    }>(db, `select id, version_id, stable_region_key, level, name_zh, status from regions where id = $1`, [m.region_id]);
    guard(r.status === "active", "INVALID_REGION_MEMBER", "Zone member region must be active.", 422);
    if (insertedKeys.has(r.stable_region_key)) continue;
    insertedKeys.add(r.stable_region_key);
    await db.query(
      `insert into freight_delivery_zone_members(
        id, zone_id, region_dataset_version_id, region_id, stable_region_key, admin_level, region_name_zh, created_by
      ) values($1,$2,$3,$4,$5,$6,$7,$8)`,
      [uuid(), zoneId, r.version_id, r.id, r.stable_region_key, r.level, r.name_zh, actor.id],
    );
    members.push({ stable_region_key: r.stable_region_key, admin_level: r.level, region_name_zh: r.name_zh });
  }
  await audit(db, actor, "create_freight_delivery_zone", "freight_delivery_zones", zoneId, {
    code: input.code,
    member_count: members.length,
  });
  return { ...zone, members };
}

export async function createFreightTemplateWithDraft(
  db: DB,
  actor: Actor,
  input: z.infer<typeof createFreightTemplateSchema>,
  sessionHash: string,
) {
  await requireStaffPermission(db, actor, "freight.manage_draft");
  await requireStaffMfa(db, actor, sessionHash, 15);
  await lock(db, "freight:templates");
  const v = input.initial_version;
  const tplId = uuid();
  const verId = uuid();

  const tpl = await one(
    db,
    `insert into freight_rate_templates(
      id, code, name_zh, name_en, carrier_code, carrier_name_zh, carrier_name_en, service_tier,
      billing_mode, parcel_scope, volumetric_divisor, volumetric_weight_policy,
      supports_pickup, supports_self_pickup, public_visible, is_default, status, created_by, updated_by
    ) values($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,false,'active',$16,$16)
    returning id, code, name_zh, name_en, carrier_code, billing_mode, parcel_scope, volumetric_divisor, supports_pickup, supports_self_pickup, public_visible, is_default`,
    [
      tplId,
      input.code,
      input.name_zh,
      input.name_en,
      input.carrier_code,
      input.carrier_name_zh,
      input.carrier_name_en,
      input.service_tier,
      v.billing_mode,
      v.parcel_scope,
      v.volumetric_divisor ?? null,
      v.volumetric_weight_policy,
      v.supports_pickup,
      v.supports_self_pickup,
      input.public_visible,
      actor.id,
    ],
  );

  const ver = await one(
    db,
    `insert into freight_rate_template_versions(
      id, template_id, version, status, billing_mode, parcel_scope, volumetric_divisor, volumetric_weight_policy,
      supports_pickup, supports_self_pickup, promote_to_default_on_publish, handling_fee_sell_cny_cents, handling_fee_cost_cny_cents,
      min_charge_sell_cny_cents, pickup_fee_sell_cny_cents, pickup_fee_cost_cny_cents, pickup_fee_mode,
      self_pickup_discount_cny_cents, max_weight_kg_micro, max_volume_cbm_micro, max_single_edge_mm,
      note_zh, note_en, effective_at, created_by
    ) values($1,$2,1,'draft',$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22,$23)
    returning id, template_id, version, status, billing_mode, parcel_scope, volumetric_divisor, supports_pickup, supports_self_pickup, promote_to_default_on_publish`,
    [
      verId,
      tplId,
      v.billing_mode,
      v.parcel_scope,
      v.volumetric_divisor ?? null,
      v.volumetric_weight_policy,
      v.supports_pickup,
      v.supports_self_pickup,
      input.is_default,
      v.handling_fee_sell_cny_cents,
      v.handling_fee_cost_cny_cents,
      v.min_charge_sell_cny_cents,
      v.pickup_fee_sell_cny_cents,
      v.pickup_fee_cost_cny_cents,
      v.pickup_fee_mode,
      v.self_pickup_discount_cny_cents,
      v.max_weight_kg !== undefined ? toMicroUnits(v.max_weight_kg, "max_weight_kg").toString() : null,
      v.max_volume_cbm !== undefined ? toMicroUnits(v.max_volume_cbm, "max_volume_cbm").toString() : null,
      v.max_single_edge_mm ?? null,
      v.note_zh ?? null,
      v.note_en ?? null,
      v.effective_at ?? null,
      actor.id,
    ],
  );

  await persistDraftVersionRules(db, verId, v.rules);
  await audit(db, actor, "create_freight_template", "freight_rate_templates", tplId, {
    code: input.code,
    version_id: verId,
    billing_mode: v.billing_mode,
    rule_count: v.rules.length,
  });
  return { template: tpl, draft_version: ver };
}

export async function createFreightVersionDraft(
  db: DB,
  actor: Actor,
  templateId: string,
  input: z.infer<typeof freightVersionDraftInputSchema>,
  sessionHash: string,
) {
  await requireStaffPermission(db, actor, "freight.manage_draft");
  await requireStaffMfa(db, actor, sessionHash, 15);
  await lock(db, `freight:template:${templateId}`);
  await one(db, `select id from freight_rate_templates where id = $1 and status = 'active'`, [templateId]);
  const nextVer = (
    await one<{ n: number }>(
      db,
      `select coalesce(max(version), 0)::int + 1 as n from freight_rate_template_versions where template_id = $1`,
      [templateId],
    )
  ).n;
  const verId = uuid();
  const ver = await one(
    db,
    `insert into freight_rate_template_versions(
      id, template_id, version, status, billing_mode, parcel_scope, volumetric_divisor, volumetric_weight_policy,
      supports_pickup, supports_self_pickup, handling_fee_sell_cny_cents, handling_fee_cost_cny_cents,
      min_charge_sell_cny_cents, pickup_fee_sell_cny_cents, pickup_fee_cost_cny_cents, pickup_fee_mode,
      self_pickup_discount_cny_cents, max_weight_kg_micro, max_volume_cbm_micro, max_single_edge_mm,
      note_zh, note_en, effective_at, created_by
    ) values($1,$2,$3,'draft',$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22,$23)
    returning id, template_id, version, status, billing_mode, parcel_scope, volumetric_divisor, supports_pickup, supports_self_pickup`,
    [
      verId,
      templateId,
      nextVer,
      input.billing_mode,
      input.parcel_scope,
      input.volumetric_divisor ?? null,
      input.volumetric_weight_policy,
      input.supports_pickup,
      input.supports_self_pickup,
      input.handling_fee_sell_cny_cents,
      input.handling_fee_cost_cny_cents,
      input.min_charge_sell_cny_cents,
      input.pickup_fee_sell_cny_cents,
      input.pickup_fee_cost_cny_cents,
      input.pickup_fee_mode,
      input.self_pickup_discount_cny_cents,
      input.max_weight_kg !== undefined ? toMicroUnits(input.max_weight_kg, "max_weight_kg").toString() : null,
      input.max_volume_cbm !== undefined ? toMicroUnits(input.max_volume_cbm, "max_volume_cbm").toString() : null,
      input.max_single_edge_mm ?? null,
      input.note_zh ?? null,
      input.note_en ?? null,
      input.effective_at ?? null,
      actor.id,
    ],
  );
  await persistDraftVersionRules(db, verId, input.rules);
  await audit(db, actor, "create_freight_version_draft", "freight_rate_template_versions", verId, {
    template_id: templateId,
    version: nextVer,
    rule_count: input.rules.length,
  });
  return ver;
}

export async function submitFreightVersionDraft(
  db: DB,
  actor: Actor,
  versionId: string,
  sessionHash: string,
) {
  await requireStaffPermission(db, actor, "freight.manage_draft");
  await requireStaffMfa(db, actor, sessionHash, 15);
  const ver = await one<{ id: string; template_id: string; status: string }>(
    db,
    `select id, template_id, status from freight_rate_template_versions where id = $1 for update`,
    [versionId],
  );
  guard(ver.status === "draft", "NOT_DRAFT_VERSION", "Only draft freight versions can be submitted.", 409);
  const updated = await one(
    db,
    `update freight_rate_template_versions set submitted_by = $2, updated_at = now() where id = $1 returning id, status, submitted_by`,
    [versionId, actor.id],
  );
  await audit(db, actor, "submit_freight_version_draft", "freight_rate_template_versions", versionId);
  return updated;
}

export async function publishFreightVersion(
  db: DB,
  actor: Actor,
  versionId: string,
  sessionHash: string,
) {
  await requireStaffPermission(db, actor, "freight.publish");
  await requireStaffMfa(db, actor, sessionHash, 15);
  const ver = await one<{
    id: string;
    template_id: string;
    version: number;
    status: string;
    billing_mode: FreightBillingMode;
    parcel_scope: FreightParcelScope;
    volumetric_divisor: number | null;
    volumetric_weight_policy: "volumetric_only" | "max_actual_or_volumetric";
    supports_pickup: boolean;
    supports_self_pickup: boolean;
    promote_to_default_on_publish: boolean;
    created_by: string;
    submitted_by: string | null;
  }>(
    db,
    `select * from freight_rate_template_versions where id = $1 for update`,
    [versionId],
  );
  guard(ver.status === "draft", "NOT_DRAFT_VERSION", "Only draft freight versions can be published.", 409);
  guard(
    ver.created_by !== actor.id && ver.submitted_by !== actor.id,
    "SOD_VIOLATION",
    "Dual-control SoD requires a reviewer/approver distinct from both the draft creator and submitter.",
    403,
  );

  // Detect ambiguous zone conflicts on active zone memberships before publishing
  const zoneRules = (
    await db.query<{
      rule_id: string;
      delivery_zone_id: string;
      rule_kind: string;
      zone_priority: number;
      stable_region_key: string;
      admin_level: string;
    }>(
      `select r.id as rule_id, r.delivery_zone_id, r.rule_kind, z.priority as zone_priority,
              m.stable_region_key, m.admin_level
       from freight_rate_region_rules r
       join freight_delivery_zones z on z.id = r.delivery_zone_id
       join freight_delivery_zone_members m on m.zone_id = z.id
       where r.template_version_id = $1 and r.match_scope = 'delivery_zone'`,
      [versionId],
    )
  ).rows;
  const byKeyLevelPriority = new Map<string, string>();
  for (const zr of zoneRules) {
    const k = `${zr.stable_region_key}:${zr.admin_level}:${zr.zone_priority}:${zr.rule_kind}`;
    const existingZone = byKeyLevelPriority.get(k);
    guard(
      !existingZone || existingZone === zr.delivery_zone_id,
      "FREIGHT_ZONE_CONFLICT",
      `Overlapping delivery zone rules share the same region key '${zr.stable_region_key}' and equal priority ${zr.zone_priority}.`,
      409,
    );
    byKeyLevelPriority.set(k, zr.delivery_zone_id);
  }

  await db.query(
    `update freight_rate_template_versions set status = 'archived', updated_at = now()
     where template_id = $1 and status = 'published' and id <> $2`,
    [ver.template_id, versionId],
  );
  const published = await one(
    db,
    `update freight_rate_template_versions
     set status = 'published', effective_at = coalesce(effective_at, now()), published_by = $2, published_at = now(), updated_at = now()
     where id = $1
     returning id, template_id, version, status, billing_mode, parcel_scope, volumetric_divisor, supports_pickup, supports_self_pickup, effective_at, published_at`,
    [versionId, actor.id],
  );
  if (ver.promote_to_default_on_publish) {
    await db.query(`update freight_rate_templates set is_default = false where is_default = true and id <> $1`, [ver.template_id]);
  }
  await db.query(
    `update freight_rate_templates
     set billing_mode = $2, parcel_scope = $3, volumetric_divisor = $4, volumetric_weight_policy = $5,
         supports_pickup = $6, supports_self_pickup = $7,
         is_default = case when $8::boolean then true else is_default end,
         updated_by = $9, updated_at = now()
     where id = $1`,
    [
      ver.template_id,
      ver.billing_mode,
      ver.parcel_scope,
      ver.volumetric_divisor,
      ver.volumetric_weight_policy,
      ver.supports_pickup,
      ver.supports_self_pickup,
      ver.promote_to_default_on_publish,
      actor.id,
    ],
  );
  await audit(db, actor, "publish_freight_version", "freight_rate_template_versions", versionId, {
    template_id: ver.template_id,
    version: ver.version,
  });
  return published;
}

async function resolveRegionRulesForDestination(
  db: Pick<DB, "query">,
  templateVersionId: string,
  chain: RegionChainNode[],
): Promise<
  | {
      outcome: "matched";
      rule: FreightRuleRow;
      matched_scope: FreightRuleScope;
      matched_zone_code?: string;
    }
  | {
      outcome: "blocked" | "restricted_manual";
      rule: FreightRuleRow;
      matched_scope: FreightRuleScope;
      matched_zone_code?: string;
    }
  | {
      outcome: "not_found";
    }
> {
  const allRules = (
    await db.query<FreightRuleRow>(
      `select * from freight_rate_region_rules where template_version_id = $1`,
      [templateVersionId],
    )
  ).rows;
  const byLevelNode = new Map<RegionChainNode["level"], RegionChainNode>();
  for (const node of chain) {
    byLevelNode.set(node.level, node);
  }
  const chainKeys = chain.map((c) => c.stable_region_key);
  const zoneRuleIds = allRules.filter((r) => r.match_scope === "delivery_zone" && r.delivery_zone_id).map((r) => r.delivery_zone_id!);
  const zoneMatches =
    zoneRuleIds.length > 0 && chainKeys.length > 0
      ? (
          await db.query<{
            zone_id: string;
            zone_code: string;
            zone_priority: number;
            stable_region_key: string;
            admin_level: RegionChainNode["level"];
          }>(
            `select z.id as zone_id, z.code as zone_code, z.priority as zone_priority, m.stable_region_key, m.admin_level
             from freight_delivery_zones z
             join freight_delivery_zone_members m on m.zone_id = z.id
             where z.status = 'active' and z.id = any($1::uuid[]) and m.stable_region_key = any($2::text[])`,
            [zoneRuleIds, chainKeys],
          )
        ).rows
      : [];

  const levelOrder: Record<RegionChainNode["level"], number> = {
    township: 1,
    county: 2,
    prefecture: 3,
    province: 4,
  };
  const orderedZoneRules = allRules
    .filter((r) => r.match_scope === "delivery_zone" && r.delivery_zone_id)
    .flatMap((r) => {
      const m = zoneMatches
        .filter((zm) => zm.zone_id === r.delivery_zone_id)
        .sort((a, b) => levelOrder[a.admin_level] - levelOrder[b.admin_level])[0];
      return m ? [{ rule: r, match: m }] : [];
    })
    .sort((a, b) => {
      const lvlDiff = levelOrder[a.match.admin_level] - levelOrder[b.match.admin_level];
      if (lvlDiff !== 0) return lvlDiff;
      if (a.match.zone_priority !== b.match.zone_priority) return a.match.zone_priority - b.match.zone_priority;
      return a.rule.priority - b.rule.priority;
    });

  // Check conflicting top zone candidates with identical level + priority + rule_kind when no direct level rule overrides
  const candidateRank: Array<{ scope: FreightRuleScope; rule: FreightRuleRow; zoneCode?: string; rank: number }> = [];
  const pushDirect = (lvl: RegionChainNode["level"], rank: number) => {
    const node = byLevelNode.get(lvl);
    if (!node) return;
    for (const r of allRules) {
      if (r.match_scope === lvl && r.target_stable_region_key === node.stable_region_key) {
        candidateRank.push({ scope: lvl, rule: r, rank });
      }
    }
  };
  pushDirect("township", 1);
  pushDirect("county", 2);
  pushDirect("prefecture", 3);
  pushDirect("province", 4);
  if (orderedZoneRules.length >= 2) {
    const first = orderedZoneRules[0]!;
    const second = orderedZoneRules[1]!;
    if (
      first.match.admin_level === second.match.admin_level &&
      first.match.zone_priority === second.match.zone_priority &&
      first.rule.rule_kind === second.rule.rule_kind &&
      !candidateRank.some((c) => c.rank <= 4)
    ) {
      guard(
        false,
        "FREIGHT_ZONE_CONFLICT",
        `Ambiguous delivery zone match between '${first.match.zone_code}' and '${second.match.zone_code}'.`,
        409,
      );
    }
  }
  for (const zr of orderedZoneRules) {
    candidateRank.push({ scope: "delivery_zone", rule: zr.rule, zoneCode: zr.match.zone_code, rank: 5 });
  }
  for (const r of allRules) {
    if (r.match_scope === "default") {
      candidateRank.push({ scope: "default", rule: r, rank: 6 });
    }
  }

  // Evaluate block / restricted_manual rules with explicit-exception precedence (§61):
  // A narrower 'rate' rule overrides a broader 'blocked'/'restricted_manual' rule ONLY IF is_explicit_exception = true.
  const restricted = candidateRank.filter((c) => c.rule.rule_kind === "blocked" || c.rule.rule_kind === "restricted_manual");
  const rateCandidates = candidateRank.filter((c) => c.rule.rule_kind === "rate");
  if (restricted.length > 0) {
    const strictestBlock = restricted.sort((a, b) => a.rank - b.rank)[0]!;
    const narrowerException = rateCandidates
      .filter((r) => r.rank < strictestBlock.rank && r.rule.is_explicit_exception)
      .sort((a, b) => a.rank - b.rank)[0];
    if (!narrowerException) {
      return {
        outcome: strictestBlock.rule.rule_kind as "blocked" | "restricted_manual",
        rule: strictestBlock.rule,
        matched_scope: strictestBlock.scope,
        matched_zone_code: strictestBlock.zoneCode,
      };
    }
    return {
      outcome: "matched",
      rule: narrowerException.rule,
      matched_scope: narrowerException.scope,
      matched_zone_code: narrowerException.zoneCode,
    };
  }

  const winningRate = rateCandidates.sort((a, b) => a.rank - b.rank || a.rule.priority - b.rule.priority)[0];
  if (!winningRate) {
    return { outcome: "not_found" };
  }
  return {
    outcome: "matched",
    rule: winningRate.rule,
    matched_scope: winningRate.scope,
    matched_zone_code: winningRate.zoneCode,
  };
}

const SENSITIVE_FREIGHT_COST_KEYS = new Set([
  "cost_cny_cents",
  "cost_usd_cents",
  "gross_margin_cny_cents",
  "gross_margin_usd_cents",
  "handling_fee_cost_cny_cents",
  "pickup_fee_cost_cny_cents",
  "first_cost_cny_cents",
  "extra_cost_cny_cents",
]);

export function stripSensitiveFreightCostFields<T extends Record<string, unknown>>(obj: T, includeCost: boolean): T {
  if (includeCost) return obj;
  const scrub = (val: unknown): unknown => {
    if (Array.isArray(val)) return val.map(scrub);
    if (!val || typeof val !== "object" || val instanceof Date) return val;
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(val)) {
      if (SENSITIVE_FREIGHT_COST_KEYS.has(k)) continue;
      out[k] = scrub(v);
    }
    return out;
  };
  return scrub(obj) as T;
}

export async function runFreightQuoteEngine(
  db: DB,
  opts: {
    quote_kind: "public_preview" | "staff_preview" | "customer_estimate" | "formal_dispatch";
    actor: Actor | null;
    org_id: string | null;
    include_cost: boolean;
    dispatch_batch_id?: string;
  },
  input: z.infer<typeof calculateFreightInputSchema>,
) {
  // A template capability is an internal pricing input, not proof of a
  // warehouse's current policy or a customer's accepted appointment.
  if(opts.quote_kind!=="staff_preview")guard(!input.pickup_requested && !input.self_pickup_requested,
    "DISPATCH_CHANNEL_DISABLED","Customer-arranged pickup requires an eligible warehouse and an appointment, not a carrier estimate.",409);

  // 1. Resolve template version
  let versionRow:
    | {
        id: string;
        template_id: string;
        version: number;
        status: string;
        billing_mode: FreightBillingMode;
        parcel_scope: FreightParcelScope;
        volumetric_divisor: number | null;
        volumetric_weight_policy: "volumetric_only" | "max_actual_or_volumetric";
        supports_pickup: boolean;
        supports_self_pickup: boolean;
        handling_fee_sell_cny_cents: number;
        handling_fee_cost_cny_cents: number;
        min_charge_sell_cny_cents: number;
        pickup_fee_sell_cny_cents: number;
        pickup_fee_cost_cny_cents: number;
        pickup_fee_mode: "per_parcel" | "per_shipment";
        self_pickup_discount_cny_cents: number;
        max_weight_kg_micro: string | null;
        max_volume_cbm_micro: string | null;
        max_single_edge_mm: number | null;
        template_code: string;
        template_name_zh: string;
        template_name_en: string;
        carrier_code: string;
        carrier_name_zh: string;
        carrier_name_en: string;
        public_visible: boolean;
      }
    | undefined;

  if (input.template_version_id) {
    versionRow = (
      await db.query(
        `select v.*, t.code as template_code, t.name_zh as template_name_zh, t.name_en as template_name_en,
                t.carrier_code, t.carrier_name_zh, t.carrier_name_en, t.public_visible
         from freight_rate_template_versions v
         join freight_rate_templates t on t.id = v.template_id
         where v.id = $1 and ${EFFECTIVE_FREIGHT_VERSION_SQL} and t.status = 'active'`,
        [input.template_version_id],
      )
    ).rows[0];
  } else {
    const filterSql = input.template_id ? `t.id = $1` : `t.is_default = true`;
    const filterParams = input.template_id ? [input.template_id] : [];
    versionRow = (
      await db.query(
        `select v.*, t.code as template_code, t.name_zh as template_name_zh, t.name_en as template_name_en,
                t.carrier_code, t.carrier_name_zh, t.carrier_name_en, t.public_visible
         from freight_rate_template_versions v
         join freight_rate_templates t on t.id = v.template_id
         where ${filterSql} and ${EFFECTIVE_FREIGHT_VERSION_SQL} and t.status = 'active'
         order by v.version desc limit 1`,
        filterParams,
      )
    ).rows[0];
  }

  guard(versionRow, "FREIGHT_TEMPLATE_NOT_FOUND", "No active published freight rate template version found.", 404);
  if (opts.quote_kind === "public_preview") {
    guard(versionRow.public_visible, "FREIGHT_TEMPLATE_PRIVATE", "Template is not enabled for public preview.", 403);
  }

  // Independent pickup/self-pickup switch guards (§62.2)
  if (input.pickup_requested) {
    guard(versionRow.supports_pickup, "FREIGHT_PICKUP_UNSUPPORTED", "Pickup service is not enabled on this freight template.", 422);
  }
  if (input.self_pickup_requested) {
    guard(
      versionRow.supports_self_pickup,
      "FREIGHT_SELF_PICKUP_UNSUPPORTED",
      "Self-pickup discount is not enabled on this freight template.",
      422,
    );
  }

  // 2. Resolve destination region chain (via address_snapshot_id or region path)
  let regionInput: {
    version_id?: string;
    province_id?: string;
    prefecture_id?: string;
    county_id?: string;
    township_id?: string;
  };
  let resolvedAddressSnapshotId: string | null = input.address_snapshot_id ?? null;
  if (input.address_snapshot_id) {
    guard(
      opts.quote_kind !== "public_preview",
      "FORBIDDEN",
      "address_snapshot_id cannot be used on unauthenticated public preview.",
      403,
    );
    const snap = await one<{
      id: string;
      org_id: string | null;
      region_dataset_version_id: string | null;
      province_region_id: string | null;
      prefecture_region_id: string | null;
      county_region_id: string | null;
      township_region_id: string | null;
      domestic_deliverable: boolean;
      market_scope: string;
    }>(
      db,
      `select id, org_id, region_dataset_version_id, province_region_id, prefecture_region_id,
              county_region_id, township_region_id, domestic_deliverable, market_scope
       from address_snapshots where id = $1`,
      [input.address_snapshot_id],
    );
    if (opts.quote_kind !== "staff_preview") {
      guard(
        Boolean(opts.org_id && snap.org_id && snap.org_id === opts.org_id),
        "FORBIDDEN",
        "Address snapshot does not belong to the active customer organization.",
        403,
      );
    }
    guard(
      snap.market_scope === "cn_mainland" && snap.domestic_deliverable,
      "FREIGHT_REGION_RESTRICTED",
      "Non-mainland or undeliverable address requires manual freight quoting.",
      422,
    );
    regionInput = {
      version_id: snap.region_dataset_version_id ?? undefined,
      province_id: snap.province_region_id ?? undefined,
      prefecture_id: snap.prefecture_region_id ?? undefined,
      county_id: snap.county_region_id ?? undefined,
      township_id: snap.township_region_id ?? undefined,
    };
  } else {
    regionInput = {
      version_id: input.region_version_id,
      province_id: input.province_id,
      prefecture_id: input.prefecture_id,
      county_id: input.county_id,
      township_id: input.township_id,
    };
  }

  const validated = await validateRegionPath(db, regionInput);
  const chain = [validated.province, validated.prefecture, validated.county, validated.township].filter(
    (n): n is NonNullable<typeof n> => Boolean(n),
  ) as RegionChainNode[];

  // Manual quote billing mode NEVER falls back to $0
  guard(
    versionRow.billing_mode !== "manual_quote",
    "FREIGHT_MANUAL_QUOTE_REQUIRED",
    "This template requires an explicit manual freight quote from staff.",
    422,
  );

  // Evaluate region rule hierarchy before failing incomplete province so explicit province blocks still give clear block semantics
  const ruleMatch = await resolveRegionRulesForDestination(db, versionRow.id, chain);
  if (ruleMatch.outcome === "blocked" || ruleMatch.outcome === "restricted_manual") {
    guard(
      false,
      ruleMatch.outcome === "blocked" ? "FREIGHT_REGION_BLOCKED" : "FREIGHT_MANUAL_QUOTE_REQUIRED",
      ruleMatch.rule.reason_en || ruleMatch.rule.reason_zh || "Destination region is blocked or restricted to manual freight quoting.",
      422,
    );
  }
  guard(
    validated.domestic_auto_quote_eligible,
    "FREIGHT_INCOMPLETE_REGION",
    "Province-only or non-terminal prefecture selection cannot produce an automatic dispatch freight quote; select city/county/district.",
    422,
  );
  guard(
    ruleMatch.outcome === "matched",
    "FREIGHT_RULE_NOT_FOUND",
    "No applicable freight pricing rule found for destination region.",
    422,
  );

  const rule = ruleMatch.rule;
  guard(
    rule.first_unit_micro &&
      rule.extra_step_micro &&
      rule.first_sell_cny_cents !== null &&
      rule.extra_sell_cny_cents !== null &&
      rule.first_cost_cny_cents !== null &&
      rule.extra_cost_cny_cents !== null,
    "FREIGHT_RULE_INCOMPLETE",
    "Matched freight rule is missing tier pricing parameters.",
    422,
  );

  // 3. Require non-expired active CNY->USD FX rate
  const fxRow = (
    await db.query<{ id: string; cny_per_usd: string; source: string; effective_at: Date; expires_at: Date }>(
      `select id, cny_per_usd::text, source, effective_at, expires_at
       from freight_fx_rates
       where pair = 'CNY_USD' and status = 'active' and effective_at <= now() and expires_at > now()
       limit 1`,
    )
  ).rows[0];
  guard(fxRow, "FREIGHT_FX_UNAVAILABLE", "No active non-expired CNY_USD exchange rate is available.", 422);

  // 4. Parse & validate parcels (fail closed on missing dimensions or over-limit, NEVER $0)
  const effectiveMaxWeightMicro =
    rule.max_weight_kg_micro ?? versionRow.max_weight_kg_micro
      ? BigInt((rule.max_weight_kg_micro ?? versionRow.max_weight_kg_micro)!)
      : null;
  const effectiveMaxVolumeMicro =
    rule.max_volume_cbm_micro ?? versionRow.max_volume_cbm_micro
      ? BigInt((rule.max_volume_cbm_micro ?? versionRow.max_volume_cbm_micro)!)
      : null;
  const effectiveMaxEdgeMm = versionRow.max_single_edge_mm;

  const parsedParcels = input.parcels.map((p, idx) => {
    const actualWeightMicro =
      p.weight_kg !== undefined
        ? toMicroUnits(p.weight_kg, `parcels[${idx}].weight_kg`)
        : p.weight_g !== undefined
          ? BigInt(p.weight_g) * 1000n
          : null;

    const hasDims = p.length_cm !== undefined || p.width_cm !== undefined || p.height_cm !== undefined;
    const fullDims = p.length_cm !== undefined && p.width_cm !== undefined && p.height_cm !== undefined;
    guard(!hasDims || fullDims, "FREIGHT_MISSING_DIMENSIONS", "length_cm, width_cm, and height_cm must all be provided together.", 422);

    let lMicro = 0n;
    let wMicro = 0n;
    let hMicro = 0n;
    let dimVolumeMicroCbm: bigint | null = null;
    if (fullDims) {
      lMicro = toMicroUnits(p.length_cm!, `parcels[${idx}].length_cm`);
      wMicro = toMicroUnits(p.width_cm!, `parcels[${idx}].width_cm`);
      hMicro = toMicroUnits(p.height_cm!, `parcels[${idx}].height_cm`);
      if (effectiveMaxEdgeMm !== null) {
        const maxEdgeMicroCm = BigInt(effectiveMaxEdgeMm) * 100_000n; // 1 mm = 0.1 cm = 100_000 micro-cm
        guard(
          lMicro <= maxEdgeMicroCm && wMicro <= maxEdgeMicroCm && hMicro <= maxEdgeMicroCm,
          "FREIGHT_PARCEL_OVER_LIMIT",
          `Parcel ${idx + 1} edge length exceeds template limit (${effectiveMaxEdgeMm} mm); manual quote required.`,
          422,
        );
      }
      dimVolumeMicroCbm = ceilDivBigInt(lMicro * wMicro * hMicro, MICRO_CUBED);
    }

    const volumeMicroCbm =
      p.volume_cbm !== undefined ? toMicroUnits(p.volume_cbm, `parcels[${idx}].volume_cbm`) : dimVolumeMicroCbm;

    if (effectiveMaxWeightMicro !== null && actualWeightMicro !== null) {
      guard(
        actualWeightMicro <= effectiveMaxWeightMicro,
        "FREIGHT_PARCEL_OVER_LIMIT",
        `Parcel ${idx + 1} weight exceeds limit; manual quote required.`,
        422,
      );
    }
    if (effectiveMaxVolumeMicro !== null && volumeMicroCbm !== null) {
      guard(
        volumeMicroCbm <= effectiveMaxVolumeMicro,
        "FREIGHT_PARCEL_OVER_LIMIT",
        `Parcel ${idx + 1} volume exceeds limit; manual quote required.`,
        422,
      );
    }

    let chargeableMicro: bigint;
    let volumetricWeightMicro: bigint | null = null;
    if (versionRow.billing_mode === "actual_weight_kg") {
      guard(actualWeightMicro !== null && actualWeightMicro > 0n, "FREIGHT_MISSING_WEIGHT", `Parcel ${idx + 1} weight is required.`, 422);
      chargeableMicro = actualWeightMicro;
    } else if (versionRow.billing_mode === "volumetric_weight_kg") {
      guard(fullDims, "FREIGHT_MISSING_DIMENSIONS", `Parcel ${idx + 1} dimensions (length/width/height cm) are required for volumetric weight billing.`, 422);
      if (versionRow.volumetric_weight_policy === "max_actual_or_volumetric") {
        guard(
          actualWeightMicro !== null && actualWeightMicro > 0n,
          "FREIGHT_MISSING_WEIGHT",
          `Parcel ${idx + 1} actual weight is required for max(actual, volumetric) billing.`,
          422,
        );
      }
      const divisor = versionRow.volumetric_divisor!;
      volumetricWeightMicro = ceilDivBigInt(lMicro * wMicro * hMicro, BigInt(divisor) * DIVISOR_SCALE);
      chargeableMicro =
        versionRow.volumetric_weight_policy === "max_actual_or_volumetric" && actualWeightMicro !== null && actualWeightMicro > volumetricWeightMicro
          ? actualWeightMicro
          : volumetricWeightMicro;
      if (effectiveMaxWeightMicro !== null) {
        guard(
          chargeableMicro <= effectiveMaxWeightMicro,
          "FREIGHT_PARCEL_OVER_LIMIT",
          `Parcel ${idx + 1} chargeable weight exceeds limit; manual quote required.`,
          422,
        );
      }
    } else if (versionRow.billing_mode === "direct_volume_cbm") {
      guard(volumeMicroCbm !== null && volumeMicroCbm > 0n, "FREIGHT_MISSING_DIMENSIONS", `Parcel ${idx + 1} volume_cbm or length/width/height cm is required.`, 422);
      chargeableMicro = volumeMicroCbm;
    } else {
      // per_parcel_fixed
      chargeableMicro = MICRO;
    }

    return {
      index: idx,
      parcel_label: p.parcel_label ?? `P${idx + 1}`,
      item_ids: p.item_ids ?? [],
      actual_weight_micro: actualWeightMicro,
      volumetric_weight_micro: volumetricWeightMicro,
      volume_cbm_micro: volumeMicroCbm,
      chargeable_micro: chargeableMicro,
    };
  });

  const firstUnitMicro = BigInt(rule.first_unit_micro!);
  const extraStepMicro = BigInt(rule.extra_step_micro!);
  const firstSell = rule.first_sell_cny_cents!;
  const extraSell = rule.extra_sell_cny_cents!;
  const firstCost = rule.first_cost_cny_cents!;
  const extraCost = rule.extra_cost_cny_cents!;

  // 5. Tiered CNY sell & cost calculation (per_parcel vs whole_shipment)
  let parcelBaseSellCny: number[] = [];
  let parcelBaseCostCny: number[] = [];
  let parcelExtraSteps: number[] = [];
  if (versionRow.parcel_scope === "per_parcel") {
    for (const p of parsedParcels) {
      const sellRes = computeTieredCnyCents(p.chargeable_micro, firstUnitMicro, extraStepMicro, firstSell, extraSell);
      const costRes = computeTieredCnyCents(p.chargeable_micro, firstUnitMicro, extraStepMicro, firstCost, extraCost);
      parcelBaseSellCny.push(sellRes.total_cny_cents);
      parcelBaseCostCny.push(costRes.total_cny_cents);
      parcelExtraSteps.push(sellRes.extra_steps);
    }
  } else {
    const totalChargeable = parsedParcels.reduce((sum, p) => sum + p.chargeable_micro, 0n);
    const wholeSell = computeTieredCnyCents(totalChargeable, firstUnitMicro, extraStepMicro, firstSell, extraSell);
    const wholeCost = computeTieredCnyCents(totalChargeable, firstUnitMicro, extraStepMicro, firstCost, extraCost);
    parcelExtraSteps = parsedParcels.map(() => wholeSell.extra_steps);
    const allocateByChargeable = (totalCents: number) => {
      if (totalChargeable === 0n) return parsedParcels.map(() => 0);
      const raw = parsedParcels.map((p, idx) => {
        const num = p.chargeable_micro * BigInt(totalCents);
        return { idx, floorVal: Number(num / totalChargeable), rem: num % totalChargeable };
      });
      let remCents = totalCents - raw.reduce((s, r) => s + r.floorVal, 0);
      const ranked = [...raw].sort((a, b) => (b.rem !== a.rem ? (b.rem > a.rem ? 1 : -1) : a.idx - b.idx));
      const arr = raw.map((r) => r.floorVal);
      for (let i = 0; i < ranked.length && remCents > 0; i += 1) {
        arr[ranked[i]!.idx] += 1;
        remCents -= 1;
      }
      return arr;
    };
    parcelBaseSellCny = allocateByChargeable(wholeSell.total_cny_cents);
    parcelBaseCostCny = allocateByChargeable(wholeCost.total_cny_cents);
  }

  const baseSumSellCny = parcelBaseSellCny.reduce((s, v) => s + v, 0);
  const baseSumCostCny = parcelBaseCostCny.reduce((s, v) => s + v, 0);
  const handlingSellCny = versionRow.handling_fee_sell_cny_cents;
  const handlingCostCny = versionRow.handling_fee_cost_cny_cents;
  const pickupSellCny = input.pickup_requested
    ? versionRow.pickup_fee_mode === "per_parcel"
      ? versionRow.pickup_fee_sell_cny_cents * parsedParcels.length
      : versionRow.pickup_fee_sell_cny_cents
    : 0;
  const pickupCostCny = input.pickup_requested
    ? versionRow.pickup_fee_mode === "per_parcel"
      ? versionRow.pickup_fee_cost_cny_cents * parsedParcels.length
      : versionRow.pickup_fee_cost_cny_cents
    : 0;
  const selfPickupDiscountCny = input.self_pickup_requested ? versionRow.self_pickup_discount_cny_cents : 0;

  const rawTotalSellCny = Math.max(0, baseSumSellCny + handlingSellCny + pickupSellCny - selfPickupDiscountCny);
  const totalSellCny = Math.max(rawTotalSellCny, versionRow.min_charge_sell_cny_cents);
  const minChargeTopUpCny = Math.max(0, totalSellCny - rawTotalSellCny);
  const totalCostCny = Math.max(0, baseSumCostCny + handlingCostCny + pickupCostCny);

  // 6. Lock CNY -> USD conversion with strict integer cent conservation across components
  const totalSellUsd = convertCnyCentsToUsdCents(totalSellCny, fxRow.cny_per_usd);
  const totalCostUsd = convertCnyCentsToUsdCents(totalCostCny, fxRow.cny_per_usd);
  const sellFeeComponentsCny = [
    ...parcelBaseSellCny,
    handlingSellCny,
    pickupSellCny,
    minChargeTopUpCny,
  ];
  // Subtract self-pickup discount proportionally or net against component sum: convert net positive totalSellCny
  const positiveBeforeDiscountCny = sellFeeComponentsCny.reduce((s, v) => s + v, 0);
  const selfPickupDiscountUsd =
    selfPickupDiscountCny > 0
      ? Math.max(0, convertCnyCentsToUsdCents(positiveBeforeDiscountCny, fxRow.cny_per_usd) - totalSellUsd)
      : 0;
  const allocatedAllSellUsd = allocateUsdProportionally(
    sellFeeComponentsCny,
    totalSellUsd + selfPickupDiscountUsd,
    fxRow.cny_per_usd,
  );
  const parcelSellUsd = allocatedAllSellUsd.slice(0, parsedParcels.length);

  const parcelCostUsd = allocateUsdProportionally(
    [...parcelBaseCostCny, handlingCostCny, pickupCostCny],
    totalCostUsd,
    fxRow.cny_per_usd,
  ).slice(0, parsedParcels.length);

  const parcelBreakdowns = parsedParcels.map((p, i) => ({
    index: p.index,
    parcel_label: p.parcel_label,
    item_ids: p.item_ids,
    weight_g:
      p.actual_weight_micro !== null
        ? Math.max(1, Number((p.actual_weight_micro + 500n) / 1000n))
        : Math.max(1, Number((p.chargeable_micro + 500n) / 1000n)),
    actual_weight_kg: p.actual_weight_micro !== null ? microToDisplay(p.actual_weight_micro) : null,
    volumetric_weight_kg: p.volumetric_weight_micro !== null ? microToDisplay(p.volumetric_weight_micro) : null,
    volume_cbm: p.volume_cbm_micro !== null ? microToDisplay(p.volume_cbm_micro, 4) : null,
    chargeable_quantity: microToDisplay(p.chargeable_micro, 4),
    extra_steps: parcelExtraSteps[i],
    sell_cny_cents: parcelBaseSellCny[i]!,
    sell_usd_cents: parcelSellUsd[i]!,
    cost_cny_cents: parcelBaseCostCny[i]!,
    cost_usd_cents: parcelCostUsd[i]!,
  }));

  const breakdown = {
    template_code: versionRow.template_code,
    template_name_zh: versionRow.template_name_zh,
    template_name_en: versionRow.template_name_en,
    carrier_code: versionRow.carrier_code,
    carrier_name_zh: versionRow.carrier_name_zh,
    carrier_name_en: versionRow.carrier_name_en,
    billing_mode: versionRow.billing_mode,
    parcel_scope: versionRow.parcel_scope,
    volumetric_divisor: versionRow.volumetric_divisor,
    volumetric_weight_policy: versionRow.volumetric_weight_policy,
    matched_rule: {
      rule_id: rule.id,
      match_scope: ruleMatch.matched_scope,
      matched_zone_code: ruleMatch.matched_zone_code ?? null,
      is_explicit_exception: rule.is_explicit_exception,
      first_unit: microToDisplay(firstUnitMicro, 4),
      extra_step: microToDisplay(extraStepMicro, 4),
      first_sell_cny_cents: firstSell,
      extra_sell_cny_cents: extraSell,
      first_cost_cny_cents: firstCost,
      extra_cost_cny_cents: extraCost,
    },
    destination: {
      version_id: validated.version_id,
      path_codes: validated.path_codes,
      path_names_zh: validated.path_names_zh,
      stable_region_keys: chain.map((c) => c.stable_region_key),
    },
    fx: {
      fx_rate_id: fxRow.id,
      pair: "CNY_USD",
      cny_per_usd: fxRow.cny_per_usd,
      source: fxRow.source,
      expires_at: fxRow.expires_at,
    },
    switches: {
      supports_pickup: versionRow.supports_pickup,
      supports_self_pickup: versionRow.supports_self_pickup,
      pickup_requested: input.pickup_requested,
      self_pickup_requested: input.self_pickup_requested,
    },
    fees: {
      handling_fee_sell_cny_cents: handlingSellCny,
      handling_fee_cost_cny_cents: handlingCostCny,
      handling_fee_sell_usd_cents: allocatedAllSellUsd[parsedParcels.length]!,
      pickup_fee_sell_cny_cents: pickupSellCny,
      pickup_fee_cost_cny_cents: pickupCostCny,
      pickup_fee_sell_usd_cents: allocatedAllSellUsd[parsedParcels.length + 1]!,
      min_charge_top_up_cny_cents: minChargeTopUpCny,
      min_charge_top_up_usd_cents: allocatedAllSellUsd[parsedParcels.length + 2]!,
      self_pickup_discount_cny_cents: selfPickupDiscountCny,
      self_pickup_discount_usd_cents: selfPickupDiscountUsd,
    },
    parcels: parcelBreakdowns,
  };

  const marginCny = totalSellCny - totalCostCny;
  const marginUsd = totalSellUsd - totalCostUsd;

  const snapId = uuid();
  await db.query(
    `insert into freight_quote_snapshots(
      id, dispatch_batch_id, org_id, quote_kind, template_id, template_version_id, region_rule_id,
      fx_rate_id, fx_cny_per_usd, region_dataset_version_id, destination_region_path_codes,
      destination_stable_region_keys, address_snapshot_id, billing_mode, parcel_scope,
      pickup_requested, self_pickup_requested, quote_status,
      sell_cny_cents, sell_usd_cents, cost_cny_cents, cost_usd_cents,
      gross_margin_cny_cents, gross_margin_usd_cents, input_snapshot, breakdown_snapshot, created_by
    ) values($1,$2,$3,$4,$5,$6,$7,$8,$9::numeric,$10,$11,$12,$13,$14,$15,$16,$17,'quoted',$18,$19,$20,$21,$22,$23,$24,$25,$26)`,
    [
      snapId,
      opts.dispatch_batch_id ?? null,
      opts.org_id,
      opts.quote_kind,
      versionRow.template_id,
      versionRow.id,
      rule.id,
      fxRow.id,
      fxRow.cny_per_usd,
      validated.version_id,
      validated.path_codes,
      chain.map((c) => c.stable_region_key),
      resolvedAddressSnapshotId,
      versionRow.billing_mode,
      versionRow.parcel_scope,
      input.pickup_requested,
      input.self_pickup_requested,
      totalSellCny,
      totalSellUsd,
      totalCostCny,
      totalCostUsd,
      marginCny,
      marginUsd,
      input,
      breakdown,
      opts.actor?.id ?? null,
    ],
  );

  const sanitizedBreakdown = opts.include_cost
    ? breakdown
    : {
        ...breakdown,
        matched_rule: stripSensitiveFreightCostFields(breakdown.matched_rule, false),
        fees: stripSensitiveFreightCostFields(breakdown.fees, false),
        parcels: parcelBreakdowns.map((p) => stripSensitiveFreightCostFields(p, false)),
      };

  const payload = {
    freight_quote_snapshot_id: snapId,
    quote_kind: opts.quote_kind,
    quote_status: "quoted" as const,
    template_id: versionRow.template_id,
    template_version_id: versionRow.id,
    template_version: versionRow.version,
    billing_mode: versionRow.billing_mode,
    parcel_scope: versionRow.parcel_scope,
    sell_cny_cents: totalSellCny,
    sell_usd_cents: totalSellUsd,
    cost_cny_cents: totalCostCny,
    cost_usd_cents: totalCostUsd,
    gross_margin_cny_cents: marginCny,
    gross_margin_usd_cents: marginUsd,
    cny_per_usd: fxRow.cny_per_usd,
    fx_rate_id: fxRow.id,
    breakdown: sanitizedBreakdown,
  };

  return stripSensitiveFreightCostFields(payload, opts.include_cost);
}

export const EFFECTIVE_FREIGHT_VERSION_SQL = "v.status = 'published' and coalesce(v.effective_at, v.published_at) <= now()";

export async function listPublicFreightTemplates(db: Pick<DB, "query">, includePrivateOrCost = false) {
  const { rows } = await db.query(
    `select t.id as template_id, t.code, t.name_zh, t.name_en, t.carrier_code, t.carrier_name_zh, t.carrier_name_en,
            t.service_tier, t.public_visible, t.is_default,
            v.id as template_version_id, v.version, v.billing_mode, v.parcel_scope, v.volumetric_divisor,
            v.volumetric_weight_policy,
            ${includePrivateOrCost ? "v.supports_pickup,v.supports_self_pickup" : "false AS supports_pickup,false AS supports_self_pickup"},
            v.handling_fee_sell_cny_cents, v.min_charge_sell_cny_cents, v.pickup_fee_sell_cny_cents,
            v.pickup_fee_mode, v.self_pickup_discount_cny_cents, v.max_weight_kg_micro::text,
            v.max_volume_cbm_micro::text, v.max_single_edge_mm, v.note_zh, v.note_en, v.effective_at
     from freight_rate_templates t
     join freight_rate_template_versions v on v.template_id = t.id and v.status = 'published'
     where t.status = 'active' ${includePrivateOrCost ? "" : "and t.public_visible = true and coalesce(v.effective_at, v.published_at) <= now()"}
     order by t.is_default desc, t.code asc`,
  );
  const fx = (
    await db.query<{ id: string; cny_per_usd: string; effective_at: Date; expires_at: Date }>(
      `select id, cny_per_usd::text, effective_at, expires_at from freight_fx_rates
       where pair = 'CNY_USD' and status = 'active' and effective_at <= now() and expires_at > now() limit 1`,
    )
  ).rows[0];
  return {
    templates: rows,
    fx_available: Boolean(fx),
    active_fx: fx ? { id: fx.id, pair: "CNY_USD", cny_per_usd: fx.cny_per_usd, expires_at: fx.expires_at } : null,
  };
}

export async function calculatePublicFreightPreview(db: DB, input: z.infer<typeof calculateFreightInputSchema>) {
  return runFreightQuoteEngine(
    db,
    { quote_kind: "public_preview", actor: null, org_id: null, include_cost: false },
    input,
  );
}

export async function calculateCustomerFreightEstimate(
  db: DB,
  actor: Actor,
  input: z.infer<typeof calculateFreightInputSchema>,
) {
  await requireCustomerActive(db, actor);
  const orgId = organization(actor);
  return runFreightQuoteEngine(
    db,
    { quote_kind: "customer_estimate", actor, org_id: orgId, include_cost: false },
    input,
  );
}

export async function calculateStaffFreightPreview(
  db: DB,
  actor: Actor,
  input: z.infer<typeof calculateFreightInputSchema>,
) {
  const effective = await requireStaffPermission(db, actor, "freight.read");
  const canReadCost =
    effective.permissions.includes("logistics.cost_read") ||
    effective.permissions.includes("finance.read_cost_profit");
  return runFreightQuoteEngine(
    db,
    { quote_kind: "staff_preview", actor, org_id: null, include_cost: canReadCost },
    input,
  );
}

export async function issueFormalDispatchFreightQuote(
  db: DB,
  actor: Actor,
  batchId: string,
  input: z.infer<typeof formalBatchFreightQuoteSchema>,
) {
  const effective = await requireStaffPermission(db, actor, "logistics.quote");
  const canReadCost =
    effective.permissions.includes("logistics.cost_read") ||
    effective.permissions.includes("finance.read_cost_profit");

  const owner = await one<{org_id:string}>(db,"SELECT org_id FROM dispatch_batches WHERE id=$1",[batchId]);
  await lock(db, "org:" + owner.org_id);
  const batch = await one<{
    id: string;
    org_id: string;
    state: string;
    revision: number;
    address_snapshot_id: string | null;
    destination_snapshot: unknown;
  }>(db, `select * from dispatch_batches where id = $1 for update`, [batchId]);
  revision(batch.revision, input.revision);
  await assertCarrierQuoteBatch(db,batchId,batch.org_id);

  const prev =
    batch.state === "quoted"
      ? await one<{ renewable: boolean; charge_id: string | null }>(
          db,
          `select (q.accepted_at is null and q.expires_at <= now() and c.id is null) as renewable, c.id as charge_id
           from dispatch_quote_versions q
           left join charge_items c on c.dispatch_quote_id = q.id and c.voided_at is null
           where q.batch_id = $1 order by q.revision desc limit 1`,
          [batchId],
        )
      : null;
  guard(
    batch.state === "confirmed" || prev?.renewable,
    "BATCH_UNAVAILABLE",
    "Quote a confirmed batch or replace an expired unaccepted quote.",
    409,
  );

  const authorizedItems = (
    await db.query<{ item_id: string }>(
      `select item_id from dispatch_batch_items where batch_id = $1 and released_at is null`,
      [batchId],
    )
  ).rows.map((r) => r.item_id);
  guard(
    sameItems(input.parcels.flatMap((p) => p.item_ids), authorizedItems),
    "PACK_MISMATCH",
    "Formal freight quote must cover the exact authorized items in the dispatch batch.",
    422,
  );

  if (batch.address_snapshot_id && input.address_snapshot_id && input.address_snapshot_id !== batch.address_snapshot_id) {
    guard(
      false,
      "BATCH_ADDRESS_LOCKED",
      "Formal freight quote cannot override the locked dispatch batch address_snapshot_id; amend the batch first.",
      409,
    );
  }
  const addressSnapshotId = batch.address_snapshot_id ?? input.address_snapshot_id ?? undefined;
  const quoteResult = await runFreightQuoteEngine(
    db,
    {
      quote_kind: "formal_dispatch",
      actor,
      org_id: batch.org_id,
      include_cost: true,
      dispatch_batch_id: batchId,
    },
    {
      ...input,
      address_snapshot_id: addressSnapshotId,
    },
  );

  const nextQuoteRev = (
    await one<{ n: number }>(
      db,
      `select coalesce(max(revision), 0)::int + 1 as n from dispatch_quote_versions where batch_id = $1`,
      [batchId],
    )
  ).n;
  const nextBatchRev = Math.max(input.revision + 1, nextQuoteRev);
  const cfg = (await db.query<{ value: unknown }>("select value from app_config where key='quote_validity_hours'")).rows[0];
  const hours = Number((cfg?.value as { dispatch?: number } | undefined)?.dispatch ?? 72);
  const expiresAt = new Date(Date.now() + Math.max(1, hours) * 3_600_000).toISOString();

  // Store customer-safe breakdown inside dispatch_quote_versions.snapshot (NO cost/margin exposed on customer quote!)
  const customerSafeBreakdown = {
    ...quoteResult.breakdown,
    matched_rule: stripSensitiveFreightCostFields(quoteResult.breakdown.matched_rule, false),
    fees: stripSensitiveFreightCostFields(quoteResult.breakdown.fees, false),
    parcels: quoteResult.breakdown.parcels.map((p) => stripSensitiveFreightCostFields(p, false)),
  };

  const compatibleHandlingUsdCents =
    customerSafeBreakdown.fees.handling_fee_sell_usd_cents +
    customerSafeBreakdown.fees.pickup_fee_sell_usd_cents +
    customerSafeBreakdown.fees.min_charge_top_up_usd_cents -
    customerSafeBreakdown.fees.self_pickup_discount_usd_cents;

  const dq = await one<{ quote_id: string; revision: number; amount_cents: number }>(
    db,
    `insert into dispatch_quote_versions(
      batch_id, revision, freight_quote_snapshot_id, snapshot, amount_cents, expires_at
    ) values($1,$2,$3,$4,$5,$6)
    returning id as quote_id, revision, amount_cents`,
    [
      batchId,
      nextBatchRev,
      quoteResult.freight_quote_snapshot_id,
      {
        freight_quote_snapshot_id: quoteResult.freight_quote_snapshot_id,
        template_id: quoteResult.template_id,
        template_version_id: quoteResult.template_version_id,
        billing_mode: quoteResult.billing_mode,
        parcel_scope: quoteResult.parcel_scope,
        sell_cny_cents: quoteResult.sell_cny_cents,
        sell_usd_cents: quoteResult.sell_usd_cents,
        cny_per_usd: quoteResult.cny_per_usd,
        destination: batch.destination_snapshot,
        parcels: customerSafeBreakdown.parcels.map((p: any) => ({
          item_ids: p.item_ids,
          weight_g: p.weight_g,
          amount_cents: p.sell_usd_cents,
          parcel_label: p.parcel_label,
          chargeable_quantity: p.chargeable_quantity,
        })),
        handling_cents: compatibleHandlingUsdCents,
        breakdown: customerSafeBreakdown,
        expires_at: expiresAt,
      },
      quoteResult.sell_usd_cents,
      expiresAt,
    ],
  );

  await db.query(`update dispatch_batches set state = 'quoted', revision = $2 where id = $1`, [batchId, nextBatchRev]);
  if (addressSnapshotId) {
    await db.query(
      `insert into customer_address_usage_log(id, org_id, address_snapshot_id, entity_type, entity_id, actor_id, note)
       values($1,$2,$3,'shipping_quote',$4,$5,$6)`,
      [uuid(), batch.org_id, addressSnapshotId, dq.quote_id, actor.id, `Formal 5-mode freight quote rev ${dq.revision}`],
    );
  }
  await audit(db, actor, "quote_batch_five_mode_freight", "dispatch_batches", batchId, {
    quote_id: dq.quote_id,
    freight_quote_snapshot_id: quoteResult.freight_quote_snapshot_id,
    sell_cny_cents: quoteResult.sell_cny_cents,
    sell_usd_cents: quoteResult.sell_usd_cents,
  });
  const {continueLegacyStorage} = await import("./dispatch");
  await continueLegacyStorage(db,batchId,"customer",actor.id);
  await event(db, "dispatch.quoted", { batch_id: batchId, quote_id: dq.quote_id });

  return stripSensitiveFreightCostFields(
    {
      ...quoteResult,
      quote_id: dq.quote_id,
      revision: dq.revision,
      amount_cents: dq.amount_cents,
      expires_at: expiresAt,
    },
    canReadCost,
  );
}

export async function getAdminFreightOverview(db: DB, actor: Actor) {
  const effective = await requireStaffPermission(db, actor, "freight.read");
  const canReadCost =
    effective.permissions.includes("logistics.cost_read") ||
    effective.permissions.includes("finance.read_cost_profit");

  const templates = (
    await db.query(
      `select t.*,
        (
          select jsonb_agg(
            jsonb_build_object(
              'id', v.id,
              'version', v.version,
              'status', v.status,
              'billing_mode', v.billing_mode,
              'parcel_scope', v.parcel_scope,
              'volumetric_divisor', v.volumetric_divisor,
              'volumetric_weight_policy', v.volumetric_weight_policy,
              'supports_pickup', v.supports_pickup,
              'supports_self_pickup', v.supports_self_pickup,
              'handling_fee_sell_cny_cents', v.handling_fee_sell_cny_cents,
              'min_charge_sell_cny_cents', v.min_charge_sell_cny_cents,
              'pickup_fee_sell_cny_cents', v.pickup_fee_sell_cny_cents,
              'pickup_fee_mode', v.pickup_fee_mode,
              'self_pickup_discount_cny_cents', v.self_pickup_discount_cny_cents,
              'created_by', v.created_by,
              'submitted_by', v.submitted_by,
              'published_by', v.published_by,
              'published_at', v.published_at
            )
            order by v.version desc
          )
          from freight_rate_template_versions v
          where v.template_id = t.id
        ) as versions
       from freight_rate_templates t
       order by t.is_default desc, t.created_at desc`,
    )
  ).rows;

  const zones = (
    await db.query(
      `select z.*,
        coalesce((
          select jsonb_agg(jsonb_build_object('region_id', m.region_id, 'stable_region_key', m.stable_region_key, 'admin_level', m.admin_level, 'region_name_zh', m.region_name_zh) order by m.admin_level, m.region_name_zh)
          from freight_delivery_zone_members m where m.zone_id = z.id
        ), '[]'::jsonb) as members
       from freight_delivery_zones z
       order by z.priority asc, z.code asc`,
    )
  ).rows;

  const fxRates = (
    await db.query(
      `select id, pair, cny_per_usd::text, source, effective_at, expires_at, status, note, published_at
       from freight_fx_rates order by created_at desc limit 20`,
    )
  ).rows;

  const rawSnapshots = (
    await db.query<Record<string, unknown>>(
      `select id, dispatch_batch_id, quote_kind, template_id, template_version_id, billing_mode, parcel_scope,
              quote_status, sell_cny_cents, sell_usd_cents, cost_cny_cents, cost_usd_cents,
              gross_margin_cny_cents, gross_margin_usd_cents, fx_cny_per_usd::text, created_at
       from freight_quote_snapshots order by created_at desc limit 25`,
    )
  ).rows;

  const snapshots = rawSnapshots.map((s) => stripSensitiveFreightCostFields(s, canReadCost));

  return {
    can_read_cost: canReadCost,
    templates,
    zones,
    fx_rates: fxRates,
    recent_snapshots: snapshots,
  };
}
