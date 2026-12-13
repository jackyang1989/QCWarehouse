// A support link is a request to focus a row, not authority to retrieve a
// statement. Resolve it only after the existing customer read returns its list.
export function billingStatementReference(value: unknown): string | null {
  return typeof value === "string" && /^[A-Za-z0-9][A-Za-z0-9-]{2,63}$/.test(value) ? value : null;
}

export function billingStatementHref(value: unknown): string | null {
  const ref = billingStatementReference(value);
  return ref ? "/account/billing?" + new URLSearchParams({ statement: ref }) : null;
}

export function billingStatementRowId(id: unknown): string | undefined {
  return typeof id === "string" && /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(id) ? "billing-statement-" + id : undefined;
}

export function ownedBillingStatementTarget(
  value: unknown,
  statements: readonly { id?: unknown; statement_no?: unknown }[],
): string | undefined {
  const ref = billingStatementReference(value);
  if (!ref) return undefined;
  const matches = statements.filter(s => s.statement_no === ref);
  return matches.length === 1 ? billingStatementRowId(matches[0].id) : undefined;
}
