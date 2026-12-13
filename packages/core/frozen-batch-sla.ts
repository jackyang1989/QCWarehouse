/** Current order-line identity. Callers supply the whole order, not only the ready samples. */
export type FrozenSlaLine = Readonly<{
  id: string;
  serviceGroupId: string | null;
  offerId: string;
  templateVersionId: string;
  categoryId: string;
  serviceType: string;
  quantity: number;
}>;

type Snapshot = Record<string, unknown>;

function positive(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

function identifier(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && value.trim() === value;
}

function validLine(line: FrozenSlaLine) {
  return line && [line.id, line.offerId, line.templateVersionId, line.categoryId, line.serviceType].every(identifier)
    && (line.serviceGroupId === null || identifier(line.serviceGroupId)) && positive(line.quantity);
}

function homogeneous(a: FrozenSlaLine, b: FrozenSlaLine) {
  return a.serviceType === b.serviceType && a.offerId === b.offerId &&
    a.templateVersionId === b.templateVersionId && a.categoryId === b.categoryId;
}

function compatible(s: Snapshot, line: FrozenSlaLine) {
  return (!Object.hasOwn(s, "order_line_id") || s.order_line_id === line.id) &&
    (!Object.hasOwn(s, "service_group_id") || (line.serviceGroupId !== null && s.service_group_id === line.serviceGroupId)) &&
    (!Object.hasOwn(s, "service_code") || s.service_code === line.serviceType) &&
    (!Object.hasOwn(s, "service_type") || s.service_type === line.serviceType) &&
    (!Object.hasOwn(s, "offer_id") || s.offer_id === line.offerId) &&
    (!Object.hasOwn(s, "template_version_id") || s.template_version_id === line.templateVersionId) &&
    (!Object.hasOwn(s, "category_id") || s.category_id === line.categoryId) &&
    (!Object.hasOwn(s, "quantity") || positive(s.quantity));
}

/**
 * Read only the frozen promise. An unknown identity or duration is not a
 * three-day SLA. Calendar execution limits belong to the deadline calculator.
 */
export function resolveFrozenLineSlaDays(
  snapshotLines: unknown,
  line: FrozenSlaLine,
  orderLines: readonly FrozenSlaLine[],
): number | null {
  if (!Array.isArray(snapshotLines) || !snapshotLines.length || !validLine(line) ||
      !Array.isArray(orderLines) || !orderLines.length) return null;
  const byId = new Map<string, FrozenSlaLine>();
  for (const current of orderLines) {
    if (!validLine(current) || byId.has(current.id)) return null;
    byId.set(current.id, current);
  }
  const target = byId.get(line.id);
  if (!target || !homogeneous(target, line) || target.serviceGroupId !== line.serviceGroupId ||
      target.quantity !== line.quantity) return null;
  const rows: Snapshot[] = [];
  for (const row of snapshotLines) {
    if (!row || typeof row !== "object" || Array.isArray(row)) return null;
    rows.push(row);
  }

  // A line and its group must point to the same unique frozen row. A second
  // competing anchor is a conflict even if both rows claim the same duration.
  if (rows.some(s => Object.hasOwn(s, "order_line_id") || Object.hasOwn(s, "service_group_id"))) {
    const matches = rows.filter(s => s.order_line_id === line.id ||
      (line.serviceGroupId !== null && s.service_group_id === line.serviceGroupId));
    if (matches.length !== 1) return null;
    const match = matches[0]!;
    if (Object.hasOwn(match, "service_group_id") &&
        orderLines.some(other => other.id !== line.id && other.serviceGroupId === line.serviceGroupId)) return null;
    // Accepted scope amendments can change quantity without changing the line.
    const compareSizeMatches = line.serviceType !== "compare" ||
      !Object.hasOwn(match, "quantity") || match.quantity === line.quantity;
    return compatible(match, line) && compareSizeMatches && positive(match.business_days) ? match.business_days : null;
  }

  // Only wholly unkeyed legacy snapshots qualify. A lone offer used to carry
  // the service identity even without a service_code.
  if (orderLines.length === 1 && rows.length === 1) {
    const only = rows[0]!;
    if (!Object.hasOwn(only, "service_code") && !Object.hasOwn(only, "service_type") &&
        !Object.hasOwn(only, "offer_id")) return null;
    return compatible(only, line) && (only.quantity === undefined || only.quantity === line.quantity)
      && positive(only.business_days) ? only.business_days : null;
  }

  // Older multi-supplier orders may have one aggregate per service. Prove
  // complete coverage, homogeneous scope and the exact count for each service.
  const services = new Map<string, { line: FrozenSlaLine; quantity: number }>();
  for (const current of orderLines) {
    const prior = services.get(current.serviceType);
    if (prior && !homogeneous(prior.line, current)) return null;
    const quantity = (prior?.quantity ?? 0) + current.quantity;
    if (!positive(quantity)) return null;
    services.set(current.serviceType, { line: current, quantity });
  }
  if (rows.length !== services.size) return null;
  let days: number | null = null;
  for (const row of rows) {
    const service = row.service_code ?? row.service_type;
    if (!identifier(service)) return null;
    const scope = services.get(service);
    if (!scope || !compatible(row, scope.line) || row.quantity !== scope.quantity || !positive(row.business_days)) return null;
    if (service === line.serviceType) days = row.business_days;
    services.delete(service);
  }
  return days;
}
