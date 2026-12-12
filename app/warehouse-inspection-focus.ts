type Point = { point_id?: unknown; component?: unknown; check_key?: unknown };
type CheckGroup = {
  member: { id?: unknown; is_reference?: unknown };
  checks: readonly { key?: unknown; limit_en?: unknown }[];
};

// Resolve against the same rows as the editor, before its display filter.
// A matching name or suffix on another sample is never a fallback.
export function inspectionFocusTarget(writable: boolean, point: Point | undefined, groups: readonly CheckGroup[]) {
  if (!writable || !point) return null;
  const { point_id, component, check_key } = point;
  if (typeof point_id !== "string" || !point_id || typeof component !== "string" || !component ||
      typeof check_key !== "string" || !check_key) return null;
  const rowKey = `${component}:${check_key}`;
  let matched = false;
  for (const { member, checks } of groups) {
    for (const check of checks) {
      if (`${member.id}:${check.key}` !== rowKey) continue;
      // Old template identifiers can contain a colon. Do not accept a
      // composite ref collision as evidence that the member itself matches.
      if (matched || member.id !== component || check.key !== check_key ||
          member.is_reference || typeof check.limit_en === "string") return null;
      matched = true;
    }
  }
  return matched ? { pointId: point_id, rowKey } : null;
}
