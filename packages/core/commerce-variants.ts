import { z } from "zod";
import { guard } from "./common";

const variantInput = z.object({
  variant_id: z.string().uuid(),
  inspection_qty: z.number().int().min(1).max(100_000),
  sku_code: z.string().trim().max(120).optional(),
  color: z.string().trim().max(120).optional(),
  size: z.string().trim().max(120).optional(),
  supplier_alias: z.string().trim().max(160).optional(),
  purchase_order_ref: z.string().trim().max(120).optional(),
}).strict();

export type CommerceVariant = z.infer<typeof variantInput>;
export type VariantAllocations = Record<string, number>;

const variantAllocations = z.record(z.string().uuid(), z.number().int().min(1).max(100_000));

export function validateVariantAllocations(
  value: unknown,
  variants: readonly CommerceVariant[],
  count: number,
  allowed: boolean,
): VariantAllocations {
  const parsed = variantAllocations.safeParse(value);
  guard(allowed && parsed.success, "INVALID_VARIANT_ALLOCATION",
    "Variant allocation applies to exact counts for per-item add-ons in an inspection group.", 422);
  const rows = Object.entries(parsed.data);
  const caps = new Map(variants.map(variant => [variant.variant_id, variant.inspection_qty]));
  guard(rows.length > 0 && rows.every(([id, qty]) => qty <= (caps.get(id) ?? 0)) &&
    rows.reduce((sum, [, qty]) => sum + qty, 0) === count, "INVALID_VARIANT_ALLOCATION",
    "Use variants from this group and allocate exactly the purchased module quantity.", 422);
  return parsed.data;
}

export function isScopedVariant(row: unknown): row is CommerceVariant {
  return Boolean(row && typeof row === "object" && ("variant_id" in row || "inspection_qty" in row));
}

function identity(value: unknown): string {
  return typeof value === "string" ? value.trim().normalize("NFC").toUpperCase() : "";
}

export function validateCommerceVariants(matrix: unknown, inspectionQty: number): CommerceVariant[] {
  if (!Array.isArray(matrix) || !matrix.some(isScopedVariant)) return [];
  const parsed = z.array(variantInput).max(200).safeParse(matrix);
  guard(parsed.success, "INVALID_VARIANT_MATRIX", "Enter valid inspection quantities and variant details.", 422);
  const variants = parsed.data;
  const ids = new Set(variants.map(variant => variant.variant_id.toLowerCase()));
  const keys = variants.map(variant => [
    identity(variant.sku_code), identity(variant.color), identity(variant.size),
  ]);
  const identifiable = variants.every(variant => variant.sku_code || (variant.color && variant.size));
  const overlap = keys.some((key, index) => keys.slice(0, index).some(
    other => key.every((value, part) => !value || !other[part] || value === other[part]),
  ));
  guard(identifiable && ids.size === variants.length && !overlap,
    "INVALID_VARIANT_MATRIX", "Use distinct variant identities. Each needs a SKU or both color and size.", 422);
  guard(variants.reduce((sum, variant) => sum + variant.inspection_qty, 0) === inspectionQty,
    "VARIANT_QUANTITY_MISMATCH", "Variant inspection quantities must add up to the group's inspection quantity.", 422);
  return variants;
}

type ExpectedVariantFields = Record<string, unknown> | null | undefined;

export function hasDeclaredVariant(fields: ExpectedVariantFields): boolean {
  return typeof fields?.declared_variant_id === "string";
}

export function matchesDeclaredVariant(fields: ExpectedVariantFields, observed: ExpectedVariantFields): boolean {
  if (!hasDeclaredVariant(fields)) return true;
  const sku = identity(fields?.sku_code);
  const color = identity(fields?.color_declared);
  const size = identity(fields?.size_label);
  return (!sku || sku === identity(observed?.sku_code ?? observed?.sku_key)) &&
    (!color || color === identity(observed?.color ?? observed?.color_declared)) &&
    (!size || size === identity(observed?.size ?? observed?.size_label));
}
