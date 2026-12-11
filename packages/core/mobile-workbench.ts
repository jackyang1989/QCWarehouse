import { z } from "zod";
import { pool, transaction, type DB } from "../db";
import { audit, guard, lock, one, Problem, uuid, type Actor } from "./common";
import { listStaffInbox, markStaffInboxRead } from "./communications";
import { executePutawayMove } from "./compare-golden-desk";
import { assertWarehouseAccess, resolveScopedWarehouses } from "./label-templates";
import { scanWarehouseCode } from "./labels";
import {
  handoverCartonByScanIsolated,
  registerManualCartonWaybillIsolated,
} from "./outbound-handover";
import {
  listStaffPickPackJobs,
  MisPickError,
  recordPickScan,
  recordPickScanIsolated,
  sealPackCarton,
  upsertPackCarton,
} from "./outbound-packing";
import { computeEffectiveStaffPermissions } from "./rbac-admin";
import { continuousCheckInParcel, recordReceivingException } from "./receiving-workbench";
import { createIncident, scanStocktakeItem, submitStocktake } from "./storage";

export const TERMINAL_MODES = ["fixed_capture_station", "handheld_mobile"] as const;
export type MobileTerminalMode = (typeof TERMINAL_MODES)[number];

export const MOBILE_INVENTORY_ACTIONS = [
  "putaway",
  "move",
  "stocktake",
  "pick",
  "pack",
  "seal",
  "waybill",
  "handover",
] as const;

const switchModeSchema = z.object({
  mode: z.enum(TERMINAL_MODES),
  device_id: z.string().uuid().optional(),
  warehouse_id: z.string().uuid().optional(),
  release_active_lease: z.boolean().default(false),
  handoff_reason: z.string().trim().min(2).max(300).optional(),
}).strict();

const scanInputSchema = z.object({
  code: z.string().trim().min(2).max(120),
  carrier_code: z.string().trim().min(1).max(40).optional(),
  warehouse_id: z.string().uuid().optional(),
}).strict();

const mobileExceptionSchema = z.object({
  package_id: z.string().uuid().optional(),
  warehouse_id: z.string().uuid().optional(),
  revision: z.number().int().positive().optional(),
  exception_type: z.enum([
    "unmatched_parcel",
    "wrong_item",
    "overage_uncommissioned",
    "shortage_confirmed",
    "damaged_outer",
    "damaged_item",
    "missing_component",
    "duplicate_waybill_scan",
    "mislabelled_item",
  ]).optional(),
  item_id: z.string().uuid().optional(),
  item_code: z.string().trim().min(2).max(64).optional(),
  order_id: z.string().uuid().optional(),
  kind: z.enum(["damage", "loss", "wrong_inspection"]).default("damage"),
  note: z.string().trim().min(4).max(1000),
  evidence_media_ids: z.array(z.string().uuid()).max(12).optional(),
}).strict();

const mobilePutawayMoveSchema = z.object({
  item_id: z.string().uuid().optional(),
  item_code: z.string().trim().min(2).max(64).optional(),
  location_id: z.string().uuid().optional(),
  location_code: z.string().trim().min(2).max(64).optional(),
  container_id: z.string().uuid().nullable().optional(),
  warehouse_id: z.string().uuid().optional(),
  reason: z.string().trim().max(300).optional(),
  weight_g: z.number().int().min(1).max(500000).optional(),
  action_label: z.enum(["putaway", "move"]).default("putaway"),
}).strict();

const mobileStocktakeScanSchema = z.object({
  stocktake_id: z.string().uuid(),
  item_id: z.string().uuid().optional(),
  item_code: z.string().trim().min(2).max(64).optional(),
  actual_location: z.string().trim().max(120).nullable().optional(),
  status: z.enum(["matched", "relocated", "missing", "found"]),
  note: z.string().trim().max(500).optional(),
  evidence_ids: z.array(z.string().uuid()).max(12).optional(),
  warehouse_id: z.string().uuid().optional(),
}).strict().refine((v) => Boolean(v.item_id || v.item_code), "item_id or item_code is required.");

const mobileStocktakeSubmitSchema = z.object({
  stocktake_id: z.string().uuid(),
  reason: z.string().trim().max(500).optional(),
}).strict();

const mobilePickScanSchema = z.object({
  job_id: z.string().uuid(),
  scanned_code: z.string().trim().min(2).max(120),
  expected_item_id: z.string().uuid().optional(),
  warehouse_id: z.string().uuid().optional(),
  note: z.string().trim().max(500).optional(),
}).strict();

const mobilePackCartonSchema = z.object({
  job_id: z.string().uuid(),
  warehouse_id: z.string().uuid().optional(),
  payload: z.record(z.string(), z.unknown()),
}).strict();

const mobileSealCartonSchema = z.object({
  job_id: z.string().uuid(),
  carton_id: z.string().uuid(),
  warehouse_id: z.string().uuid().optional(),
  payload: z.record(z.string(), z.unknown()),
}).strict();

const mobileCartonDispatchSchema = z.object({
  job_id: z.string().uuid(),
  carton_id: z.string().uuid(),
  warehouse_id: z.string().uuid().optional(),
  payload: z.record(z.string(), z.unknown()),
}).strict();

const offlineDraftItemSchema = z.object({
  client_draft_id: z.string().trim().min(4).max(120),
  draft_kind: z.enum([
    "scan_note",
    "receiving_intake",
    "exception_report",
    "putaway_move",
    "stocktake_scan",
    "pick_scan",
  ]),
  warehouse_id: z.string().uuid().optional(),
  expected_revision: z.number().int().positive().optional(),
  payload: z.record(z.string(), z.unknown()),
}).strict();

const offlineSyncSchema = z.object({
  drafts: z.array(offlineDraftItemSchema).min(1).max(25),
}).strict();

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

async function persistOutOfBandMobileRevocation(userId: string, reason: string) {
  // Run on standalone pool connection so 403 transaction rollbacks cannot restore revoked sessions/leases.
  await Promise.all([
    pool.query(
      `UPDATE mobile_terminal_sessions
       SET status = 'revoked', ended_at = coalesce(ended_at, now()), end_reason = $2, updated_at = now()
       WHERE user_id = $1 AND status = 'active'`,
      [userId, reason],
    ),
    pool.query(
      `UPDATE device_control_leases
       SET status = 'revoked', ended_at = coalesce(ended_at, now()), end_reason = $2
       WHERE holder_user_id = $1 AND status = 'active'`,
      [userId, reason],
    ),
  ]).catch(() => undefined);
}

export async function resolveLiveMobileAuthContext(db: DB, actor: Actor, sessionHash: string) {
  guard(actor.kind === "staff", "FORBIDDEN", "Staff session required.", 403);
  const userRow = (
    await db.query<{ id: string; status: string; auth_version: number }>(
      `SELECT id, status, auth_version FROM users WHERE id = $1`,
      [actor.id],
    )
  ).rows[0];
  const sessRow = sessionHash
    ? (
        await db.query<{ id: string; kind: string; auth_version: number; revoked_at: Date | null; expires_at: Date }>(
          `SELECT id, kind, auth_version, revoked_at, expires_at FROM sessions WHERE token_hash = $1 AND user_id = $2`,
          [sessionHash, actor.id],
        )
      ).rows[0]
    : undefined;
  const profileRow = (
    await db.query<{ employment_status: string; account_security_status: string }>(
      `SELECT employment_status, account_security_status FROM staff_profiles WHERE user_id = $1`,
      [actor.id],
    )
  ).rows[0];
  const liveRoles = (
    await db.query<{ role: string }>(`SELECT role FROM staff_roles WHERE user_id = $1 ORDER BY role ASC`, [actor.id])
  ).rows.map((r) => r.role);
  const activeCustomCount = (
    await db.query<{ n: number }>(
      `SELECT count(*)::int AS n
       FROM staff_custom_role_assignments a
       JOIN rbac_roles r ON r.id = a.role_id
       WHERE a.user_id = $1 AND r.status = 'active'`,
      [actor.id],
    )
  ).rows[0]?.n ?? 0;

  const sessionInvalid = Boolean(
    !userRow ||
      userRow.status !== "active" ||
      (sessionHash &&
        (!sessRow ||
          sessRow.kind !== "staff" ||
          sessRow.revoked_at !== null ||
          new Date(sessRow.expires_at).getTime() <= Date.now() ||
          sessRow.auth_version !== userRow.auth_version)) ||
      (profileRow && (profileRow.employment_status !== "active" || profileRow.account_security_status !== "active")) ||
      (liveRoles.length === 0 && activeCustomCount === 0),
  );

  if (sessionInvalid) {
    await persistOutOfBandMobileRevocation(actor.id, "live_auth_revocation");
    guard(false, "MOBILE_SESSION_REVOKED", "Mobile terminal session revoked or staff permissions removed.", 403);
  }

  const liveActor: Actor = { ...actor, roles: liveRoles };
  const effective = await computeEffectiveStaffPermissions(db, liveActor);
  const capabilities = deriveMobileCapabilities(liveRoles, effective.permissions);
  const scopedWarehouseIds = await resolveScopedWarehouses(db, liveActor);

  // Immediately revoke stale active sessions/leases if role or warehouse scope was downgraded while logged in.
  if (!capabilities.fixed_capture_station.enabled) {
    await db.query(
      `UPDATE mobile_terminal_sessions
       SET status = 'revoked', ended_at = coalesce(ended_at, now()), end_reason = 'permission_downgrade', updated_at = now()
       WHERE user_id = $1 AND status = 'active' AND mode = 'fixed_capture_station'`,
      [liveActor.id],
    );
    await db.query(
      `UPDATE device_control_leases
       SET status = 'revoked', ended_at = coalesce(ended_at, now()), end_reason = 'permission_downgrade'
       WHERE holder_user_id = $1 AND status = 'active'`,
      [liveActor.id],
    );
  }
  if (scopedWarehouseIds !== null) {
    await db.query(
      `UPDATE mobile_terminal_sessions
       SET status = 'revoked', ended_at = coalesce(ended_at, now()), end_reason = 'warehouse_scope_downgrade', updated_at = now()
       WHERE user_id = $1
         AND status = 'active'
         AND warehouse_id IS NOT NULL
         AND NOT (warehouse_id = ANY($2::uuid[]))`,
      [liveActor.id, scopedWarehouseIds],
    );
    await db.query(
      `UPDATE device_control_leases l
       SET status = 'revoked', ended_at = coalesce(ended_at, now()), end_reason = 'warehouse_scope_downgrade'
       FROM warehouse_devices d
       WHERE l.device_id = d.id
         AND l.holder_user_id = $1
         AND l.status = 'active'
         AND NOT (d.warehouse_id = ANY($2::uuid[]))`,
      [liveActor.id, scopedWarehouseIds],
    );
  }

  const warehouses = (
    await db.query<{ id: string; warehouse_code: string; name_zh: string; name_en: string; status: string }>(
      `SELECT id, warehouse_code, name_zh, name_en, status
       FROM warehouses
       WHERE status = 'active'
         AND ($1::uuid[] IS NULL OR id = ANY($1::uuid[]))
       ORDER BY warehouse_code ASC`,
      [scopedWarehouseIds],
    )
  ).rows;

  return {
    liveActor,
    authGeneration: userRow.auth_version,
    effectivePermissions: effective.permissions,
    capabilities,
    scopedWarehouseIds,
    authorizedWarehouses: warehouses,
  };
}

async function assertMobileWarehouseScope(db: DB, actor: Actor, warehouseId: string | null | undefined) {
  if (!warehouseId) return;
  try {
    await assertWarehouseAccess(db, actor, warehouseId);
  } catch {
    guard(
      false,
      "MOBILE_WAREHOUSE_SCOPE_DENIED",
      "Staff account does not have mobile access to the requested warehouse.",
      403,
    );
  }
}

async function assertHandheldModeReady(db: DB, userId: string) {
  const activeFixedSession = (
    await db.query<{ id: string }>(
      `SELECT id FROM mobile_terminal_sessions WHERE user_id = $1 AND status = 'active' AND mode = 'fixed_capture_station' LIMIT 1`,
      [userId],
    )
  ).rows[0];
  const activeLease = (
    await db.query<{ id: string }>(
      `SELECT id FROM device_control_leases WHERE holder_user_id = $1 AND status = 'active' AND expires_at > now() LIMIT 1`,
      [userId],
    )
  ).rows[0];
  guard(
    !activeFixedSession && !activeLease,
    "MOBILE_MODE_HANDOFF_REQUIRED",
    "Terminal is in fixed capture station mode or holds an active PC device lease; switch to handheld_mobile with release_active_lease: true before handheld actions.",
    409,
  );
}

async function resolveItemRowWithWarehouse(
  db: DB,
  itemId?: string,
  itemCode?: string,
): Promise<{ id: string; code: string; warehouse_id: string | null } | undefined> {
  if (itemId) {
    return (
      await db.query<{ id: string; code: string; warehouse_id: string | null }>(
        `SELECT w.id, w.code, coalesce(sl.warehouse_id, p.warehouse_id) AS warehouse_id
         FROM warehouse_items w
         LEFT JOIN packages p ON p.id = w.package_id
         LEFT JOIN storage_locations sl ON sl.id = w.location_id
         WHERE w.id = $1`,
        [itemId],
      )
    ).rows[0];
  }
  if (itemCode?.trim()) {
    return (
      await db.query<{ id: string; code: string; warehouse_id: string | null }>(
        `SELECT w.id, w.code, coalesce(sl.warehouse_id, p.warehouse_id) AS warehouse_id
         FROM warehouse_items w
         LEFT JOIN packages p ON p.id = w.package_id
         LEFT JOIN storage_locations sl ON sl.id = w.location_id
         WHERE upper(w.code) = upper($1)`,
        [itemCode.trim()],
      )
    ).rows[0];
  }
  return undefined;
}

async function resolveLocationRowWithWarehouse(
  db: DB,
  locationRef: string,
): Promise<{ id: string; code: string; warehouse_id: string | null } | undefined> {
  const trimmed = locationRef.trim();
  if (/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(trimmed)) {
    return (
      await db.query<{ id: string; code: string; warehouse_id: string | null }>(
        `SELECT id, code, warehouse_id FROM storage_locations WHERE id = $1`,
        [trimmed],
      )
    ).rows[0];
  }
  return (
    await db.query<{ id: string; code: string; warehouse_id: string | null }>(
      `SELECT id, code, warehouse_id FROM storage_locations WHERE upper(code) = upper($1)`,
      [trimmed],
    )
  ).rows[0];
}

async function resolveScanTargetWarehouseId(db: DB, scanResult: Record<string, unknown>, rawCode: string): Promise<string | null> {
  const kind = typeof scanResult.kind === "string" ? scanResult.kind : "";
  if (kind === "package" && typeof scanResult.package_id === "string") {
    return (
      await db.query<{ warehouse_id: string | null }>(`SELECT warehouse_id FROM packages WHERE id = $1`, [scanResult.package_id])
    ).rows[0]?.warehouse_id ?? null;
  }
  if (kind === "item" && typeof scanResult.item_id === "string") {
    return (await resolveItemRowWithWarehouse(db, scanResult.item_id))?.warehouse_id ?? null;
  }
  if (kind === "reference_seal" && typeof scanResult.item_code === "string") {
    return (await resolveItemRowWithWarehouse(db, undefined, scanResult.item_code))?.warehouse_id ?? null;
  }
  if (kind === "location") {
    const locId = typeof scanResult.location_id === "string" ? scanResult.location_id : null;
    return (await resolveLocationRowWithWarehouse(db, locId ?? rawCode))?.warehouse_id ?? null;
  }
  if (kind === "outbound_waybill" && typeof scanResult.shipment_id === "string") {
    return (
      await db.query<{ warehouse_id: string | null }>(
        `SELECT coalesce(db.warehouse_id, sl.warehouse_id, p.warehouse_id) AS warehouse_id
         FROM shipments s
         LEFT JOIN dispatch_batches db ON db.id = s.batch_id
         LEFT JOIN shipment_items si ON si.shipment_id = s.id
         LEFT JOIN warehouse_items w ON w.id = si.item_id
         LEFT JOIN packages p ON p.id = w.package_id
         LEFT JOIN storage_locations sl ON sl.id = w.location_id
         WHERE s.id = $1
         LIMIT 1`,
        [scanResult.shipment_id],
      )
    ).rows[0]?.warehouse_id ?? null;
  }
  if (kind === "waybill" && typeof scanResult.package_id === "string") {
    return (
      await db.query<{ warehouse_id: string | null }>(`SELECT warehouse_id FROM packages WHERE id = $1`, [scanResult.package_id])
    ).rows[0]?.warehouse_id ?? null;
  }
  return null;
}

async function resolveStocktakeWarehouseScope(db: DB, stocktakeId: string) {
  const stRow = (
    await db.query<{ id: string; scope: unknown }>(
      `SELECT id, scope FROM stocktakes WHERE id = $1`,
      [stocktakeId],
    )
  ).rows[0];
  guard(stRow, "NOT_FOUND", `Stocktake '${stocktakeId}' not found.`, 404);

  const scopeWhRows = (
    await db.query<{ warehouse_id: string | null }>(
      `WITH raw_locs AS (
         SELECT elem AS loc_txt
         FROM stocktakes s,
              jsonb_array_elements_text(
                CASE WHEN jsonb_typeof(s.scope->'location_ids') = 'array' THEN s.scope->'location_ids' ELSE '[]'::jsonb END
              ) AS elem
         WHERE s.id = $1
       ),
       scope_wh AS (
         SELECT sl.warehouse_id
         FROM raw_locs rl
         LEFT JOIN storage_locations sl
           ON rl.loc_txt ~ '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$'
          AND sl.id = rl.loc_txt::uuid
       ),
       item_wh AS (
         SELECT coalesce(el.warehouse_id, sl.warehouse_id, p.warehouse_id) AS warehouse_id
         FROM stocktake_items si
         JOIN warehouse_items w ON w.id = si.item_id
         LEFT JOIN storage_locations el ON el.id = si.expected_location
         LEFT JOIN storage_locations sl ON sl.id = w.location_id
         LEFT JOIN packages p ON p.id = w.package_id
         WHERE si.stocktake_id = $1
       )
       SELECT DISTINCT warehouse_id FROM (
         SELECT warehouse_id FROM scope_wh
         UNION ALL
         SELECT warehouse_id FROM item_wh
       ) combined`,
      [stocktakeId],
    )
  ).rows;

  const hasNullWh = scopeWhRows.some((r) => r.warehouse_id === null);
  const warehouseIds = scopeWhRows.map((r) => r.warehouse_id).filter((w): w is string => Boolean(w));
  return { warehouseIds, hasNullWh };
}

async function assertStocktakeMobileScope(
  db: DB,
  ctx: { liveActor: Actor; scopedWarehouseIds: string[] | null },
  stocktakeId: string,
) {
  const { warehouseIds, hasNullWh } = await resolveStocktakeWarehouseScope(db, stocktakeId);
  if (ctx.scopedWarehouseIds !== null) {
    guard(
      !hasNullWh &&
        warehouseIds.length > 0 &&
        warehouseIds.every((wid) => ctx.scopedWarehouseIds!.includes(wid)),
      "MOBILE_WAREHOUSE_SCOPE_DENIED",
      "Staff account does not have mobile access to all warehouses covered by this stocktake.",
      403,
    );
  }
  return warehouseIds;
}

async function listScopedStocktakesInternal(
  db: DB,
  scopedWarehouseIds: string[] | null,
  options: { states?: string[]; limit?: number } = {},
) {
  const limit = options.limit ?? 20;
  const states = options.states ?? null;
  const rows = (
    await db.query<{
      id: string;
      scope: unknown;
      state: string;
      snapshot_at: Date;
      item_count: number;
      pending_count: number;
      warehouse_ids: string[];
    }>(
      `WITH stocktake_wh_union AS (
         SELECT s.id AS stocktake_id, sl.warehouse_id
         FROM stocktakes s
         CROSS JOIN LATERAL jsonb_array_elements_text(
           CASE WHEN jsonb_typeof(s.scope->'location_ids') = 'array' THEN s.scope->'location_ids' ELSE '[]'::jsonb END
         ) AS elem(loc_txt)
         LEFT JOIN storage_locations sl
           ON elem.loc_txt ~ '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$'
          AND sl.id = elem.loc_txt::uuid
         UNION ALL
         SELECT si.stocktake_id, coalesce(el.warehouse_id, sl.warehouse_id, p.warehouse_id) AS warehouse_id
         FROM stocktake_items si
         JOIN warehouse_items w ON w.id = si.item_id
         LEFT JOIN storage_locations el ON el.id = si.expected_location
         LEFT JOIN storage_locations sl ON sl.id = w.location_id
         LEFT JOIN packages p ON p.id = w.package_id
       ),
       stocktake_wh_agg AS (
         SELECT stocktake_id,
                bool_or(warehouse_id IS NULL) AS has_null_wh,
                coalesce(array_agg(DISTINCT warehouse_id) FILTER (WHERE warehouse_id IS NOT NULL), ARRAY[]::uuid[]) AS warehouse_ids
         FROM stocktake_wh_union
         GROUP BY stocktake_id
       ),
       stocktake_counts AS (
         SELECT stocktake_id,
                count(*)::int AS item_count,
                count(*) FILTER (WHERE state IN ('pending', 'recount_required'))::int AS pending_count
         FROM stocktake_items
         GROUP BY stocktake_id
       )
       SELECT s.id, s.scope, s.state, s.snapshot_at,
              coalesce(sc.item_count, 0)::int AS item_count,
              coalesce(sc.pending_count, 0)::int AS pending_count,
              coalesce(wa.warehouse_ids, ARRAY[]::uuid[]) AS warehouse_ids
       FROM stocktakes s
       LEFT JOIN stocktake_wh_agg wa ON wa.stocktake_id = s.id
       LEFT JOIN stocktake_counts sc ON sc.stocktake_id = s.id
       WHERE ($1::text[] IS NULL OR s.state = ANY($1::text[]))
         AND (
           $2::uuid[] IS NULL
           OR (
             coalesce(wa.has_null_wh, true) = false
             AND cardinality(coalesce(wa.warehouse_ids, ARRAY[]::uuid[])) > 0
             AND wa.warehouse_ids <@ $2::uuid[]
           )
         )
       ORDER BY s.snapshot_at DESC
       LIMIT $3`,
      [states, scopedWarehouseIds, limit],
    )
  ).rows;

  return rows.map((row) => ({
    id: row.id,
    scope: row.scope,
    state: row.state,
    snapshot_at: row.snapshot_at,
    item_count: row.item_count,
    pending_count: row.pending_count,
    warehouse_ids: row.warehouse_ids,
    pc_handoff_url: "/wh/stocktakes",
  }));
}

function projectMobilePickPackJob(row: Record<string, unknown>) {
  // Strip cost / pricing fields for mobile operational queues (COM04 field isolation)
  return {
    id: row.id,
    job_code: row.job_code,
    warehouse_id: row.warehouse_id,
    dispatch_batch_id: row.dispatch_batch_id,
    status: row.status,
    batch_state: row.batch_state,
    batch_action: row.batch_action,
    item_count: row.item_count,
    created_at: row.created_at,
    pc_handoff_url: "/wh/packing",
  };
}

export async function getMobileWorkbenchHome(db: DB, actor: Actor, sessionHash: string) {
  const ctx = await resolveLiveMobileAuthContext(db, actor, sessionHash);

  const activeSession = (
    await db.query<{ id: string; mode: MobileTerminalMode; warehouse_id: string | null; warehouse_code?: string | null; device_code?: string | null }>(
      `SELECT s.*, w.warehouse_code, d.device_code
       FROM mobile_terminal_sessions s
       LEFT JOIN warehouses w ON w.id = s.warehouse_id
       LEFT JOIN warehouse_devices d ON d.id = s.device_id
       WHERE s.user_id = $1 AND s.status = 'active'
       LIMIT 1`,
      [ctx.liveActor.id],
    )
  ).rows[0] ?? null;

  const activeLeases = (
    await db.query(
      `SELECT l.id, l.device_id, d.device_code, l.workstation_id, l.status, l.expires_at
       FROM device_control_leases l
       JOIN warehouse_devices d ON d.id = l.device_id
       WHERE l.holder_user_id = $1 AND l.status = 'active' AND l.expires_at > now()
       ORDER BY l.granted_at DESC`,
      [ctx.liveActor.id],
    )
  ).rows;

  const availableStationDevices = ctx.capabilities.fixed_capture_station.enabled
    ? (
        await db.query(
          `SELECT d.id, d.device_code, d.device_role, d.warehouse_id, w.warehouse_code, d.online_status
           FROM warehouse_devices d
           JOIN warehouses w ON w.id = d.warehouse_id
           WHERE d.approval_status = 'approved'
             AND ($1::uuid[] IS NULL OR d.warehouse_id = ANY($1::uuid[]))
           ORDER BY d.device_code ASC
           LIMIT 50`,
          [ctx.scopedWarehouseIds],
        )
      ).rows
    : [];

  // §87.5 / §114.4 strict separation: fixed_capture_station must never leak personal staff inbox, operational queues, or offline drafts.
  const isFixedStationMode = activeSession?.mode === "fixed_capture_station";
  const inbox =
    !isFixedStationMode && ctx.capabilities.inbox_notifications.enabled
      ? await listStaffInbox(db, ctx.liveActor, { unread: "1", category: "all" }, 10)
      : null;
  const recentDrafts = isFixedStationMode
    ? []
    : (
        await db.query(
          `SELECT id, client_draft_id, draft_kind, warehouse_id, status, committed_entity_type, committed_entity_id, pc_handoff_url, error_code, synced_at
           FROM mobile_offline_drafts
           WHERE user_id = $1
           ORDER BY synced_at DESC LIMIT 20`,
          [ctx.liveActor.id],
        )
      ).rows;

  const activeStocktakes =
    !isFixedStationMode && ctx.capabilities.stocktake.enabled
      ? await listScopedStocktakesInternal(db, ctx.scopedWarehouseIds, {
          states: ["in_progress", "submitted"],
          limit: 10,
        })
      : [];
  const activePickPackJobs =
    !isFixedStationMode && ctx.capabilities.picking_packing.enabled
      ? ((await listStaffPickPackJobs(db, ctx.liveActor, {})).items ?? [])
          .filter((j) => !["cancelled", "superseded"].includes(String(j.status)))
          .slice(0, 10)
          .map(projectMobilePickPackJob)
      : [];

  const handoffLinks: Array<{ code: string; label_zh: string; label_en: string; href: string }> = [];
  if (isFixedStationMode) {
    handoffLinks.push({ code: "capture", label_zh: "PC 多机位摄影控制台", label_en: "PC Capture Console", href: "/wh/execute" });
  } else {
    if (ctx.capabilities.receiving_intake.enabled) {
      handoffLinks.push({ code: "receiving", label_zh: "PC 连续收货工作台", label_en: "PC Receiving", href: "/wh/receiving" });
    }
    if (ctx.capabilities.scan_lookup.enabled) {
      handoffLinks.push({ code: "scan", label_zh: "PC 扫码详情", label_en: "PC Scan Desk", href: "/wh/scan" });
    }
    if (ctx.capabilities.fixed_capture_station.enabled) {
      handoffLinks.push({ code: "capture", label_zh: "PC 多机位摄影控制台", label_en: "PC Capture Console", href: "/wh/execute" });
    }
    if (ctx.capabilities.inventory_putaway_move.enabled) {
      handoffLinks.push({ code: "putaway", label_zh: "PC 上架与移库工作台", label_en: "PC Putaway & Move", href: "/wh/putaway" });
    }
    if (ctx.capabilities.stocktake.enabled) {
      handoffLinks.push({ code: "stocktakes", label_zh: "PC 库存盘点与独立审批", label_en: "PC Stocktakes & SoD", href: "/wh/stocktakes" });
    }
    if (ctx.capabilities.picking_packing.enabled) {
      handoffLinks.push({ code: "packing", label_zh: "PC 拣货合箱与打包台", label_en: "PC Picking & Packing", href: "/wh/packing" });
    }
    if (ctx.capabilities.outbound_handover.enabled) {
      handoffLinks.push({ code: "dispatch", label_zh: "PC 出库运单与交接台", label_en: "PC Outbound Dispatch", href: "/wh/dispatch" });
    }
    if (ctx.capabilities.inbox_notifications.enabled) {
      handoffLinks.push({ code: "notifications", label_zh: "个人通知与待办中心", label_en: "Staff Inbox", href: "/wh/notifications" });
    }
  }

  return {
    actor_roles: ctx.liveActor.roles,
    effective_permissions: ctx.effectivePermissions,
    auth_generation: ctx.authGeneration,
    mode_isolation: isFixedStationMode ? ("fixed_capture_station" as const) : ("handheld_mobile" as const),
    active_session: activeSession,
    active_device_leases: activeLeases,
    available_station_devices: availableStationDevices,
    capabilities: ctx.capabilities,
    authorized_warehouses: ctx.authorizedWarehouses,
    unread_inbox_count: inbox?.unread_count ?? 0,
    unread_inbox_preview: (inbox?.rows ?? []).slice(0, 5),
    active_stocktakes_preview: activeStocktakes,
    active_pick_pack_jobs_preview: activePickPackJobs,
    recent_offline_drafts: recentDrafts,
    pc_handoff_links: handoffLinks,
  };
}

export async function switchMobileTerminalMode(
  db: DB,
  actor: Actor,
  rawInput: unknown,
  sessionHash: string,
) {
  const ctx = await resolveLiveMobileAuthContext(db, actor, sessionHash);
  await lock(db, "mobile_session:" + ctx.liveActor.id);
  const input = switchModeSchema.parse(rawInput ?? {});

  if (input.mode === "fixed_capture_station") {
    guard(
      ctx.capabilities.fixed_capture_station.enabled,
      "MOBILE_CAPABILITY_NOT_GRANTED",
      ctx.capabilities.fixed_capture_station.reason,
      403,
    );
    guard(
      Boolean(input.device_id),
      "INVALID_REQUEST",
      "Provide an approved station device_id when entering fixed_capture_station mode.",
      422,
    );
  }
  await assertMobileWarehouseScope(db, ctx.liveActor, input.warehouse_id);

  let deviceRow: { id: string; warehouse_id: string; approval_status: string } | undefined;
  if (input.device_id) {
    deviceRow = (
      await db.query<{ id: string; warehouse_id: string; approval_status: string }>(
        `SELECT id, warehouse_id, approval_status FROM warehouse_devices WHERE id = $1`,
        [input.device_id],
      )
    ).rows[0];
    guard(
      deviceRow && deviceRow.approval_status === "approved",
      "DEVICE_NOT_AUTHORIZED",
      "Device is not approved for warehouse operations.",
      403,
    );
    await assertMobileWarehouseScope(db, ctx.liveActor, deviceRow.warehouse_id);
    if (input.warehouse_id) {
      guard(
        deviceRow.warehouse_id === input.warehouse_id,
        "WAREHOUSE_DEVICE_MISMATCH",
        "Selected warehouse_id does not match the registered warehouse of device_id.",
        422,
      );
    }
  }

  const activeLeases = (
    await db.query<{ id: string; device_id: string }>(
      `SELECT id, device_id FROM device_control_leases WHERE holder_user_id = $1 AND status = 'active' AND expires_at > now()`,
      [ctx.liveActor.id],
    )
  ).rows;

  let releasedLeasesCount = 0;
  if (input.mode === "handheld_mobile" && activeLeases.length > 0) {
    guard(
      input.release_active_lease === true,
      "MOBILE_MODE_HANDOFF_REQUIRED",
      "Active PC capture control lease must be explicitly released or handed off before switching to handheld personal mode.",
      409,
    );
    const rel = await db.query(
      `UPDATE device_control_leases
       SET status = 'released', ended_at = now(), end_reason = $2
       WHERE holder_user_id = $1 AND status = 'active'`,
      [ctx.liveActor.id, input.handoff_reason ?? "Explicit switch from fixed capture station to handheld mobile mode"],
    );
    releasedLeasesCount = rel.rowCount ?? 0;
  }

  const matchedDeviceLeaseId =
    input.mode === "fixed_capture_station" && deviceRow
      ? activeLeases.find((l) => l.device_id === deviceRow!.id)?.id ?? null
      : null;

  await db.query(
    `UPDATE mobile_terminal_sessions
     SET status = 'handed_off', ended_at = now(), end_reason = $2, updated_at = now()
     WHERE user_id = $1 AND status = 'active'`,
    [ctx.liveActor.id, input.handoff_reason ?? `Mode switched to ${input.mode}`],
  );

  const session = await one(
    db,
    `INSERT INTO mobile_terminal_sessions (
       id, user_id, mode, device_id, warehouse_id, auth_generation, active_lease_id, status
     ) VALUES ($1, $2, $3, $4, $5, $6, $7, 'active')
     RETURNING *`,
    [
      uuid(),
      ctx.liveActor.id,
      input.mode,
      input.device_id ?? null,
      deviceRow?.warehouse_id ?? input.warehouse_id ?? ctx.authorizedWarehouses[0]?.id ?? null,
      ctx.authGeneration,
      matchedDeviceLeaseId,
    ],
  );

  await audit(db, ctx.liveActor, "switch_mobile_terminal_mode", "mobile_terminal_sessions", (session as { id: string }).id, {
    mode: input.mode,
    released_leases_count: releasedLeasesCount,
    device_id: input.device_id ?? null,
  });

  return { session, released_leases_count: releasedLeasesCount };
}

export async function requireMobileScan(db: DB, actor: Actor, sessionHash: string) {
  const ctx = await resolveLiveMobileAuthContext(db, actor, sessionHash);
  await assertHandheldModeReady(db, ctx.liveActor.id);
  guard(ctx.capabilities.scan_lookup.enabled, "MOBILE_CAPABILITY_NOT_GRANTED", ctx.capabilities.scan_lookup.reason, 403);
  return ctx;
}

export async function mobileScanCode(db: DB, actor: Actor, rawInput: unknown, sessionHash: string) {
  const ctx = await requireMobileScan(db, actor, sessionHash);
  const input = scanInputSchema.parse(rawInput ?? {});
  await assertMobileWarehouseScope(db, ctx.liveActor, input.warehouse_id);

  let result: Record<string, unknown>;
  try {
    result = await scanWarehouseCode(db, ctx.liveActor, input.code, input.carrier_code);
  } catch (err) {
    if (err instanceof Problem && err.code === "FORBIDDEN") {
      guard(
        false,
        "MOBILE_CAPABILITY_NOT_GRANTED",
        ctx.capabilities.scan_lookup.reason,
        403,
      );
    }
    throw err;
  }

  const targetWhId = await resolveScanTargetWarehouseId(db, result, input.code);
  await assertMobileWarehouseScope(db, ctx.liveActor, targetWhId);
  if (input.warehouse_id && targetWhId) {
    guard(
      input.warehouse_id === targetWhId,
      "MOBILE_WAREHOUSE_SCOPE_DENIED",
      "Scanned object belongs to a different warehouse than the requested scope.",
      403,
    );
  }

  return {
    ...result,
    resolved_warehouse_id: targetWhId,
    pc_handoff_url: `/wh/scan?code=${encodeURIComponent(input.code)}`,
  };
}

export async function mobileReceiveParcel(db: DB, actor: Actor, rawInput: unknown, sessionHash: string) {
  const ctx = await resolveLiveMobileAuthContext(db, actor, sessionHash);
  await assertHandheldModeReady(db, ctx.liveActor.id);
  guard(
    ctx.capabilities.receiving_intake.enabled,
    "MOBILE_CAPABILITY_NOT_GRANTED",
    ctx.capabilities.receiving_intake.reason,
    403,
  );
  const body = { ...((rawInput ?? {}) as Record<string, unknown>) };
  if (typeof body.warehouse_id === "string" && body.warehouse_id.trim()) {
    await assertMobileWarehouseScope(db, ctx.liveActor, body.warehouse_id);
  } else {
    const activeWh = (
      await db.query<{ warehouse_id: string | null }>(
        `SELECT warehouse_id FROM mobile_terminal_sessions WHERE user_id = $1 AND status = 'active' LIMIT 1`,
        [ctx.liveActor.id],
      )
    ).rows[0]?.warehouse_id;
    const defaultWh = activeWh ?? ctx.authorizedWarehouses[0]?.id ?? null;
    if (ctx.scopedWarehouseIds !== null && !defaultWh) {
      guard(false, "MOBILE_WAREHOUSE_SCOPE_DENIED", "No authorized active warehouse found for mobile receiving.", 403);
    }
    if (defaultWh) {
      body.warehouse_id = defaultWh;
      await assertMobileWarehouseScope(db, ctx.liveActor, defaultWh);
    }
  }

  let pkg: Record<string, unknown>;
  try {
    pkg = (await continuousCheckInParcel(db, ctx.liveActor, body)) as Record<string, unknown>;
  } catch (err) {
    if (err instanceof Problem && err.code === "WAREHOUSE_SCOPE_DENIED") {
      guard(
        false,
        "MOBILE_WAREHOUSE_SCOPE_DENIED",
        "Staff account does not have mobile access to the target warehouse.",
        403,
      );
    }
    throw err;
  }

  const pkgId = typeof pkg.id === "string" ? pkg.id : "";
  if (pkgId) {
    const actualPkgWh = (
      await db.query<{ warehouse_id: string | null }>(
        `SELECT coalesce(p.warehouse_id, sl.warehouse_id) AS warehouse_id
         FROM packages p
         LEFT JOIN storage_locations sl ON sl.id = p.location_id
         WHERE p.id = $1`,
        [pkgId],
      )
    ).rows[0]?.warehouse_id;
    await assertMobileWarehouseScope(db, ctx.liveActor, actualPkgWh);
  }

  return {
    parcel: pkg,
    pc_handoff_url: pkgId ? `/wh/identify?package_id=${pkgId}` : "/wh/receiving",
  };
}

export async function mobileReportException(db: DB, actor: Actor, rawInput: unknown, sessionHash: string) {
  const ctx = await resolveLiveMobileAuthContext(db, actor, sessionHash);
  await assertHandheldModeReady(db, ctx.liveActor.id);
  guard(
    ctx.capabilities.exception_report.enabled,
    "MOBILE_CAPABILITY_NOT_GRANTED",
    ctx.capabilities.exception_report.reason,
    403,
  );
  const input = mobileExceptionSchema.parse(rawInput ?? {});
  await assertMobileWarehouseScope(db, ctx.liveActor, input.warehouse_id);

  if (input.package_id) {
    guard(
      ctx.capabilities.exception_report.receiving_exception_enabled,
      "MOBILE_CAPABILITY_NOT_GRANTED",
      "Parcel-level receiving exceptions require receiver or warehouse_admin role.",
      403,
    );
    const pkgWh = (
      await db.query<{ warehouse_id: string | null }>(
        `SELECT coalesce(p.warehouse_id, sl.warehouse_id) AS warehouse_id
         FROM packages p
         LEFT JOIN storage_locations sl ON sl.id = p.location_id
         WHERE p.id = $1`,
        [input.package_id],
      )
    ).rows[0]?.warehouse_id ?? null;
    await assertMobileWarehouseScope(db, ctx.liveActor, pkgWh);
    if (input.warehouse_id && pkgWh) {
      guard(
        input.warehouse_id === pkgWh,
        "MOBILE_WAREHOUSE_SCOPE_DENIED",
        "Target parcel belongs to a different warehouse.",
        403,
      );
    }

    const exc = await recordReceivingException(db, ctx.liveActor, input.package_id, {
      revision: input.revision,
      exception_type: input.exception_type ?? "damaged_outer",
      scope_level: input.item_id ? "item_level" : "parcel_level",
      order_id: input.order_id,
      item_id: input.item_id,
      note: input.note,
      evidence_media_ids: input.evidence_media_ids,
    });
    return {
      source: "receiving_exception",
      record: exc,
      pc_handoff_url: `/wh/identify?package_id=${input.package_id}`,
    };
  }

  guard(
    ctx.capabilities.exception_report.incident_report_enabled,
    "MOBILE_CAPABILITY_NOT_GRANTED",
    ctx.capabilities.exception_report.reason,
    403,
  );
  if (input.item_id || input.item_code) {
    const itemRow = await resolveItemRowWithWarehouse(db, input.item_id, input.item_code);
    const itemWh = itemRow?.warehouse_id ?? null;
    await assertMobileWarehouseScope(db, ctx.liveActor, itemWh);
    if (input.warehouse_id && itemWh) {
      guard(
        input.warehouse_id === itemWh,
        "MOBILE_WAREHOUSE_SCOPE_DENIED",
        "Target item belongs to a different warehouse.",
        403,
      );
    }
    if (itemRow && input.item_id && input.item_code) {
      guard(
        itemRow.code.toUpperCase() === input.item_code.trim().toUpperCase(),
        "INVALID_REQUEST",
        "item_id and item_code refer to different warehouse items.",
        422,
      );
    }
  }

  const incident = await createIncident(db, ctx.liveActor, {
    item_id: input.item_id,
    item_code: input.item_code,
    order_id: input.order_id,
    kind: input.kind,
    summary_en: input.note,
    evidence_ids: input.evidence_media_ids,
  });
  const incId = (incident as { id?: string }).id ?? "";
  return {
    source: "warehouse_incident",
    record: incident,
    pc_handoff_url: incId ? `/admin/incidents/${incId}` : "/wh/receiving",
  };
}

export async function mobileListInbox(
  db: DB,
  actor: Actor,
  query: Parameters<typeof listStaffInbox>[2],
  sessionHash: string,
) {
  const ctx = await resolveLiveMobileAuthContext(db, actor, sessionHash);
  await assertHandheldModeReady(db, ctx.liveActor.id);
  guard(
    ctx.capabilities.inbox_notifications.enabled,
    "MOBILE_CAPABILITY_NOT_GRANTED",
    ctx.capabilities.inbox_notifications.reason,
    403,
  );
  return listStaffInbox(db, ctx.liveActor, query);
}

export async function mobileMarkInboxRead(db: DB, actor: Actor, notificationId: string, sessionHash: string) {
  const ctx = await resolveLiveMobileAuthContext(db, actor, sessionHash);
  await assertHandheldModeReady(db, ctx.liveActor.id);
  guard(
    ctx.capabilities.inbox_notifications.enabled,
    "MOBILE_CAPABILITY_NOT_GRANTED",
    ctx.capabilities.inbox_notifications.reason,
    403,
  );
  return markStaffInboxRead(db, ctx.liveActor, notificationId);
}

// --- TASK-214B: Real Mobile Consumers for Putaway/Move, Stocktake, Pick/Pack/Seal, Waybill & Handover ---

export async function mobileExecutePutawayMove(
  db: DB,
  actor: Actor,
  rawInput: unknown,
  sessionHash: string,
  forcedAction?: "putaway" | "move",
) {
  const ctx = await resolveLiveMobileAuthContext(db, actor, sessionHash);
  await assertHandheldModeReady(db, ctx.liveActor.id);
  guard(
    ctx.capabilities.inventory_putaway_move.enabled,
    "MOBILE_CAPABILITY_NOT_GRANTED",
    ctx.capabilities.inventory_putaway_move.reason,
    403,
  );
  const input = mobilePutawayMoveSchema.parse(rawInput ?? {});
  await assertMobileWarehouseScope(db, ctx.liveActor, input.warehouse_id);

  if (input.item_id || input.item_code) {
    const itemRow = await resolveItemRowWithWarehouse(db, input.item_id, input.item_code);
    await assertMobileWarehouseScope(db, ctx.liveActor, itemRow?.warehouse_id);
    if (itemRow && input.warehouse_id && itemRow.warehouse_id) {
      guard(itemRow.warehouse_id === input.warehouse_id, "MOBILE_WAREHOUSE_SCOPE_DENIED", "Target item belongs to a different warehouse.", 403);
    }
    if (itemRow && input.item_id && input.item_code) {
      guard(itemRow.code.toUpperCase() === input.item_code.trim().toUpperCase(), "INVALID_REQUEST", "item_id and item_code refer to different warehouse items.", 422);
    }
  }
  if (input.location_id || input.location_code) {
    const locRow = await resolveLocationRowWithWarehouse(db, input.location_id ?? input.location_code!);
    await assertMobileWarehouseScope(db, ctx.liveActor, locRow?.warehouse_id);
    if (locRow && input.warehouse_id && locRow.warehouse_id) {
      guard(locRow.warehouse_id === input.warehouse_id, "MOBILE_WAREHOUSE_SCOPE_DENIED", "Target bin belongs to a different warehouse.", 403);
    }
    if (locRow && input.location_id && input.location_code) {
      guard(locRow.code.toUpperCase() === input.location_code.trim().toUpperCase(), "INVALID_REQUEST", "location_id and location_code refer to different storage bins.", 422);
    }
  }

  if (input.container_id) {
    const containerRow = (
      await db.query<{ id: string; warehouse_id: string | null }>(
        `SELECT id, warehouse_id FROM warehouse_containers WHERE id = $1`,
        [input.container_id],
      )
    ).rows[0];
    await assertMobileWarehouseScope(db, ctx.liveActor, containerRow?.warehouse_id);
    if (containerRow && input.warehouse_id && containerRow.warehouse_id) {
      guard(
        containerRow.warehouse_id === input.warehouse_id,
        "MOBILE_WAREHOUSE_SCOPE_DENIED",
        "Target container belongs to a different warehouse.",
        403,
      );
    }
  }

  let movement: Record<string, unknown>;
  try {
    movement = (await executePutawayMove(db, ctx.liveActor, {
      ...(input.item_id ? { item_id: input.item_id } : {}),
      ...(input.item_code ? { item_code: input.item_code } : {}),
      ...(input.location_id ? { location_id: input.location_id } : {}),
      ...(input.location_code ? { location_code: input.location_code } : {}),
      ...(input.container_id !== undefined ? { container_id: input.container_id } : {}),
      ...(input.weight_g !== undefined ? { weight_g: input.weight_g } : {}),
      action_label: forcedAction ?? input.action_label,
    })) as Record<string, unknown>;
  } catch (err) {
    if (err instanceof Problem && err.code === "WAREHOUSE_SCOPE_DENIED") {
      guard(false, "MOBILE_WAREHOUSE_SCOPE_DENIED", "Staff account does not have mobile access to this warehouse.", 403);
    }
    throw err;
  }

  const movedEntityId =
    (movement.item as { id?: string } | undefined)?.id ??
    (typeof movement.item_id === "string" ? movement.item_id : null);
  await audit(db, ctx.liveActor, "mobile_putaway_move", "warehouse_items", movedEntityId, {
    action_label: forcedAction ?? input.action_label,
    reason: input.reason ?? null,
    location_id: input.location_id ?? null,
    location_code: input.location_code ?? null,
    container_id: input.container_id ?? null,
  });

  return {
    movement,
    pc_handoff_url: "/wh/putaway",
  };
}

export async function mobileListStocktakes(db: DB, actor: Actor, sessionHash: string) {
  const ctx = await resolveLiveMobileAuthContext(db, actor, sessionHash);
  await assertHandheldModeReady(db, ctx.liveActor.id);
  guard(ctx.capabilities.stocktake.enabled, "MOBILE_CAPABILITY_NOT_GRANTED", ctx.capabilities.stocktake.reason, 403);
  const stocktakes = await listScopedStocktakesInternal(db, ctx.scopedWarehouseIds, { limit: 30 });
  return {
    stocktakes,
    approval_pc_sod_only: true,
    pc_handoff_url: "/wh/stocktakes",
  };
}

export async function mobileScanStocktakeItem(db: DB, actor: Actor, rawInput: unknown, sessionHash: string) {
  const ctx = await resolveLiveMobileAuthContext(db, actor, sessionHash);
  await assertHandheldModeReady(db, ctx.liveActor.id);
  guard(ctx.capabilities.stocktake.enabled, "MOBILE_CAPABILITY_NOT_GRANTED", ctx.capabilities.stocktake.reason, 403);
  const input = mobileStocktakeScanSchema.parse(rawInput ?? {});
  await assertMobileWarehouseScope(db, ctx.liveActor, input.warehouse_id);
  await assertStocktakeMobileScope(db, ctx, input.stocktake_id);

  // Strict item_id-first warehouse scope check (matching storage.ts scanStocktakeItem precedence)
  const itemRow = await resolveItemRowWithWarehouse(db, input.item_id, input.item_code);
  await assertMobileWarehouseScope(db, ctx.liveActor, itemRow?.warehouse_id);
  if (itemRow && input.warehouse_id && itemRow.warehouse_id) {
    guard(itemRow.warehouse_id === input.warehouse_id, "MOBILE_WAREHOUSE_SCOPE_DENIED", "Stocktake item belongs to a different warehouse.", 403);
  }
  if (itemRow && input.item_id && input.item_code) {
    guard(itemRow.code.toUpperCase() === input.item_code.trim().toUpperCase(), "INVALID_REQUEST", "item_id and item_code refer to different warehouse items.", 422);
  }
  if (input.actual_location && input.actual_location.trim()) {
    const locRow = await resolveLocationRowWithWarehouse(db, input.actual_location);
    await assertMobileWarehouseScope(db, ctx.liveActor, locRow?.warehouse_id);
    if (locRow && input.warehouse_id && locRow.warehouse_id) {
      guard(locRow.warehouse_id === input.warehouse_id, "MOBILE_WAREHOUSE_SCOPE_DENIED", "Actual stocktake location belongs to a different warehouse.", 403);
    }
    guard(
      !itemRow?.warehouse_id || !locRow?.warehouse_id || itemRow.warehouse_id === locRow.warehouse_id,
      "CROSS_WAREHOUSE_MOVE_FORBIDDEN",
      "Stocktake actual location cannot belong to a different physical warehouse than the scanned item.",
      409,
    );
  }

  const scan = await scanStocktakeItem(db, ctx.liveActor, input.stocktake_id, {
    item_id: input.item_id,
    item_code: input.item_code,
    actual_location: input.actual_location,
    status: input.status,
    note: input.note,
    evidence_ids: input.evidence_ids,
  });

  return {
    scan,
    approval_pc_sod_only: true,
    pc_handoff_url: "/wh/stocktakes",
  };
}

export async function mobileSubmitStocktake(db: DB, actor: Actor, rawInput: unknown, sessionHash: string) {
  const ctx = await resolveLiveMobileAuthContext(db, actor, sessionHash);
  await assertHandheldModeReady(db, ctx.liveActor.id);
  guard(ctx.capabilities.stocktake.enabled, "MOBILE_CAPABILITY_NOT_GRANTED", ctx.capabilities.stocktake.reason, 403);
  const input = mobileStocktakeSubmitSchema.parse(rawInput ?? {});

  // Fail-closed warehouse scope check across BOTH stocktake scope->location_ids AND stocktake_items
  await assertStocktakeMobileScope(db, ctx, input.stocktake_id);

  const result = await submitStocktake(db, ctx.liveActor, input.stocktake_id, { reason: input.reason });
  return {
    stocktake: result,
    approval_pc_sod_only: true,
    pc_handoff_url: "/wh/stocktakes",
  };
}

export async function mobileListPickPackJobs(
  db: DB,
  actor: Actor,
  rawQuery: unknown,
  sessionHash: string,
) {
  const ctx = await resolveLiveMobileAuthContext(db, actor, sessionHash);
  await assertHandheldModeReady(db, ctx.liveActor.id);
  guard(ctx.capabilities.picking_packing.enabled, "MOBILE_CAPABILITY_NOT_GRANTED", ctx.capabilities.picking_packing.reason, 403);
  let out: { items: Record<string, unknown>[] };
  try {
    out = await listStaffPickPackJobs(db, ctx.liveActor, rawQuery);
  } catch (err) {
    if (err instanceof Problem && err.code === "WAREHOUSE_SCOPE_DENIED") {
      guard(false, "MOBILE_WAREHOUSE_SCOPE_DENIED", "Staff account does not have mobile access to this warehouse.", 403);
    }
    throw err;
  }
  return {
    items: (out.items ?? []).map(projectMobilePickPackJob),
    pc_handoff_url: "/wh/packing",
  };
}

async function assertJobMobileScope(
  db: DB,
  actor: Actor,
  jobId: string,
  requestedWarehouseId?: string,
) {
  await assertMobileWarehouseScope(db, actor, requestedWarehouseId);
  const job = (
    await db.query<{ id: string; warehouse_id: string | null }>(
      `SELECT id, warehouse_id FROM outbound_pick_pack_jobs WHERE id = $1`,
      [jobId],
    )
  ).rows[0];
  guard(job, "NOT_FOUND", `Pick-pack job '${jobId}' not found.`, 404);
  await assertMobileWarehouseScope(db, actor, job.warehouse_id);
  if (requestedWarehouseId && job.warehouse_id) {
    guard(
      requestedWarehouseId === job.warehouse_id,
      "MOBILE_WAREHOUSE_SCOPE_DENIED",
      "Pick-pack job belongs to a different warehouse.",
      403,
    );
  }
  return job;
}

export async function mobilePickScanIsolated(actor: Actor, rawInput: unknown, sessionHash: string) {
  const { liveActor, input } = await transaction(async (db) => {
    const ctx = await resolveLiveMobileAuthContext(db, actor, sessionHash);
    await assertHandheldModeReady(db, ctx.liveActor.id);
    guard(ctx.capabilities.picking_packing.enabled, "MOBILE_CAPABILITY_NOT_GRANTED", ctx.capabilities.picking_packing.reason, 403);
    const parsed = mobilePickScanSchema.parse(rawInput ?? {});
    await assertJobMobileScope(db, ctx.liveActor, parsed.job_id, parsed.warehouse_id);
    return { liveActor: ctx.liveActor, input: parsed };
  });

  const job = await recordPickScanIsolated(liveActor, input.job_id, {
    scanned_code: input.scanned_code,
    ...(input.expected_item_id ? { expected_item_id: input.expected_item_id } : {}),
    ...(input.note ? { note: input.note } : {}),
  });
  return {
    job,
    pc_handoff_url: "/wh/packing",
  };
}

export async function mobileUpsertPackCarton(db: DB, actor: Actor, rawInput: unknown, sessionHash: string) {
  const ctx = await resolveLiveMobileAuthContext(db, actor, sessionHash);
  await assertHandheldModeReady(db, ctx.liveActor.id);
  guard(ctx.capabilities.picking_packing.enabled, "MOBILE_CAPABILITY_NOT_GRANTED", ctx.capabilities.picking_packing.reason, 403);
  const input = mobilePackCartonSchema.parse(rawInput ?? {});
  await assertJobMobileScope(db, ctx.liveActor, input.job_id, input.warehouse_id);

  const out = await upsertPackCarton(db, ctx.liveActor, input.job_id, input.payload);
  return {
    ...out,
    pc_handoff_url: "/wh/packing",
  };
}

export async function mobileSealPackCarton(db: DB, actor: Actor, rawInput: unknown, sessionHash: string) {
  const ctx = await resolveLiveMobileAuthContext(db, actor, sessionHash);
  await assertHandheldModeReady(db, ctx.liveActor.id);
  guard(ctx.capabilities.picking_packing.enabled, "MOBILE_CAPABILITY_NOT_GRANTED", ctx.capabilities.picking_packing.reason, 403);
  const input = mobileSealCartonSchema.parse(rawInput ?? {});
  await assertJobMobileScope(db, ctx.liveActor, input.job_id, input.warehouse_id);

  const out = await sealPackCarton(db, ctx.liveActor, input.job_id, input.carton_id, input.payload);
  return {
    ...out,
    pc_handoff_url: "/wh/packing",
  };
}

export async function mobileRegisterCartonWaybillIsolated(actor: Actor, rawInput: unknown, sessionHash: string) {
  const { liveActor, input } = await transaction(async (db) => {
    const ctx = await resolveLiveMobileAuthContext(db, actor, sessionHash);
    await assertHandheldModeReady(db, ctx.liveActor.id);
    guard(
      ctx.capabilities.outbound_handover.waybill_register_enabled,
      "MOBILE_CAPABILITY_NOT_GRANTED",
      "Role lacks logistics.dispatch permission to register carton waybills.",
      403,
    );
    const parsed = mobileCartonDispatchSchema.parse(rawInput ?? {});
    await assertJobMobileScope(db, ctx.liveActor, parsed.job_id, parsed.warehouse_id);
    return { liveActor: ctx.liveActor, input: parsed };
  });

  const result = await registerManualCartonWaybillIsolated(liveActor, input.job_id, input.carton_id, input.payload);
  return {
    ...result,
    pc_handoff_url: "/wh/dispatch",
  };
}

export async function mobileHandoverCartonIsolated(actor: Actor, rawInput: unknown, sessionHash: string) {
  const { liveActor, input } = await transaction(async (db) => {
    const ctx = await resolveLiveMobileAuthContext(db, actor, sessionHash);
    await assertHandheldModeReady(db, ctx.liveActor.id);
    guard(
      ctx.capabilities.outbound_handover.handover_scan_enabled,
      "MOBILE_CAPABILITY_NOT_GRANTED",
      "Role lacks logistics.handover permission to execute outbound carton handover.",
      403,
    );
    const parsed = mobileCartonDispatchSchema.parse(rawInput ?? {});
    await assertJobMobileScope(db, ctx.liveActor, parsed.job_id, parsed.warehouse_id);
    return { liveActor: ctx.liveActor, input: parsed };
  });

  const result = await handoverCartonByScanIsolated(liveActor, input.job_id, input.carton_id, input.payload);
  return {
    ...result,
    pc_handoff_url: "/wh/dispatch",
  };
}

export async function syncMobileOfflineDrafts(db: DB, actor: Actor, rawInput: unknown, sessionHash: string) {
  const ctx = await resolveLiveMobileAuthContext(db, actor, sessionHash);
  await assertHandheldModeReady(db, ctx.liveActor.id);
  await lock(db, "mobile_offline_sync:" + ctx.liveActor.id);
  const input = offlineSyncSchema.parse(rawInput ?? {});

  const results: Array<{
    client_draft_id: string;
    deduped: boolean;
    status: string;
    committed_entity_type: string | null;
    committed_entity_id: string | null;
    pc_handoff_url: string | null;
    error_code: string | null;
  }> = [];

  for (let i = 0; i < input.drafts.length; i += 1) {
    const item = input.drafts[i];
    const existing = (
      await db.query<{
        client_draft_id: string;
        status: string;
        committed_entity_type: string | null;
        committed_entity_id: string | null;
        pc_handoff_url: string | null;
        error_code: string | null;
      }>(
        `SELECT client_draft_id, status, committed_entity_type, committed_entity_id, pc_handoff_url, error_code
         FROM mobile_offline_drafts
         WHERE user_id = $1 AND client_draft_id = $2`,
        [ctx.liveActor.id, item.client_draft_id],
      )
    ).rows[0];
    if (existing) {
      results.push({ ...existing, deduped: true });
      continue;
    }

    const spName = `sp_mob_draft_${i}`;
    let status: "committed" | "rejected_permission" | "conflict_needs_pc" = "committed";
    let committedType: string | null = null;
    let committedId: string | null = null;
    let pcHandoffUrl: string | null = null;
    let errCode: string | null = null;

    await db.query(`SAVEPOINT ${spName}`);
    try {
      await assertMobileWarehouseScope(db, ctx.liveActor, item.warehouse_id);

      if (item.draft_kind === "scan_note") {
        guard(ctx.capabilities.scan_lookup.enabled, "MOBILE_CAPABILITY_NOT_GRANTED", ctx.capabilities.scan_lookup.reason, 403);
        const scanOut = await mobileScanCode(
          db,
          ctx.liveActor,
          { code: String(item.payload.code ?? ""), ...(item.warehouse_id ? { warehouse_id: item.warehouse_id } : {}) },
          sessionHash,
        );
        committedType = "warehouse_scan";
        committedId = String(item.payload.code ?? "");
        pcHandoffUrl = scanOut.pc_handoff_url;
      } else if (item.draft_kind === "receiving_intake") {
        guard(ctx.capabilities.receiving_intake.enabled, "MOBILE_CAPABILITY_NOT_GRANTED", ctx.capabilities.receiving_intake.reason, 403);
        const rcvOut = await mobileReceiveParcel(
          db,
          ctx.liveActor,
          { ...item.payload, ...(item.warehouse_id ? { warehouse_id: item.warehouse_id } : {}) },
          sessionHash,
        );
        committedType = "package";
        committedId = (rcvOut.parcel as { id?: string }).id ?? null;
        pcHandoffUrl = rcvOut.pc_handoff_url;
      } else if (item.draft_kind === "putaway_move") {
        guard(
          ctx.capabilities.inventory_putaway_move.enabled,
          "MOBILE_CAPABILITY_NOT_GRANTED",
          ctx.capabilities.inventory_putaway_move.reason,
          403,
        );
        const moveOut = await mobileExecutePutawayMove(
          db,
          ctx.liveActor,
          { ...item.payload, ...(item.warehouse_id ? { warehouse_id: item.warehouse_id } : {}) },
          sessionHash,
        );
        committedType = "storage_movement";
        const mv = moveOut.movement as { item?: { id?: string }; item_id?: string };
        committedId = mv.item?.id ?? mv.item_id ?? String(item.payload.item_id ?? item.payload.item_code ?? "");
        pcHandoffUrl = moveOut.pc_handoff_url;
      } else if (item.draft_kind === "stocktake_scan") {
        guard(ctx.capabilities.stocktake.enabled, "MOBILE_CAPABILITY_NOT_GRANTED", ctx.capabilities.stocktake.reason, 403);
        const stOut = await mobileScanStocktakeItem(
          db,
          ctx.liveActor,
          { ...item.payload, ...(item.warehouse_id ? { warehouse_id: item.warehouse_id } : {}) },
          sessionHash,
        );
        committedType = "stocktake_item";
        committedId = (stOut.scan as { stocktake_item_id?: string; item_id?: string }).stocktake_item_id ??
          (stOut.scan as { item_id?: string }).item_id ??
          null;
        pcHandoffUrl = stOut.pc_handoff_url;
      } else if (item.draft_kind === "pick_scan") {
        guard(ctx.capabilities.picking_packing.enabled, "MOBILE_CAPABILITY_NOT_GRANTED", ctx.capabilities.picking_packing.reason, 403);
        const pickParsed = mobilePickScanSchema.parse({
          ...item.payload,
          ...(item.warehouse_id ? { warehouse_id: item.warehouse_id } : {}),
        });
        await assertJobMobileScope(db, ctx.liveActor, pickParsed.job_id, pickParsed.warehouse_id);
        await recordPickScan(db, ctx.liveActor, pickParsed.job_id, {
          scanned_code: pickParsed.scanned_code,
          ...(pickParsed.expected_item_id ? { expected_item_id: pickParsed.expected_item_id } : {}),
          ...(pickParsed.note ? { note: pickParsed.note } : {}),
        });
        committedType = "pick_scan";
        committedId = pickParsed.job_id;
        pcHandoffUrl = "/wh/packing";
      } else {
        guard(ctx.capabilities.exception_report.enabled, "MOBILE_CAPABILITY_NOT_GRANTED", ctx.capabilities.exception_report.reason, 403);
        const excOut = await mobileReportException(
          db,
          ctx.liveActor,
          {
            ...item.payload,
            ...(item.warehouse_id ? { warehouse_id: item.warehouse_id } : {}),
            ...(item.expected_revision !== undefined ? { revision: item.expected_revision } : {}),
          },
          sessionHash,
        );
        committedType = excOut.source;
        committedId = (excOut.record as { id?: string }).id ?? null;
        pcHandoffUrl = excOut.pc_handoff_url;
      }
      await db.query(`RELEASE SAVEPOINT ${spName}`);
    } catch (err) {
      await db.query(`ROLLBACK TO SAVEPOINT ${spName}`);
      await db.query(`RELEASE SAVEPOINT ${spName}`);

      // Persist mis_pick_rejected audit on the outer committing tx (db) after rolling back the draft savepoint
      // (using db avoids cross-connection FK lock wait on outbound_pick_pack_jobs when an earlier draft locked the same job).
      if (err instanceof MisPickError) {
        const log = err.misPickLog;
        await db.query(
          `INSERT INTO outbound_pick_scan_events (
             job_id, batch_id, org_id, item_id, event_type, scanned_code, note, actor_id
           ) VALUES ($1,$2,$3,$4,'mis_pick_rejected',$5,$6,$7)`,
          [
            log.job_id,
            log.batch_id,
            log.org_id,
            log.item_id,
            log.scanned_code,
            log.note,
            log.actor_id,
          ],
        );
      }

      const problemErr = err as { code?: string; status?: number };
      if (problemErr.code === "MOBILE_SESSION_REVOKED") {
        throw err;
      }
      if (
        problemErr.status === 403 ||
        problemErr.code === "MOBILE_CAPABILITY_NOT_GRANTED" ||
        problemErr.code === "MOBILE_WAREHOUSE_SCOPE_DENIED" ||
        problemErr.code === "WAREHOUSE_SCOPE_DENIED"
      ) {
        status = "rejected_permission";
        errCode =
          problemErr.code === "WAREHOUSE_SCOPE_DENIED"
            ? "MOBILE_WAREHOUSE_SCOPE_DENIED"
            : (problemErr.code ?? "MOBILE_CAPABILITY_NOT_GRANTED");
      } else {
        status = "conflict_needs_pc";
        errCode = problemErr.code === "VERSION_CONFLICT" ? "MOBILE_OFFLINE_DRAFT_CONFLICT" : (problemErr.code ?? "MOBILE_OFFLINE_DRAFT_CONFLICT");
        if (item.draft_kind === "putaway_move") {
          pcHandoffUrl = "/wh/putaway";
        } else if (item.draft_kind === "stocktake_scan") {
          pcHandoffUrl = "/wh/stocktakes";
        } else if (item.draft_kind === "pick_scan") {
          pcHandoffUrl = "/wh/packing";
        } else {
          pcHandoffUrl = typeof item.payload.package_id === "string"
            ? `/wh/identify?package_id=${item.payload.package_id}`
            : "/wh/receiving";
        }
      }
    }

    await db.query(
      `INSERT INTO mobile_offline_drafts (
         id, user_id, client_draft_id, warehouse_id, draft_kind, expected_revision,
         payload_json, status, committed_entity_type, committed_entity_id, pc_handoff_url, error_code
       ) VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb, $8, $9, $10, $11, $12)`,
      [
        uuid(),
        ctx.liveActor.id,
        item.client_draft_id,
        item.warehouse_id ?? null,
        item.draft_kind,
        item.expected_revision ?? null,
        JSON.stringify(item.payload),
        status,
        committedType,
        committedId,
        pcHandoffUrl,
        errCode,
      ],
    );

    results.push({
      client_draft_id: item.client_draft_id,
      deduped: false,
      status,
      committed_entity_type: committedType,
      committed_entity_id: committedId,
      pc_handoff_url: pcHandoffUrl,
      error_code: errCode,
    });
  }

  await audit(db, ctx.liveActor, "sync_mobile_offline_drafts", "mobile_offline_drafts", ctx.liveActor.id, {
    draft_count: input.drafts.length,
    committed: results.filter((r) => r.status === "committed").length,
    rejected_permission: results.filter((r) => r.status === "rejected_permission").length,
    conflicts: results.filter((r) => r.status === "conflict_needs_pc").length,
  });

  return { synced_count: results.length, results };
}
