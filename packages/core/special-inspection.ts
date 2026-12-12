import { z } from "zod";

export const specialInspectionCheckSchema = z.object({
  label_zh: z.string().trim().min(1).max(120),
  label_en: z.string().trim().min(1).max(120),
  method_zh: z.string().trim().min(1).max(200),
  method_en: z.string().trim().min(1).max(200),
  result_type: z.enum(["observation","measurement"]),
  unit: z.enum(["mm","cm","g","kg","count"]).optional(),
  requires_photo: z.boolean(),
}).strict().refine(check => (check.result_type === "measurement") === Boolean(check.unit), "Set a unit for each measurement.");

export type SpecialInspectionCheck = z.infer<typeof specialInspectionCheckSchema>;

export function specialInspectionChecks(attributes: unknown) {
  if (!attributes || typeof attributes !== "object" || !("special_inspection_checks" in attributes)) return [];
  const checks = z.array(specialInspectionCheckSchema).max(20).parse(attributes.special_inspection_checks);
  return checks.map((check,index) => ({
    key:`m11_${index+1}`,
    label:check.label_en, zh:check.label_zh, method:check.method_en, method_zh:check.method_zh,
    type:check.result_type === "measurement" ? "number" as const : "text" as const,
    ...(check.unit ? {unit:check.unit} : {}),
    evidence:check.requires_photo, required:true as const,
  }));
}
