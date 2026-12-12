import type { DB } from "../db";
import { guard, type Actor } from "./common";
import { computeEffectiveStaffPermissions } from "./rbac-admin";

type Reader = Pick<DB, "query">;

// null means no constraint. [] is a constrained, empty intersection and must match nothing.
// Legacy scope codes may be non-UUIDs: compare text, never coerce those values to UUID.
export async function facilityScope(db: Reader, actor: Actor): Promise<string[] | null> {
  const effective = await computeEffectiveStaffPermissions(db, actor);
  return effective.warehouse_restricted ? effective.allowed_warehouse_ids : null;
}

export async function requireFacilities(db: Reader, actor: Actor, ...warehouseIds: (string | null)[]) {
  const scope = await facilityScope(db, actor);
  guard(scope === null || (warehouseIds.length > 0 && warehouseIds.every(id => id !== null && scope.includes(id))),
    "WAREHOUSE_SCOPE_DENIED", "This operation is outside your assigned warehouses.", 403);
  return scope;
}

export async function facilityFilter(db: Reader, actor: Actor, requested?: string) {
  if (!requested) return facilityScope(db, actor);
  await requireFacilities(db, actor, requested);
  return [requested];
}

// A skill grant changes eligibility everywhere, not just in the selected workspace.
// A scoped certifier must cover the entire staff profile, including after a role expires.
export async function requireCertificationScope(db: Reader, actor: Actor, userId: string) {
  const scope = await facilityScope(db, actor);
  if (scope === null) return;
  const visible = await db.query(
    `select 1 from staff_profiles
     where user_id = $1 and cardinality(allowed_warehouse_ids) > 0
       and allowed_warehouse_ids <@ $2::text[] for share`,
    [userId, scope],
  );
  guard(visible.rowCount, "WAREHOUSE_SCOPE_DENIED", "Certification extends outside your assigned warehouses.", 403);
}
