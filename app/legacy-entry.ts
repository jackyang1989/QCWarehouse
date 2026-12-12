const ticketId = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const reportCode = /^[A-Za-z0-9_-]{1,128}$/;

export function knownLegacyEntry(path: string): boolean {
  if (path === "/sample-report" || path === "/zh/sample-report") return true;
  const ticket = path.match(/^\/support\/([^/]+)$/);
  if (ticket) return ticketId.test(ticket[1]);
  const report = path.match(/^\/report-verify\/([^/]+)$/);
  return report ? reportCode.test(report[1]) : false;
}

export function sampleReportEntry(locale: "zh-CN" | "en-US") {
  return redirectTo(locale === "zh-CN" ? "/zh/report-guide" : "/report-guide");
}

export function reportVerificationEntry(code: string) {
  return reportCode.test(code) ? redirectTo(`/verify/report/${code}`) : new Response(null, {status:404});
}

export function customerTicketEntry(id: string) {
  // The current customer-case route owns sign-in, authorization and data reads.
  // This compatibility entry never loads either ticket data or user details.
  return ticketId.test(id) ? redirectTo(`/support/cases/${id}`) : new Response(null, {status:404});
}

function redirectTo(path: string) {
  return new Response(null, {status:308,headers:{
    Location:path,"Cache-Control":"private, no-store","X-Robots-Tag":"noindex","Referrer-Policy":"no-referrer",
  }});
}
