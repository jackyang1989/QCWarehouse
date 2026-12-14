const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;

// Deep links select an existing scoped read, never a different action. The
// handover API still verifies the indicated warehouse and work item.
export function shiftHandoverEntry(search: Pick<URLSearchParams, "get"> | null | undefined): string {
  const warehouse = search?.get("warehouse_id");
  const work = search?.get("work_item_id");
  if (!warehouse || !uuid.test(warehouse)) return "";
  const params = new URLSearchParams({ warehouse_id: warehouse.toLowerCase() });
  if (work && uuid.test(work)) params.set("work_item_id", work.toLowerCase());
  return params.toString();
}
