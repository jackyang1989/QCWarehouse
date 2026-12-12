import type { DB } from "../db";
import { getCommercialApprovalOverview } from "./commercial-approval";
import { one, role, type Actor } from "./common";
import { recoveryObjective } from "./deployment-health";
import { evaluateOpeningReadinessMatrix, listLegalEntities, listMerchantInstances } from "./legal-merchants";

// Read existing authorities. The checklist cannot approve commercial terms,
// change intake policy or assert a live provider is connected.
export async function openingSetup(db: DB, actor: Actor) {
  role(actor, "super_admin");
  const readiness = await evaluateOpeningReadinessMatrix(db, actor);
  const commercial = await getCommercialApprovalOverview(db, actor);
  const counts = await one(db, `SELECT
    (SELECT count(*)::int FROM warehouses WHERE status='active') AS warehouses,
    (SELECT count(*)::int FROM storage_locations WHERE active) AS locations,
    (SELECT count(*)::int FROM workstations w JOIN warehouses a ON a.id=w.warehouse_id AND a.status='active'
      WHERE w.status='active') AS workstations,
    (SELECT count(*)::int FROM warehouse_devices d JOIN warehouses a ON a.id=d.warehouse_id AND a.status='active'
      WHERE d.approval_status='approved' AND d.online_status='online') AS devices,
    (SELECT count(*)::int FROM staff_roles r JOIN users u ON u.id=r.user_id JOIN staff_profiles p ON p.user_id=u.id
      WHERE u.status='active' AND r.role='reviewer' AND p.employment_status='active'
      AND p.account_security_status='active' AND p.mfa_enrolled_at IS NOT NULL AND r.user_id<>$1) AS other_reviewers,
    (SELECT count(*)::int FROM staff_roles r JOIN users u ON u.id=r.user_id JOIN staff_profiles p ON p.user_id=u.id
      WHERE u.status='active' AND r.role='super_admin' AND p.employment_status='active'
      AND p.account_security_status='active' AND p.mfa_enrolled_at IS NOT NULL AND r.user_id<>$1) AS other_admins,
    (SELECT count(*)::int FROM pricing_book_versions WHERE state='PUBLISHED') AS price_versions,
    (SELECT count(*)::int FROM shipping_rate_versions WHERE effective_at<=now()) AS freight_versions,
    (SELECT count(*)::int FROM storage_instances WHERE storage_role='primary' AND visibility_scope='private_evidence'
      AND lifecycle_state='active' AND allow_reads AND allow_new_writes) AS private_stores,
    (SELECT value FROM app_config WHERE key='site.accepting_orders') AS order_switch,
    (SELECT value FROM app_config WHERE key='site.maintenance_mode') AS maintenance_switch`, [actor.id]);
  return {
    readiness, counts, ...(await listLegalEntities(db,actor)), ...(await listMerchantInstances(db,actor)),
    recovery: await recoveryObjective(db, true),
    commercial: { status: commercial.effective_commercial_status, prerequisites_met: commercial.all_prerequisites_met,
      missing: commercial.missing_prerequisites.map(({domain, code}) => ({ domain, code })),
      production: commercial.production_release_state },
  };
}
