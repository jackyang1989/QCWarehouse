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

export type InspectionTarget = {
  taskId: string; pointId: string; rowKey: string; component: string; checkKey: string;
};
export type InspectionDraft = {
  value: string;
  target?: InspectionTarget;
  submitted?: { seq: number; attempt: number };
};

// Both directions must be unique: a sample row cannot choose between two
// diagram points, and the camera receives a point ID, not a composite row key.
export function inspectionBindings(taskId: string, writable: boolean, points: readonly Point[], groups: readonly CheckGroup[]) {
  const bindings = new Map<string, InspectionTarget>();
  if (!writable || !taskId) return bindings;
  for (const [index, point] of points.entries()) {
    const target = inspectionFocusTarget(writable, point, groups);
    if (!target || typeof point.component !== "string" || typeof point.check_key !== "string") continue;
    if (points.some((other, i) => i !== index && (other.point_id === point.point_id ||
      (other.component === point.component && other.check_key === point.check_key)))) continue;
    bindings.set(target.rowKey, { ...target, taskId, component: point.component, checkKey: point.check_key });
  }
  return bindings;
}

export function sameInspectionTarget(a?: InspectionTarget | null, b?: InspectionTarget | null) {
  return !!a && !!b && a.taskId === b.taskId && a.rowKey === b.rowKey && a.pointId === b.pointId &&
    a.component === b.component && a.checkKey === b.checkKey;
}

export function inspectionDraftReading(target: InspectionTarget | undefined, draft: InspectionDraft | undefined, unit: unknown) {
  if (!draft || !sameInspectionTarget(target, draft.target)) return null;
  // Clearing a number input is an edit, never a measured zero.
  if (!draft.value.trim()) return "—";
  return typeof unit === "string" && unit ? `${draft.value} ${unit}` : draft.value;
}

// A sequence receipt can be an idempotent replay. A previous attempt, even
// with the same number, does not prove this edit reached the current round.
export function confirmedInspectionDraft(draft: InspectionDraft, taskId: unknown, lastSeq: unknown,
  points: readonly (Point & { attempt?: unknown; status?: unknown; actual_value?: unknown; result_id?: unknown })[]) {
  const { target, submitted, value } = draft;
  if (!target || !submitted || target.taskId !== taskId || !(Number(lastSeq) >= submitted.seq) ||
      !value.trim() || !Number.isFinite(Number(value))) return false;
  return points.some(point => point.component === target.component && point.check_key === target.checkKey &&
    point.point_id === target.pointId && point.attempt === submitted.attempt && !!point.result_id &&
    point.status === "RECORDED" && point.actual_value === Number(value));
}
