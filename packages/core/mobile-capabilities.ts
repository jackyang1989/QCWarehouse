// Pure eligibility only. The workbench still enforces session, site, mode,
// device and business controls on every operation.
export type MobileCapabilities = {
  fixed_capture_station: { enabled: boolean; ready: boolean; reason: string };
  scan_lookup: { enabled: boolean; waybill_lookup_enabled: boolean; ready: boolean; reason: string };
  receiving_intake: { enabled: boolean; ready: boolean; reason: string };
  exception_report: {
    enabled: boolean;
    receiving_exception_enabled: boolean;
    incident_report_enabled: boolean;
    ready: boolean;
    reason: string;
  };
  inbox_notifications: { enabled: boolean; ready: boolean; reason: string };
  inventory_putaway_move: { enabled: boolean; ready: boolean; reason: string };
  stocktake: { enabled: boolean; ready: boolean; approval_pc_sod_only: true; reason: string };
  picking_packing: { enabled: boolean; ready: boolean; reason: string };
  outbound_handover: {
    enabled: boolean;
    waybill_register_enabled: boolean;
    handover_scan_enabled: boolean;
    ready: boolean;
    reason: string;
  };
};

export function deriveMobileCapabilities(
  liveRoles: readonly string[],
  effectivePermissions: readonly string[] = [],
): MobileCapabilities {
  const hasRole = (...allowed: string[]) => allowed.some((r) => liveRoles.includes(r));
  const hasPerm = (...perms: string[]) => perms.some((p) => effectivePermissions.includes(p));

  const canFixed =
    hasRole("inspector", "receiver", "warehouse_admin", "super_admin") ||
    hasPerm("qc.execute", "qc.upload_evidence", "warehouse.identify", "warehouse.intake");
  const canScan = hasRole("receiver", "inspector", "reviewer", "warehouse_admin", "super_admin");
  const canWaybillScan = hasRole("receiver", "warehouse_admin", "super_admin");
  // Strictly matches intake.ts/receiving-workbench.ts continuousCheckInParcel preset-role requirement:
  const canReceive = hasRole("receiver", "warehouse_admin");
  const canReceivingException = hasRole("receiver", "warehouse_admin");
  const canIncidentReport = hasRole("receiver", "warehouse_admin", "support", "super_admin");
  const canException = canReceivingException || canIncidentReport;
  // Matches READ_STAFF_ROLES in communications.ts:
  const canInbox = hasRole(
    "receiver",
    "inspector",
    "reviewer",
    "warehouse_admin",
    "support",
    "super_admin",
    "template_admin",
    "finance",
  );

  // TASK-214B unlocked real consumers strictly matching underlying permission/role guards (supporting custom RBAC roles per COM03):
  const canPutawayMove = hasPerm("warehouse.move") || hasRole("receiver", "warehouse_admin", "super_admin");
  const canStocktakeEntry = hasRole("receiver", "warehouse_admin", "super_admin");
  const canPickPack = hasPerm("logistics.pick_pack") || hasRole("warehouse_admin", "super_admin");
  const canWaybillRegister = hasPerm("logistics.dispatch") || hasRole("warehouse_admin", "super_admin");
  const canHandoverScan = hasPerm("logistics.handover") || hasRole("warehouse_admin", "super_admin");
  const canOutboundHandover = canWaybillRegister || canHandoverScan;

  return {
    fixed_capture_station: {
      enabled: canFixed,
      ready: true,
      reason: canFixed
        ? "Authorized for fixed PC-linked capture station mode."
        : "Role lacks capture station permission.",
    },
    scan_lookup: {
      enabled: canScan,
      waybill_lookup_enabled: canWaybillScan,
      ready: true,
      reason: canScan
        ? canWaybillScan
          ? "Authorized for live barcode, parcel, item, bin, and inbound waybill lookup."
          : "Authorized for package, item, reference seal, and bin lookup (waybills require receiver/warehouse_admin/super_admin)."
        : "Role lacks warehouse scan permission.",
    },
    receiving_intake: {
      enabled: canReceive,
      ready: true,
      reason: canReceive
        ? "Authorized for continuous receiving check-in."
        : "Role lacks physical receiving dock operator role (receiver / warehouse_admin).",
    },
    exception_report: {
      enabled: canException,
      receiving_exception_enabled: canReceivingException,
      incident_report_enabled: canIncidentReport,
      ready: true,
      reason: canReceivingException
        ? "Authorized for parcel receiving exceptions and item incident reporting."
        : canIncidentReport
          ? "Authorized for item-level warehouse incident reporting (parcel receiving exceptions require receiver/warehouse_admin)."
          : "Role lacks incident/exception filing permission.",
    },
    inbox_notifications: {
      enabled: canInbox,
      ready: true,
      reason: canInbox ? "Authorized for staff inbox & todo deep links." : "No active staff role for inbox access.",
    },
    inventory_putaway_move: {
      enabled: canPutawayMove,
      ready: true,
      reason: canPutawayMove
        ? "Authorized for live mobile putaway and bin movement (enforces freeze, capacity, and warehouse scope)."
        : "Role lacks warehouse.move permission for mobile putaway/move.",
    },
    stocktake: {
      enabled: canStocktakeEntry,
      ready: true,
      approval_pc_sod_only: true,
      reason: canStocktakeEntry
        ? "Authorized for mobile stocktake item scanning & submission (independent SoD discrepancy approval remains PC-only on /wh/stocktakes)."
        : "Role lacks warehouse stocktake entry permission.",
    },
    picking_packing: {
      enabled: canPickPack,
      ready: true,
      reason: canPickPack
        ? "Authorized for mobile pick scanning (with mis-pick audit), carton packing, and carton sealing."
        : "Role lacks logistics.pick_pack permission for mobile picking and packing.",
    },
    outbound_handover: {
      enabled: canOutboundHandover,
      waybill_register_enabled: canWaybillRegister,
      handover_scan_enabled: canHandoverScan,
      ready: true,
      reason: canOutboundHandover
        ? "Authorized for live mobile carton waybill registration and carrier handover scan (enforces payment & freeze release guards)."
        : "Role lacks logistics.dispatch / logistics.handover permission.",
    },
  };
}
