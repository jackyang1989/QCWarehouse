import { z } from "zod";
import { pool, type DB } from "../db";
import { audit, guard, lock, one, Problem, uuid, type Actor } from "./common";
import { listStaffInbox, markStaffInboxRead } from "./communications";
import { assertWarehouseAccess, resolveScopedWarehouses } from "./label-templates";
import { scanWarehouseCode } from "./labels";
import { computeEffectiveStaffPermissions } from "./rbac-admin";
import { continuousCheckInParcel, recordReceivingException } from "./receiving-workbench";
import { createIncident } from "./storage";

export const TERMINAL_MODES = ["fixed_capture_station", "handheld_mobile"] as const;
export type MobileTerminalMode = (typeof TERMINAL_MODES)[number];

export const GATED_214B_ACTIONS = ["putaway", "move", "stocktake", "pick", "pack", "handover"] as const;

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

const offlineDraftItemSchema = z.object({
  client_draft_id: z.string().trim().min(4).max(120),
  draft_kind: z.enum(["scan_note", "receiving_intake", "exception_report"]),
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
  inventory_putaway_move: { enabled: boolean; ready: boolean; gated_by: "TASK-214B"; reason: string };
  stocktake: { enabled: boolean; ready: boolean; gated_by: "TASK-214B"; reason: string };
  picking_packing: { enabled: boolean; ready: boolean; gated_by: "TASK-214B"; reason: string };
  outbound_handover: { enabled: boolean; ready: boolean; gated_by: "TASK-214B"; reason: string };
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
      enabled: false,
      ready: false,
      gated_by: "TASK-214B",
      reason: "Full mobile putaway/move execution is gated for TASK-214B sign-off; use PC workbench /wh/putaway.",
    },
    stocktake: {
      enabled: false,
      ready: false,
      gated_by: "TASK-214B",
      reason: "Full mobile stocktake execution is gated for TASK-214B sign-off; use PC workbench /wh/stocktakes.",
    },
    picking_packing: {
      enabled: false,
      ready: false,
      gated_by: "TASK-214B",
      reason: "Mobile picking/packing execution is gated for TASK-214B sign-off; use PC workbench /wh/packing.",
    },
    outbound_handover: {
      enabled: false,
      ready: false,
      gated_by: "TASK-214B",
      reason: "Mobile outbound parcel handover is gated for TASK-214B sign-off; use PC workbench /wh/dispatch.",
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
  const userRow = (
    await db.query<{ id: string; status: string; auth_version: number }>(
      `SELECT id, status, auth_version FROM users WHERE id = $1`,
      [actor.id],
    )
  ).rows[0];
  const sessRow = sessionHash
    ? (
        await db.query<{ id: string; auth_version: number; revoked_at: Date | null; expires_at: Date }>(
          `SELECT id, auth_version, revoked_at, expires_at FROM sessions WHERE token_hash = $1 AND user_id = $2`,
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
      (sessRow && (sessRow.revoked_at !== null || new Date(sessRow.expires_at).getTime() <= Date.now() || sessRow.auth_version !== userRow.auth_version)) ||
      (profileRow && (profileRow.employment_status !== "active" || profileRow.account_security_status !== "active")) ||
      (liveRoles.length === 0 && activeCustomCount === 0),
  );

  if (sessionInvalid) {
    await persistOutOfBandMobileRevocation(actor.id, "live_auth_revocation");
    guard(false, "MOBILE_SESSION_REVOKED", "Mobile terminal session revoked or staff permissions removed.", 403);
  }

  const liveActor: Actor = { ...actor, kind: "staff", roles: liveRoles };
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

async function resolveScanTargetWarehouseId(db: DB, scanResult: Record<string, unknown>, rawCode: string): Promise<string | null> {
  const kind = typeof scanResult.kind === "string" ? scanResult.kind : "";
  if (kind === "package" && typeof scanResult.package_id === "string") {
    return (
      await db.query<{ warehouse_id: string | null }>(`SELECT warehouse_id FROM packages WHERE id = $1`, [scanResult.package_id])
    ).rows[0]?.warehouse_id ?? null;
  }
  if (kind === "item" && typeof scanResult.item_id === "string") {
    return (
      await db.query<{ warehouse_id: string | null }>(
        `SELECT coalesce(sl.warehouse_id, p.warehouse_id) AS warehouse_id
         FROM warehouse_items w
         LEFT JOIN packages p ON p.id = w.package_id
         LEFT JOIN storage_locations sl ON sl.id = w.location_id
         WHERE w.id = $1`,
        [scanResult.item_id],
      )
    ).rows[0]?.warehouse_id ?? null;
  }
  if (kind === "reference_seal" && typeof scanResult.item_code === "string") {
    return (
      await db.query<{ warehouse_id: string | null }>(
        `SELECT coalesce(sl.warehouse_id, p.warehouse_id) AS warehouse_id
         FROM warehouse_items w
         LEFT JOIN packages p ON p.id = w.package_id
         LEFT JOIN storage_locations sl ON sl.id = w.location_id
         WHERE upper(w.code) = upper($1)`,
        [scanResult.item_code],
      )
    ).rows[0]?.warehouse_id ?? null;
  }
  if (kind === "location") {
    const locId = typeof scanResult.location_id === "string" ? scanResult.location_id : null;
    if (locId) {
      return (
        await db.query<{ warehouse_id: string | null }>(`SELECT warehouse_id FROM storage_locations WHERE id = $1`, [locId])
      ).rows[0]?.warehouse_id ?? null;
    }
    return (
      await db.query<{ warehouse_id: string | null }>(`SELECT warehouse_id FROM storage_locations WHERE upper(code) = upper($1)`, [rawCode.trim()])
    ).rows[0]?.warehouse_id ?? null;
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

  // §87.5 / §114.4 strict separation: fixed_capture_station must never leak personal staff inbox or offline drafts.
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
    recent_offline_drafts: recentDrafts,
    pc_handoff_links: isFixedStationMode
      ? [{ code: "capture", label_zh: "PC 多机位摄影控制台", label_en: "PC Capture Console", href: "/wh/execute" }]
      : [
          { code: "receiving", label_zh: "PC 连续收货工作台", label_en: "PC Receiving", href: "/wh/receiving" },
          { code: "scan", label_zh: "PC 扫码详情", label_en: "PC Scan Desk", href: "/wh/scan" },
          { code: "capture", label_zh: "PC 多机位摄影控制台", label_en: "PC Capture Console", href: "/wh/execute" },
          { code: "notifications", label_zh: "个人通知与待办中心", label_en: "Staff Inbox", href: "/wh/notifications" },
        ],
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

export async function mobileScanCode(db: DB, actor: Actor, rawInput: unknown, sessionHash: string) {
  const ctx = await resolveLiveMobileAuthContext(db, actor, sessionHash);
  await assertHandheldModeReady(db, ctx.liveActor.id);
  guard(ctx.capabilities.scan_lookup.enabled, "MOBILE_CAPABILITY_NOT_GRANTED", ctx.capabilities.scan_lookup.reason, 403);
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
    const itemRow = input.item_id
      ? (
          await db.query<{ code: string; warehouse_id: string | null }>(
            `SELECT w.code, coalesce(sl.warehouse_id, p.warehouse_id) AS warehouse_id
             FROM warehouse_items w
             LEFT JOIN packages p ON p.id = w.package_id
             LEFT JOIN storage_locations sl ON sl.id = w.location_id
             WHERE w.id = $1`,
            [input.item_id],
          )
        ).rows[0]
      : (
          await db.query<{ code: string; warehouse_id: string | null }>(
            `SELECT w.code, coalesce(sl.warehouse_id, p.warehouse_id) AS warehouse_id
             FROM warehouse_items w
             LEFT JOIN packages p ON p.id = w.package_id
             LEFT JOIN storage_locations sl ON sl.id = w.location_id
             WHERE upper(w.code) = upper($1)`,
            [input.item_code!.trim()],
          )
        ).rows[0];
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

export async function rejectGatedTask214bAction(db: DB, actor: Actor, action: string, sessionHash: string) {
  const ctx = await resolveLiveMobileAuthContext(db, actor, sessionHash);
  guard(
    false,
    "MOBILE_CAPABILITY_NOT_GRANTED",
    `Mobile action '${action}' is gated for TASK-214B full warehouse mobile sign-off (${ctx.liveActor.roles.join(",")}).`,
    403,
  );
}

export async function syncMobileOfflineDrafts(db: DB, actor: Actor, rawInput: unknown, sessionHash: string) {
  const ctx = await resolveLiveMobileAuthContext(db, actor, sessionHash);
  await assertHandheldModeReady(db, ctx.liveActor.id);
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
        pcHandoffUrl = typeof item.payload.package_id === "string"
          ? `/wh/identify?package_id=${item.payload.package_id}`
          : "/wh/receiving";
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
