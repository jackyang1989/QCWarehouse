// The ticket response has no inquiry ID. A search hit alone is never a link.
type Source = { ticket_id: string; ticket_public_no: string };
type Reference = Source & { id: string; public_no: string };
const id = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/;

function source(ticket: string, ticketId: string): Source | false {
  return /^C-[1-9]\d{4}$/.test(ticket) && id.test(ticketId)
    ? {ticket_public_no: ticket, ticket_id: ticketId} : false;
}

export function inquiryHref(ticket: string, ticketId: string) {
  return source(ticket, ticketId) ? "/admin/inquiries?" + new URLSearchParams({ticket, ticket_id: ticketId}) : null;
}

// null: regular desk. false: bad reference, not permission to open the full list.
export function inquirySource(params: Pick<URLSearchParams, "getAll">) {
  const ticket = params.getAll("ticket"), ticketId = params.getAll("ticket_id");
  if (!ticket.length && !ticketId.length) return null;
  return ticket.length === 1 && ticketId.length === 1 && source(ticket[0], ticketId[0]);
}

export function linkedInquiry<T extends Reference>(rows: T[], from: Source) {
  const matches = rows.filter(row => row.ticket_id === from.ticket_id || row.ticket_public_no === from.ticket_public_no);
  const row = matches[0];
  if (matches.length !== 1 || row.ticket_id !== from.ticket_id || row.ticket_public_no !== from.ticket_public_no
    || !id.test(row.id) || !/^INQ-[1-9]\d{4}$/.test(row.public_no)) return null;
  return rows.some(other => other !== row && (other.id === row.id || other.public_no === row.public_no)) ? null : row;
}

export function sameInquiry(row: Reference, detail?: Reference) {
  return !!detail && row.id === detail.id && row.public_no === detail.public_no
    && row.ticket_id === detail.ticket_id && row.ticket_public_no === detail.ticket_public_no;
}
