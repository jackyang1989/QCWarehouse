import { z } from "zod";
import type { DB } from "../db";
import { audit, guard, lock, one, role, type Actor } from "./common";
import { assertWarehouseAccess } from "./label-templates";
import { purchasedCartonInspection } from "./visual-inspection-execution";

export const createCartonInspectionSchema = z.object({
  order_line_id: z.string().uuid(),
  package_id: z.string().uuid(),
  confirm_outer_carton: z.literal(true),
}).strict();

export async function createCartonInspection(db: DB, actor: Actor, input: z.infer<typeof createCartonInspectionSchema>) {
  role(actor, "receiver", "warehouse_admin", "super_admin");
  const initial = await one(db, "SELECT org_id FROM order_lines WHERE id=$1", [input.order_line_id]);
  await lock(db, "org:" + initial.org_id);
  const line = await one(db, `SELECT l.org_id,l.order_id,l.template_version_id,l.attributes,
      l.options->>'service_group_id' AS service_group_id,o.commerce_cart_id,o.paid_at,o.state,o.sla_due_at
    FROM order_lines l JOIN orders o ON o.id=l.order_id WHERE l.id=$1 FOR UPDATE OF o`, [input.order_line_id]);
  const purchase = purchasedCartonInspection(line.attributes);
  guard(line.commerce_cart_id && line.paid_at && purchase?.purchased_quantity &&
    ["awaiting_samples", "samples_ready", "queued", "inspecting"].includes(line.state),
    "CARTON_INSPECTION_UNAVAILABLE", "This order line has no active purchased outer carton inspection.", 409);

  const carton = await one(db, `SELECT p.id,p.code,p.org_id,p.advice_id,p.state,
      COALESCE(p.warehouse_id,sl.warehouse_id) AS warehouse_id
    FROM packages p LEFT JOIN storage_locations sl ON sl.id=p.location_id WHERE p.id=$1 FOR UPDATE OF p`, [input.package_id]);
  await assertWarehouseAccess(db, actor, carton.warehouse_id);
  guard(carton.org_id === line.org_id && carton.state === "checked_in",
    "CARTON_SCOPE_MISMATCH", "Select an actual matched carton received for this customer.", 409);
  const matches = await one<{ allowed: boolean }>(db, `SELECT (
    EXISTS (
      SELECT 1 FROM warehouse_items w
      WHERE w.package_id=$1 AND w.org_id=$2 AND w.parent_item_id IS NULL AND w.custody_state IN ('received','stored')
      AND (w.service_group_id=$3 OR EXISTS (
        SELECT 1 FROM order_line_item_links a WHERE a.item_id=w.id AND a.order_line_id=$4 AND a.unlinked_at IS NULL
      ))
    ) OR EXISTS (
      SELECT 1 FROM parcel_group_bindings b WHERE b.advice_id=$5 AND b.org_id=$2 AND b.order_id=$6
        AND (b.order_line_id=$4 OR (b.order_line_id IS NULL AND b.service_group_id=$3))
    ) OR (
      EXISTS (SELECT 1 FROM advice_orders WHERE advice_id=$5 AND order_id=$6 AND org_id=$2)
      AND NOT EXISTS (SELECT 1 FROM order_lines WHERE order_id=$6 AND id<>$4)
      AND NOT EXISTS (SELECT 1 FROM advice_orders WHERE advice_id=$5 AND order_id<>$6)
    )
  ) AS allowed`, [carton.id, line.org_id, line.service_group_id, input.order_line_id, carton.advice_id, line.order_id]);
  guard(matches.allowed, "CARTON_SCOPE_MISMATCH", "The received carton is not attributed to this order line.", 409);

  const prior = (await db.query<{ id: string; order_line_id: string }>(`SELECT id,order_line_id FROM inspection_tasks
    WHERE carton_package_id=$1 AND state<>'VOID'`, [carton.id])).rows[0];
  if (prior) {
    guard(prior.order_line_id === input.order_line_id, "CARTON_SCOPE_MISMATCH", "This carton is already assigned to another order line.", 409);
    return { id: prior.id, carton_code: carton.code };
  }

  const { count } = await one<{ count: number }>(db, `SELECT count(*)::int AS count FROM inspection_tasks
    WHERE order_line_id=$1 AND carton_package_id IS NOT NULL AND state<>'VOID'`, [input.order_line_id]);
  guard(count < purchase.purchased_quantity, "CARTON_SCOPE_EXHAUSTED", "All purchased cartons already have inspection tasks.", 409);
  const task = await one<{ id: string }>(db, `INSERT INTO inspection_tasks
    (order_line_id,template_version_id,carton_package_id,warehouse_id,state,compiled_modules)
    VALUES ($1,$2,$3,$4,'READY',ARRAY['M08']) RETURNING id`,
  [input.order_line_id, line.template_version_id, carton.id, carton.warehouse_id]);
  if (carton.warehouse_id) {
    await db.query(`INSERT INTO dispatch_work_items
      (warehouse_id,task_domain,source_entity_id,inspection_task_id,required_role,sla_due_at,created_by)
      VALUES ($1,'inspection',$2::text,$2::uuid,'inspector',$3,$4)`, [carton.warehouse_id, task.id, line.sla_due_at, actor.id]);
  }
  await audit(db, actor, "register_carton_inspection", "inspection_tasks", task.id,
    { order_line_id: input.order_line_id, carton_package_id: carton.id });
  return { id: task.id, carton_code: carton.code };
}
