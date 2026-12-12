/** Staff-only navigation. Authorization is enforced by the target page and handler. */
export function staffTrackingRecordPath(id: unknown): string | null {
  return typeof id === "string" && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(id)
    ? `/admin/logistics/${id.toLowerCase()}` : null;
}
