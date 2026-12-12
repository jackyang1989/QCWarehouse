import { z } from "zod";
import type { DB } from "../db";
import { guard } from "./common";
import { getStudioLightDescription } from "./global-config-inventory";

const procedures = {
  M03: ["CHK_M03_COLOR_CONSISTENCY"],
  M04: ["CHK_M04_SURFACE_TEXTURE_WEAVE", "CHK_M04_FIBER_LABEL_TEXT_CHECK"],
  M06: ["CHK_M06_ZIPPER_VELCRO_TRIMS", "CHK_M06_TRIM_PER_PIECE"],
  M07: ["CHK_M07_ALL_LABELS_BARCODES", "CHK_M07_PRINT_EMBROIDERY_SPEC"],
  M08: ["CHK_M08_PIECE_PACKAGING", "CHK_M08_MASTER_CARTON_CHECK"],
} as const;

export type VisualModule = keyof typeof procedures;
export type VisualInput = "color_conditions" | "label_transcription" | "functional_test" | "piece_packaging" | "carton_observation";
export type VisualCheck = {
  key: string; label: string; zh: string; method: string; method_zh: string;
  limit_en: string; limit_zh: string; visual_input?: VisualInput;
  type: "text"; kind: "observation"; required: true; evidence: true;
  knowledge_check_version: number;
  functional_test_group?: number;
  minimum_cycles?: number;
  additional_method?: { en: string; zh: string; knowledge_check_version: number };
};
export type PurchasedVisualInspection = {
  module_code: VisualModule;
  option_code: "standard" | "trim_item" | "label_verification" | "print_embroidery" | "piece_packaging" | "outer_carton";
  checks: VisualCheck[];
  billing_unit?: "per_piece" | "per_test_group" | "per_carton";
  purchased_quantity?: number;
  studio_light_description?: string;
};

export function isVisualModule(code: string): code is VisualModule {
  return Object.hasOwn(procedures, code);
}

export async function resolvePurchasedVisualInspection(
  db: DB, module: VisualModule, option: unknown, productGroup: string,
  purchase: { unit: string; quantity: number; minimumCycles?: number },
): Promise<PurchasedVisualInspection> {
  const supported = module === "M06" ? ["standard", "trim_item"]
    : module === "M07" ? ["label_verification", "print_embroidery"]
      : module === "M08" ? ["piece_packaging", "outer_carton"] : ["standard"];
  guard(typeof option === "string" && supported.includes(option), "VISUAL_SCOPE_UNAVAILABLE", "No approved visual procedure matches this option.", 422);
  const group = module === "M06" && option === "standard";
  const carton = module === "M08" && option === "outer_carton";
  const expectedUnit = group ? "per_test_group" : carton ? "per_carton" : "per_piece";
  if (module === "M06" || module === "M07" || module === "M08") {
    guard(purchase.unit === expectedUnit, "VISUAL_SCOPE_UNAVAILABLE", "The published billing unit does not match the executable procedure.", 422);
  }
  const required: readonly string[] = module === "M06" ? [procedures.M06[group ? 0 : 1]]
    : module === "M07" ? [procedures.M07[option === "label_verification" ? 0 : 1]]
      : module === "M08" ? [procedures.M08[carton ? 1 : 0]] : procedures[module];
  const additionalCode = "CHK_M06_BUTTONS_SNAPS_CORDS";
  const lookupCodes = group ? [...required, additionalCode] : required;
  const { rows } = await db.query<{
    code: string; version: number; name_zh: string; name_en: string; method_zh: string; method_en: string;
    scope_limit_zh: string; scope_limit_en: string;
  }>(`SELECT code, version, name_zh, name_en, method_zh, method_en, scope_limit_zh, scope_limit_en
       FROM knowledge_check_items WHERE module_code = $1 AND code = ANY($2::text[]) AND status = 'published'
       AND (cardinality(applicable_group_codes) = 0 OR $3 = ANY(applicable_group_codes))
       AND NOT billing_included_in_base
       AND (requires_capability_code IS NULL OR EXISTS (SELECT 1 FROM capabilities
         WHERE capabilities.code = knowledge_check_items.requires_capability_code AND approved_by IS NOT NULL AND revoked_at IS NULL))`,
  [module, lookupCodes, productGroup]);
  const additional = rows.find(check => check.code === additionalCode);
  guard(!group || additional, "VISUAL_SCOPE_UNAVAILABLE", "The approved fastening and detachable-part procedure is missing.", 422);
  const checks = required.map(code => {
    const row = rows.find(check => check.code === code);
    guard(row && row.method_en.length <= 200, "VISUAL_SCOPE_UNAVAILABLE", "An applicable approved visual check is missing.", 422);
    const visualInput = module === "M08" ? (carton ? "carton_observation" : "piece_packaging")
      : module === "M03" ? "color_conditions" : group ? "functional_test"
      : ["CHK_M04_FIBER_LABEL_TEXT_CHECK", "CHK_M07_ALL_LABELS_BARCODES"].includes(code) ? "label_transcription" : undefined;
    return {
      key: row.code, label: row.name_en, zh: row.name_zh, method: row.method_en, method_zh: row.method_zh,
      limit_en: row.scope_limit_en, limit_zh: row.scope_limit_zh, ...(visualInput ? { visual_input: visualInput } : {}),
      knowledge_check_version: Number(row.version), type: "text", kind: "observation", required: true, evidence: true,
      ...(group ? { minimum_cycles: purchase.minimumCycles ?? 3 } : {}),
      ...(additional ? { additional_method: { en: additional.method_en, zh: additional.method_zh,
        knowledge_check_version: Number(additional.version) } } : {}),
    } satisfies VisualCheck;
  });
  return { module_code: module, option_code: option as PurchasedVisualInspection["option_code"], checks,
    ...(module === "M06" || module === "M07" || module === "M08" ? { billing_unit: expectedUnit, purchased_quantity: purchase.quantity } : {}),
    ...(module === "M03" ? { studio_light_description: await getStudioLightDescription(db) } : {}) };
}

export function purchasedVisualInspections(attributes: unknown): PurchasedVisualInspection[] {
  if (!attributes || typeof attributes !== "object" || !("visual_inspections" in attributes)) return [];
  return Array.isArray(attributes.visual_inspections) ? attributes.visual_inspections : [];
}

export function purchasedCartonInspection(attributes: unknown) {
  return purchasedVisualInspections(attributes).find(scope => scope.module_code === "M08" && scope.billing_unit === "per_carton");
}

export function assignedVisualInspections(task: {
  commerce_cart_id?: unknown; line_attributes?: unknown; compiled_modules?: unknown; functional_test_groups?: number[];
  carton_package_id?: string | null;
}): PurchasedVisualInspection[] {
  const assigned = Array.isArray(task.compiled_modules) ? task.compiled_modules : [];
  if (!task.commerce_cart_id) return [];
  return purchasedVisualInspections(task.line_attributes).filter(scope =>
    assigned.includes(scope.module_code) && (scope.billing_unit === "per_carton") === Boolean(task.carton_package_id),
  ).map(scope => {
    if (scope.billing_unit !== "per_test_group") return scope;
    return { ...scope, checks: (task.functional_test_groups ?? []).flatMap(group => scope.checks.map(check => ({
      ...check, key: `${check.key}_group_${group}`, functional_test_group: group,
    }))) };
  });
}

const observedText = z.string().trim().min(1).max(240);
const colorConditions = z.object({ lighting: observedText, background: observedText, exposure: observedText, white_balance: observedText }).strict();
const labelTranscription = z.discriminatedUnion("status", [
  z.object({ status: z.literal("readable"), text: observedText }).strict(),
  z.object({ status: z.enum(["absent", "unreadable"]) }).strict(),
]);

const piecePackaging = z.object({
  folding: observedText, protection: observedText, polybag: observedText, label: observedText, accessories: observedText,
}).strict();
const cartonObservation = z.object({
  shipping_mark: observedText, packed_quantity: z.number().int().nonnegative().max(2147483647),
  condition: z.enum(["intact", "crushed", "torn", "wet", "other"]),
}).strict();

export function visualResultDetails(check: VisualCheck, input: Record<string, unknown>) {
  if (check.visual_input === "piece_packaging") return piecePackaging.safeParse(input.piece_packaging);
  if (check.visual_input === "carton_observation") return cartonObservation.safeParse(input.carton_observation);
  if (check.visual_input === "color_conditions") return colorConditions.safeParse(input.color_conditions);
  if (check.visual_input === "label_transcription") return labelTranscription.safeParse(input.label_transcription);
  if (check.visual_input === "functional_test") return z.object({
    tested_components: observedText, cycles: z.number().int().min(check.minimum_cycles ?? 3),
  }).strict().safeParse(input.functional_test);
  return { success: true as const, data: undefined };
}

export async function loadVisualPhotos(db: DB, resultIds: string[]) {
  if (!resultIds.length) return [];
  const { rows } = await db.query<{ result_id: string; evidence_id: string; original_sha256: string }>(
    `SELECT r.id AS result_id, m.id AS evidence_id, m.sha256 AS original_sha256
     FROM inspection_results r
     JOIN inspection_tasks t ON t.id = r.task_id
     LEFT JOIN order_line_item_links a ON a.id = t.assignment_id
     JOIN order_lines l ON l.id = t.order_line_id
     JOIN media_assets m ON m.result_id = r.id AND m.task_id = t.id AND (
       (t.carton_package_id IS NULL AND (m.item_id = a.item_id OR EXISTS (
         SELECT 1 FROM group_members gm JOIN order_line_item_links ga ON ga.id=gm.assignment_id AND ga.unlinked_at IS NULL
         WHERE gm.group_id=t.group_id AND ga.item_id=m.item_id AND ga.item_id::text=r.component
       )))
       OR (m.package_id = t.carton_package_id AND m.item_id IS NULL)
     )
       AND m.org_id = l.org_id AND m.component = r.component AND m.point_code = r.item_key
     WHERE r.id = ANY($1::uuid[]) AND m.status = 'ready' AND m.kind = 'shot' AND m.mime LIKE 'image/%'
     ORDER BY r.id, m.id`, [resultIds],
  );
  return rows;
}
