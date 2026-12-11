import { z } from "zod";
import type { DB } from "../db";
import { guard } from "./common";
import { getStudioLightDescription } from "./global-config-inventory";

const procedures = {
  M03: ["CHK_M03_COLOR_CONSISTENCY"],
  M04: ["CHK_M04_SURFACE_TEXTURE_WEAVE", "CHK_M04_FIBER_LABEL_TEXT_CHECK"],
} as const;

export type VisualModule = keyof typeof procedures;
export type VisualInput = "color_conditions" | "label_transcription";
export type VisualCheck = {
  key: string; label: string; zh: string; method: string; method_zh: string;
  limit_en: string; limit_zh: string; visual_input?: VisualInput;
  type: "text"; kind: "observation"; required: true; evidence: true;
  knowledge_check_version: number;
};
export type PurchasedVisualInspection = {
  module_code: VisualModule;
  option_code: "standard";
  checks: VisualCheck[];
  studio_light_description?: string;
};

export function isVisualModule(code: string): code is VisualModule {
  return Object.hasOwn(procedures, code);
}

export async function resolvePurchasedVisualInspection(db: DB, module: VisualModule, option: unknown, productGroup: string): Promise<PurchasedVisualInspection> {
  const required = procedures[module];
  guard(option === "standard", "VISUAL_SCOPE_UNAVAILABLE", "No approved visual procedure matches this option.", 422);
  const { rows } = await db.query<{
    code: string; version: number; name_zh: string; name_en: string; method_zh: string; method_en: string;
    scope_limit_zh: string; scope_limit_en: string;
  }>(`SELECT code, version, name_zh, name_en, method_zh, method_en, scope_limit_zh, scope_limit_en
       FROM knowledge_check_items WHERE module_code = $1 AND code = ANY($2::text[]) AND status = 'published'
       AND (cardinality(applicable_group_codes) = 0 OR $3 = ANY(applicable_group_codes))
       AND NOT billing_included_in_base
       AND (requires_capability_code IS NULL OR EXISTS (SELECT 1 FROM capabilities
         WHERE capabilities.code = knowledge_check_items.requires_capability_code AND approved_by IS NOT NULL AND revoked_at IS NULL))`,
  [module, required, productGroup]);
  const checks = required.map(code => {
    const row = rows.find(check => check.code === code);
    guard(row && row.method_en.length <= 200, "VISUAL_SCOPE_UNAVAILABLE", "An applicable approved visual check is missing.", 422);
    const visualInput = module === "M03" ? "color_conditions"
      : code === "CHK_M04_FIBER_LABEL_TEXT_CHECK" ? "label_transcription" : undefined;
    return {
      key: row.code, label: row.name_en, zh: row.name_zh, method: row.method_en, method_zh: row.method_zh,
      limit_en: row.scope_limit_en, limit_zh: row.scope_limit_zh, ...(visualInput ? { visual_input: visualInput } : {}),
      knowledge_check_version: Number(row.version), type: "text", kind: "observation", required: true, evidence: true,
    } satisfies VisualCheck;
  });
  return { module_code: module, option_code: "standard", checks,
    ...(module === "M03" ? { studio_light_description: await getStudioLightDescription(db) } : {}) };
}

export function purchasedVisualInspections(attributes: unknown): PurchasedVisualInspection[] {
  if (!attributes || typeof attributes !== "object" || !("visual_inspections" in attributes)) return [];
  return Array.isArray(attributes.visual_inspections) ? attributes.visual_inspections : [];
}

export function assignedVisualInspections(task: { commerce_cart_id?: unknown; line_attributes?: unknown; compiled_modules?: unknown }) {
  const assigned = Array.isArray(task.compiled_modules) ? task.compiled_modules : [];
  return task.commerce_cart_id ? purchasedVisualInspections(task.line_attributes).filter(scope => assigned.includes(scope.module_code)) : [];
}

const observedText = z.string().trim().min(1).max(240);
const colorConditions = z.object({ lighting: observedText, background: observedText, exposure: observedText, white_balance: observedText }).strict();
const labelTranscription = z.discriminatedUnion("status", [
  z.object({ status: z.literal("readable"), text: observedText }).strict(),
  z.object({ status: z.enum(["absent", "unreadable"]) }).strict(),
]);

export function visualResultDetails(check: VisualCheck, input: Record<string, unknown>) {
  if (check.visual_input === "color_conditions") return colorConditions.safeParse(input.color_conditions);
  if (check.visual_input === "label_transcription") return labelTranscription.safeParse(input.label_transcription);
  return { success: true as const, data: undefined };
}

export async function loadVisualPhotos(db: DB, resultIds: string[]) {
  if (!resultIds.length) return [];
  const { rows } = await db.query<{ result_id: string; evidence_id: string; original_sha256: string }>(
    `SELECT r.id AS result_id, m.id AS evidence_id, m.sha256 AS original_sha256
     FROM inspection_results r
     JOIN inspection_tasks t ON t.id = r.task_id
     JOIN order_line_item_links a ON a.id = t.assignment_id
     JOIN order_lines l ON l.id = t.order_line_id
     JOIN media_assets m ON m.result_id = r.id AND m.task_id = t.id AND m.item_id = a.item_id
       AND m.org_id = l.org_id AND m.component = r.component AND m.point_code = r.item_key
     WHERE r.id = ANY($1::uuid[]) AND m.status = 'ready' AND m.kind = 'shot' AND m.mime LIKE 'image/%'
     ORDER BY r.id, m.id`, [resultIds],
  );
  return rows;
}
