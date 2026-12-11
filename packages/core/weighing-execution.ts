import type { DB } from "../db";
import { guard } from "./common";

const weighingOptions = {
  garment_weight: {
    code: "CHK_M05_GARMENT_GROSS_WEIGHT", key: "finished_garment_weight", unit: "g",
    en: "Finished garment weight", zh: "整件重量", destructive: false,
  },
  fabric_gsm_destructive: {
    code: "CHK_M05_DESTRUCTIVE_GSM_CUT", key: "fabric_gsm", unit: "g/m²",
    en: "Fabric mass per unit area (GSM)", zh: "面料克重（GSM）", destructive: true,
  },
} as const;

type WeighingOption = keyof typeof weighingOptions;

export type PurchasedWeighing = {
  option_code: WeighingOption;
  knowledge_check_version: number;
  customer_authorized_destructive: boolean;
  check: {
    key: string; label: string; zh: string; unit: string; method: string; method_zh: string;
    type: "number"; kind: "measurement"; required: true; evidence: true;
  };
};

async function assertWeighingCapabilities(db: DB, destructive: boolean) {
  const required = destructive ? ["calibrated_scale", "fabric_gsm_cutter"] : ["calibrated_scale"];
  const active = await db.query<{ code: string }>(
    `SELECT code FROM capabilities WHERE code = ANY($1::text[])
       AND approved_by IS NOT NULL AND revoked_at IS NULL`, [required],
  );
  guard(active.rows.length === required.length, "CAPABILITY_NOT_READY",
    "The approved equipment capabilities for this weighing method are unavailable.", 422);
}

export async function resolvePurchasedWeighing(
  db: DB, option: string, productGroup: string, destructiveAuthorization: boolean,
): Promise<PurchasedWeighing> {
  guard(Object.hasOwn(weighingOptions, option), "WEIGHING_SCOPE_UNAVAILABLE",
    "No supported weighing procedure matches this option.", 422);
  const optionCode = option as WeighingOption;
  const definition = weighingOptions[optionCode];
  guard(!definition.destructive || destructiveAuthorization, "DESTRUCTIVE_AUTHORIZATION_REQUIRED",
    "Fabric GSM sampling requires explicit customer authorization.", 422);
  await assertWeighingCapabilities(db, definition.destructive);
  const published = (await db.query<{ version: number; method_en: string; method_zh: string }>(
    `SELECT version, method_en, method_zh FROM knowledge_check_items
       WHERE code = $1 AND module_code = 'M05' AND status = 'published'
         AND (cardinality(applicable_group_codes) = 0 OR $2 = ANY(applicable_group_codes))`,
    [definition.code, productGroup],
  )).rows[0];
  guard(published && published.method_en.length <= 200, "WEIGHING_SCOPE_UNAVAILABLE",
    "No applicable approved check defines how to perform this weighing option.", 422);
  return {
    option_code: optionCode,
    knowledge_check_version: published.version,
    customer_authorized_destructive: definition.destructive && destructiveAuthorization,
    check: {
      key: definition.key, label: definition.en, zh: definition.zh, unit: definition.unit,
      method: published.method_en, method_zh: published.method_zh,
      type: "number", kind: "measurement", required: true, evidence: true,
    },
  };
}

export function purchasedWeighing(attributes: unknown): PurchasedWeighing | null | undefined {
  // Null marks a current checkout that did not include M05. Legacy lines lack the property.
  return attributes && typeof attributes === "object" && "weighing_execution" in attributes
    ? attributes.weighing_execution as PurchasedWeighing | null
    : undefined;
}

export async function assertWeighingEquipment(db: DB, warehouseId: string | null, scope: PurchasedWeighing) {
  const destructive = scope.option_code === "fabric_gsm_destructive";
  guard(!destructive || scope.customer_authorized_destructive, "DESTRUCTIVE_AUTHORIZATION_REQUIRED",
    "The order has no frozen authorization for destructive fabric sampling.", 422);
  await assertWeighingCapabilities(db, destructive);
  const equipment = await db.query(
    `SELECT 1 FROM warehouse_devices
       WHERE warehouse_id = $1 AND device_role = 'scale' AND approval_status = 'approved'
         AND online_status NOT IN ('calibration_expired', 'fault') AND calibration_due_at > now()
         AND (NOT $2::boolean OR 'fabric_gsm_cutter' = ANY(capability_tags))
       LIMIT 1`, [warehouseId, destructive],
  );
  guard(equipment.rows.length > 0, "CALIBRATION_EXPIRED_OR_MISSING",
    "This warehouse needs calibrated weighing equipment approved for the selected procedure.", 409);
}
