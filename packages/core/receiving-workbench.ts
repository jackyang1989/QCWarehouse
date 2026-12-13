import { z } from "zod";
import { pool, type DB } from "../db";
import { hasDeclaredVariant, matchesDeclaredVariant } from "./commerce-variants";
import {
  audit,
  code,
  event,
  guard,
  lock,
  one,
  Problem,
  revision,
  role,
  sampleCode,
  uuid,
  type Actor,
} from "./common";
import {
  assertIntakeParcelAccess,
  assertReceivingAssignmentReview,
  attachEvidence,
  candidates,
  checkIn,
  getIntakeContext,
  lockIntakeLocations,
  validCarrier,
  verifiedLateUnpackStatus,
  waybill,
} from "./intake";
import {
  assertWarehouseAccess,
  createPrintJob,
  recalculatePrintJobCounts,
  resolveScopedWarehouses,
  verifyPrintJobReadback,
  voidPrintJobItem,
} from "./label-templates";
import { orderAcceptsSampleAssignmentSql, readyOrder, refreshOrdersAfterDeclaredCarton, refreshOrdersAfterSampleReadback } from "./orders";
import { recordVerifiedLabelReadback, withReadbackLock } from "./batch-readiness-evidence";
import { sampleCodePattern } from "./portal-routes";
import { assertZonePurpose, requireSpace } from "./storage";

export const OUTER_CONDITIONS = ["intact", "crushed", "torn", "wet"] as const;
export const COMPONENT_ROLES = ["top", "bottom", "accessory", "inner_part"] as const;
export const RECEIVING_EXCEPTION_TYPES = [
  "unmatched_parcel",
  "wrong_item",
  "overage_uncommissioned",
  "shortage_confirmed",
  "damaged_outer",
  "damaged_item",
  "missing_component",
  "duplicate_waybill_scan",
  "mislabelled_item",
] as const;

export const startSessionSchema = z.object({
  warehouse_id: z.string().uuid().optional(),
  workstation_id: z.string().uuid().optional(),
  notes: z.string().trim().max(1000).optional(),
  close_existing: z.boolean().default(true),
});

export const closeSessionSchema = z.object({
  notes: z.string().trim().max(1000).optional(),
});

export const scanCodeSchema = z.object({
  raw_code: z.string().trim().min(1).max(120),
  carrier_code: z.string().trim().min(1).max(40).optional(),
});

export const continuousCheckInSchema = z.object({
  session_id: z.string().uuid().optional(),
  warehouse_id: z.string().uuid().optional(),
  workstation_id: z.string().uuid().optional(),
  tracking_no: z.string().trim().min(5).max(80),
  carrier_code: z.string().trim().min(1).max(40).optional(),
  weight_g: z.number().int().positive().max(500_000).optional(),
  advice_id: z.string().uuid().optional(),
  outer_media_ids: z.array(z.string().uuid()).min(1).max(12),
  outer_condition: z.enum(OUTER_CONDITIONS).default("intact"),
  condition_note: z.string().trim().max(1000).optional(),
  location_id: z.string().uuid().optional(),
  declared_parcel_count: z.number().int().positive().max(200).optional(),
  auto_print_parcel_label: z.boolean().default(false),
  print_mode: z.enum(["browser_pdf", "local_bridge"]).default("browser_pdf"),
  device_id: z.string().uuid().optional(),
});

export const unpackPackageSchema = z
  .object({
    revision: z.number().int().positive(),
    batch_units: z
      .object({
        quantity: z.number().int().min(1).max(100),
        location_id: z.string().uuid(),
        component_roles: z.array(z.enum(COMPONENT_ROLES)).max(10).optional(),
      })
      .optional(),
    items: z
      .array(
        z.object({
          code: z.string().trim().max(64).optional(),
          location_id: z.string().uuid(),
          component_of: z.string().uuid().optional(),
          component_role: z.enum(COMPONENT_ROLES).optional(),
        }),
      )
      .max(100)
      .optional(),
    complete_unpack: z.boolean().default(false),
    empty_parcel_confirmed: z.boolean().default(false),
  })
  .refine(
    (v) => Boolean(v.batch_units) || Boolean(v.items?.length) || v.complete_unpack,
    { message: "Provide batch_units, explicit items, or complete_unpack." },
  );

export const batchIdentifySchema = z.object({
  revision: z.number().int().positive(),
  mode: z
    .enum(["same_scope_batch", "single_item", "uncommissioned_extra", "wrong_item", "wrong_item_exception"])
    .default("same_scope_batch"),
  item_ids: z.array(z.string().uuid()).min(1).max(100),
  order_id: z.string().uuid().optional(),
  order_line_id: z.string().uuid().optional(),
  service_group_id: z.string().uuid().optional(),
  expected_item_ids: z.array(z.string().uuid()).optional(),
  evidence_media_ids: z.array(z.string().uuid()).max(12).optional(),
  observed_attributes: z.record(z.string(), z.unknown()).optional(),
  note: z.string().trim().max(1000).optional(),
  force_tracking_mismatch: z.boolean().optional(),
  override_reason: z.string().trim().max(1000).optional(),
  require_label_readback: z.boolean().default(true),
  auto_create_print_job: z.boolean().default(false),
  print_mode: z.enum(["browser_pdf", "local_bridge"]).default("browser_pdf"),
  device_id: z.string().uuid().optional(),
  workstation_id: z.string().uuid().optional(),
});

export const recordReceivingExceptionSchema = z.object({
  revision: z.number().int().positive().optional(),
  exception_type: z.enum(RECEIVING_EXCEPTION_TYPES),
  scope_level: z.enum(["parcel_level", "sku_level", "item_level"]).default("item_level"),
  order_id: z.string().uuid().optional(),
  order_line_id: z.string().uuid().optional(),
  service_group_id: z.string().uuid().optional(),
  item_id: z.string().uuid().optional(),
  expected_qty: z.number().int().nonnegative().optional(),
  actual_qty: z.number().int().nonnegative().optional(),
  note: z.string().trim().min(4).max(1000),
  evidence_media_ids: z.array(z.string().uuid()).max(12).optional(),
  print_job_item_id: z.string().uuid().optional(),
  customer_options: z.array(z.string().trim().min(1).max(64)).optional(),
});

export const resolveReceivingExceptionSchema = z.object({
  note: z.string().trim().min(2).max(1000),
  resolve_order_blocks: z.boolean().default(false),
});

export const verifyReceivingReadbackSchema = z
  .object({
    session_id: z.string().uuid().optional(),
    print_job_id: z.string().uuid().optional(),
    package_id: z.string().uuid().optional(),
    scanned_codes: z.array(z.string().trim().min(1).max(80)).min(1).max(100),
    scanner_device_id: z.string().uuid().optional(),
  })
  .refine((v) => Boolean(v.print_job_id) || Boolean(v.package_id), {
    message: "Provide print_job_id or package_id for sticker readback verification.",
  });

async function bumpSessionCounts(
  db: DB,
  sessionId: string,
  delta: { scanned?: number; checkedIn?: number; unmatched?: number; duplicateBlocked?: number },
) {
  const res = await db.query<{ id: string }>(
    `UPDATE receiving_sessions
     SET scanned_count = scanned_count + $2,
         checked_in_count = checked_in_count + $3,
         unmatched_count = unmatched_count + $4,
         duplicate_blocked_count = duplicate_blocked_count + $5
     WHERE id = $1 AND status = 'active'
     RETURNING id`,
    [
      sessionId,
      delta.scanned ?? 1,
      delta.checkedIn ?? 0,
      delta.unmatched ?? 0,
      delta.duplicateBlocked ?? 0,
    ],
  );
  guard(res.rowCount === 1, "RECEIVING_SESSION_CLOSED", "Receiving session is closed.", 409);
}

async function persistBlockedScanAudit(params: {
  sessionId?: string | null;
  warehouseId?: string | null;
  operatorId: string;
  rawCode: string;
  normalizedCode: string;
  detectedKind: "test_label_blocked" | "invalid" | "item" | "tracking";
  outcome: "blocked_test_label" | "invalid_code" | "readback_mismatch";
  packageId?: string | null;
  itemId?: string | null;
  detail?: Record<string, unknown>;
}) {
  await pool
    .query(
      `INSERT INTO receiving_scan_events
         (session_id, warehouse_id, operator_id, raw_code, normalized_code, detected_kind, outcome, package_id, item_id, detail)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10::jsonb)`,
      [
        params.sessionId ?? null,
        params.warehouseId ?? null,
        params.operatorId,
        params.rawCode,
        params.normalizedCode,
        params.detectedKind,
        params.outcome,
        params.packageId ?? null,
        params.itemId ?? null,
        JSON.stringify(params.detail ?? {}),
      ],
    )
    .catch(() => undefined);
}

async function allocateUniqueSampleCode(db: DB, reserved: Set<string>): Promise<string> {
  for (let attempt = 0; attempt < 25; attempt++) {
    const candidate = sampleCode(attempt >= 8 ? 6 : 5).toUpperCase();
    const stripped = candidate.replace(/-/g, "");
    if (reserved.has(stripped)) continue;
    await lock(db, "sample-code:" + stripped);
    const exists = (
      await db.query<{ id: string }>(
        "SELECT id FROM warehouse_items WHERE replace(upper(code), '-', '') = $1 LIMIT 1",
        [stripped],
      )
    ).rows[0];
    if (!exists) {
      reserved.add(stripped);
      return candidate;
    }
  }
  guard(false, "SAMPLE_CODE_EXHAUSTED", "Could not allocate a unique physical item code. Retry.", 503);
}

async function resolveTargetWarehouseId(
  db: DB,
  actor: Actor,
  requestedWarehouseId?: string,
  requestedWorkstationId?: string,
): Promise<{ warehouseId: string | null; workstationId: string | null }> {
  let workstationId: string | null = requestedWorkstationId ?? null;
  let wsWarehouseId: string | null = null;
  if (workstationId) {
    const ws = await one<{ id: string; warehouse_id: string; status: string }>(
      db,
      "SELECT id, warehouse_id, status FROM workstations WHERE id = $1",
      [workstationId],
    );
    guard(ws.status === "active", "VALIDATION_FAILED", "Selected workstation is not active.", 422);
    wsWarehouseId = ws.warehouse_id;
  }

  let warehouseId = requestedWarehouseId ?? wsWarehouseId ?? null;
  if (requestedWarehouseId && wsWarehouseId) {
    guard(
      requestedWarehouseId === wsWarehouseId,
      "WAREHOUSE_LOCATION_MISMATCH",
      "Workstation does not belong to the selected warehouse.",
      422,
    );
  }

  if (warehouseId) {
    const wh = await one<{ id: string; status: string }>(
      db,
      "SELECT id, status FROM warehouses WHERE id = $1",
      [warehouseId],
    );
    guard(wh.status === "active", "VALIDATION_FAILED", "Selected warehouse is not active.", 422);
    await assertWarehouseAccess(db, actor, warehouseId);
    return { warehouseId, workstationId };
  }

  const scoped = await resolveScopedWarehouses(db, actor);
  if (scoped && scoped.length > 0) {
    warehouseId = scoped[0]!;
  } else {
    const defaultWh = (
      await db.query<{ id: string }>(
        "SELECT id FROM warehouses WHERE status = 'active' ORDER BY created_at ASC, warehouse_code ASC LIMIT 1",
      )
    ).rows[0];
    warehouseId = defaultWh?.id ?? null;
  }
  return { warehouseId, workstationId };
}

export async function startReceivingSession(db: DB, actor: Actor, rawInput: unknown) {
  role(actor, "receiver", "warehouse_admin");
  const input = startSessionSchema.parse(rawInput ?? {});
  const { warehouseId, workstationId } = await resolveTargetWarehouseId(
    db,
    actor,
    input.warehouse_id,
    input.workstation_id,
  );

  if (input.close_existing) {
    await db.query(
      `UPDATE receiving_sessions
       SET status = 'closed', closed_at = now()
       WHERE operator_id = $1 AND status = 'active'`,
      [actor.id],
    );
  } else {
    const active = (
      await db.query(
        `SELECT * FROM receiving_sessions
         WHERE operator_id = $1 AND status = 'active'
           AND ($2::uuid IS NULL OR warehouse_id IS NULL OR warehouse_id = $2)
         ORDER BY started_at DESC LIMIT 1`,
        [actor.id, warehouseId],
      )
    ).rows[0];
    if (active) return active;
  }

  const created = await one<Record<string, any>>(
    db,
    `INSERT INTO receiving_sessions (warehouse_id, workstation_id, operator_id, status, notes)
     VALUES ($1, $2, $3, 'active', $4)
     RETURNING *`,
    [warehouseId, workstationId, actor.id, input.notes ?? null],
  );
  await audit(db, actor, "start_receiving_session", "receiving_sessions", created.id, {
    warehouse_id: warehouseId,
    workstation_id: workstationId,
  });
  return created;
}

export async function closeReceivingSession(db: DB, actor: Actor, sessionId: string, rawInput: unknown) {
  role(actor, "receiver", "warehouse_admin");
  const input = closeSessionSchema.parse(rawInput ?? {});
  const session = await one<Record<string, any>>(
    db,
    "SELECT * FROM receiving_sessions WHERE id = $1 FOR UPDATE",
    [sessionId],
  );
  await assertWarehouseAccess(db, actor, session.warehouse_id ?? null);
  guard(
    session.operator_id === actor.id || actor.roles.includes("warehouse_admin"),
    "FORBIDDEN",
    "Only the session operator or warehouse admin can close this receiving session.",
    403,
  );
  guard(session.status === "active", "RECEIVING_SESSION_CLOSED", "Receiving session is already closed.", 409);

  const closed = await one<Record<string, any>>(
    db,
    `UPDATE receiving_sessions
     SET status = 'closed',
         closed_at = now(),
         notes = COALESCE($2, notes)
     WHERE id = $1
     RETURNING *`,
    [sessionId, input.notes ?? null],
  );
  await audit(db, actor, "close_receiving_session", "receiving_sessions", sessionId, {
    scanned_count: closed.scanned_count,
    checked_in_count: closed.checked_in_count,
  });
  return closed;
}

export async function getReceivingWorkbenchState(
  db: DB,
  actor: Actor,
  query: { warehouse_id?: string } = {},
) {
  role(actor, "receiver", "warehouse_admin", "support", "super_admin");
  if (query.warehouse_id) {
    await assertWarehouseAccess(db, actor, query.warehouse_id);
  }
  const scoped = await resolveScopedWarehouses(db, actor);
  const effectiveFilter = query.warehouse_id ? [query.warehouse_id] : scoped;

  const activeSession = (
    await db.query(
      `SELECT rs.*, w.warehouse_code, w.name_zh AS warehouse_name_zh, ws.station_code
       FROM receiving_sessions rs
       LEFT JOIN warehouses w ON w.id = rs.warehouse_id
       LEFT JOIN workstations ws ON ws.id = rs.workstation_id
       WHERE rs.operator_id = $1 AND rs.status = 'active'
         AND ($2::uuid[] IS NULL OR rs.warehouse_id = ANY($2::uuid[]))
       ORDER BY rs.started_at DESC LIMIT 1`,
      [actor.id, effectiveFilter],
    )
  ).rows[0] ?? null;

  const recentScans = activeSession
    ? (
        await db.query(
          `SELECT * FROM receiving_scan_events WHERE session_id = $1
             AND ($2::uuid[] IS NULL OR warehouse_id = ANY($2::uuid[]))
           ORDER BY created_at DESC LIMIT 25`,
          [activeSession.id,effectiveFilter],
        )
      ).rows
    : (
        await db.query(
          `SELECT * FROM receiving_scan_events
           WHERE operator_id = $1
             AND ($2::uuid[] IS NULL OR warehouse_id = ANY($2::uuid[]))
           ORDER BY created_at DESC LIMIT 25`,
          [actor.id, effectiveFilter],
        )
      ).rows;

  const pendingPackages = (
    await db.query(
      `SELECT p.id, p.code, p.state, p.unpack_status, p.outer_condition, p.revision,
              p.received_quantity, p.weight_g, p.received_at, p.warehouse_id, p.condition_note,
              sl.code AS location_code, sl.zone AS location_zone,
              t.tracking_norm, t.carrier_code,
              (SELECT crp.receiving_code FROM customer_receiving_profiles crp WHERE crp.org_id = p.org_id LIMIT 1) AS receiving_code,
              (SELECT count(*)::int FROM warehouse_items wi WHERE wi.package_id = p.id AND wi.parent_item_id IS NULL) AS physical_unit_count,
              (SELECT count(*)::int FROM warehouse_items wi WHERE wi.package_id = p.id AND wi.parent_item_id IS NOT NULL) AS component_count,
              (SELECT count(*)::int FROM warehouse_items wi WHERE wi.package_id = p.id AND wi.parent_item_id IS NULL AND wi.identity_state = 'pending') AS unidentified_count,
              (SELECT count(*)::int FROM receiving_exceptions re WHERE re.package_id = p.id AND re.status IN ('open', 'waiting_customer')) AS open_exception_count
       FROM packages p
       LEFT JOIN storage_locations sl ON sl.id = p.location_id
       LEFT JOIN tracking_records t ON t.package_id = p.id AND t.direction = 'inbound' AND t.closed_at IS NULL
       WHERE ($1::uuid[] IS NULL OR (
         COALESCE(p.warehouse_id,sl.warehouse_id)=ANY($1::uuid[])
         AND (sl.warehouse_id IS NULL OR p.warehouse_id IS NULL OR sl.warehouse_id=p.warehouse_id)
       ))
       ORDER BY p.received_at DESC NULLS LAST, p.id DESC
       LIMIT 60`,
      [effectiveFilter],
    )
  ).rows;

  const openExceptions = (
    await db.query(
      `SELECT re.*, p.code AS package_code, wi.code AS item_code, o.public_no AS order_public_no,
              k.public_no AS ticket_no
       FROM receiving_exceptions re
       JOIN packages p ON p.id = re.package_id
       LEFT JOIN storage_locations sl ON sl.id=p.location_id
       LEFT JOIN warehouse_items wi ON wi.id = re.item_id
       LEFT JOIN orders o ON o.id = re.order_id
       LEFT JOIN tickets k ON k.id = re.ticket_id
       WHERE re.status IN ('open', 'waiting_customer')
         AND ($1::uuid[] IS NULL OR (
           COALESCE(p.warehouse_id,sl.warehouse_id)=ANY($1::uuid[])
           AND (sl.warehouse_id IS NULL OR p.warehouse_id IS NULL OR sl.warehouse_id=p.warehouse_id)
           AND (re.warehouse_id IS NULL OR re.warehouse_id=COALESCE(p.warehouse_id,sl.warehouse_id))
         ))
       ORDER BY re.created_at DESC
       LIMIT 50`,
      [effectiveFilter],
    )
  ).rows;

  const warehouses = (
    await db.query(
      `SELECT id, warehouse_code, name_zh, name_en
       FROM warehouses
       WHERE status = 'active'
         AND ($1::uuid[] IS NULL OR id = ANY($1::uuid[]))
       ORDER BY warehouse_code ASC`,
      [effectiveFilter],
    )
  ).rows;

  const locations = (
    await db.query(
      `SELECT id, code, zone, warehouse_id
       FROM storage_locations
       WHERE active
         AND ($1::uuid[] IS NULL OR warehouse_id = ANY($1::uuid[]))
       ORDER BY code ASC`,
      [effectiveFilter],
    )
  ).rows;

  const workstations = (
    await db.query(
      `SELECT id, station_code, name_zh, warehouse_id, station_type
       FROM workstations
       WHERE status = 'active'
         AND ($1::uuid[] IS NULL OR warehouse_id = ANY($1::uuid[]))
       ORDER BY station_code ASC`,
      [effectiveFilter],
    )
  ).rows;

  return {
    active_session: activeSession,
    recent_scans: recentScans,
    packages: pendingPackages,
    open_exceptions: openExceptions,
    warehouses,
    locations,
    workstations,
  };
}

export async function scanReceivingCode(
  db: DB,
  actor: Actor,
  sessionId: string,
  rawInput: unknown,
) {
  role(actor, "receiver", "warehouse_admin");
  const input = scanCodeSchema.parse(rawInput);
  const session = await one<{ id: string; warehouse_id: string | null; status: string }>(
    db,
    "SELECT id, warehouse_id, status FROM receiving_sessions WHERE id = $1",
    [sessionId],
  );
  await assertWarehouseAccess(db, actor, session.warehouse_id);
  guard(session.status === "active", "RECEIVING_SESSION_CLOSED", "Receiving session is closed. Start a new session.", 409);

  const rawCode = input.raw_code.trim();
  const normalizedUpper = rawCode.replace(/\s+/g, "").toUpperCase();

  // 1. Test label blocker (persists audit on pool even while returning HTTP 422)
  if (/^TEST-/i.test(normalizedUpper)) {
    await persistBlockedScanAudit({
      sessionId,
      warehouseId: session.warehouse_id,
      operatorId: actor.id,
      rawCode,
      normalizedCode: normalizedUpper,
      detectedKind: "test_label_blocked",
      outcome: "blocked_test_label",
      detail: { reason: "Test print label rejected from receiving workflow" },
    });
    guard(
      false,
      "TEST_LABEL_NOT_FOR_PRODUCTION",
      "Test print labels (TEST-*) cannot enter production warehouse workflows.",
      422,
    );
  }

  // 2. Malformed / non-barcode input -> persist invalid scan event + clear previous context
  if (!/^[A-Z0-9-]{4,80}$/.test(normalizedUpper)) {
    await bumpSessionCounts(db, sessionId, { scanned: 1 });
    const ev = await one<Record<string, any>>(
      db,
      `INSERT INTO receiving_scan_events
         (session_id, warehouse_id, operator_id, raw_code, normalized_code, detected_kind, outcome, detail)
       VALUES ($1, $2, $3, $4, $5, 'invalid', 'invalid_code', $6::jsonb)
       RETURNING *`,
      [
        sessionId,
        session.warehouse_id,
        actor.id,
        rawCode,
        normalizedUpper,
        JSON.stringify({ clear_previous_context: true }),
      ],
    );
    return {
      valid: false,
      clear_previous_context: true,
      detected_kind: "invalid" as const,
      outcome: "invalid_code" as const,
      error_code: "SCAN_CODE_INVALID",
      message: "Unrecognized barcode format; previous scan context has been cleared.",
      scan_event: ev,
    };
  }

  // 3. Physical package code (P...)
  if (/^P(?:\d{5,8}|-[A-Z0-9-]{3,64})$/.test(normalizedUpper)) {
    const pkg = (
      await db.query<{
        id: string;
        code: string;
        state: string;
        unpack_status: string;
        warehouse_id: string | null;
        org_id: string | null;
        received_quantity: number;
      }>(
        `SELECT id, code, state, unpack_status, warehouse_id, org_id, received_quantity
         FROM packages WHERE replace(upper(code), '-', '') = replace($1, '-', '') LIMIT 1`,
        [normalizedUpper],
      )
    ).rows[0];
    if (pkg) {
      await assertWarehouseAccess(db, actor, pkg.warehouse_id);
      await bumpSessionCounts(db, sessionId, { scanned: 1 });
      const ev = await one<Record<string, any>>(
        db,
        `INSERT INTO receiving_scan_events
           (session_id, warehouse_id, operator_id, raw_code, normalized_code, detected_kind, outcome, package_id, detail)
         VALUES ($1, $2, $3, $4, $5, 'package', 'matched', $6, $7::jsonb)
         RETURNING *`,
        [sessionId, session.warehouse_id, actor.id, rawCode, pkg.code, pkg.id, JSON.stringify({ state: pkg.state })],
      );
      return {
        valid: true,
        clear_previous_context: false,
        detected_kind: "package" as const,
        outcome: "matched" as const,
        package: pkg,
        scan_event: ev,
        allowed_actions: ["open_package", "unpack_items", "identify_items"],
      };
    }
  }

  // 4. Physical item code (S... / DSP...)
  if (sampleCodePattern.test(normalizedUpper)) {
    const item = (
      await db.query<{
        id: string;
        code: string;
        package_id: string;
        warehouse_id: string | null;
        identity_state: string;
        commission_state: string;
      }>(
        `SELECT w.id, w.code, w.package_id, p.warehouse_id, w.identity_state, w.commission_state
         FROM warehouse_items w
         JOIN packages p ON p.id = w.package_id
         WHERE replace(upper(w.code), '-', '') = replace($1, '-', '') LIMIT 1`,
        [normalizedUpper],
      )
    ).rows[0];
    if (item) {
      await assertWarehouseAccess(db, actor, item.warehouse_id);
      await bumpSessionCounts(db, sessionId, { scanned: 1 });
      const ev = await one<Record<string, any>>(
        db,
        `INSERT INTO receiving_scan_events
           (session_id, warehouse_id, operator_id, raw_code, normalized_code, detected_kind, outcome, package_id, item_id, detail)
         VALUES ($1, $2, $3, $4, $5, 'item', 'matched', $6, $7, $8::jsonb)
         RETURNING *`,
        [
          sessionId,
          session.warehouse_id,
          actor.id,
          rawCode,
          item.code,
          item.package_id,
          item.id,
          JSON.stringify({ identity_state: item.identity_state, commission_state: item.commission_state }),
        ],
      );
      return {
        valid: true,
        clear_previous_context: false,
        detected_kind: "item" as const,
        outcome: "matched" as const,
        item,
        scan_event: ev,
        allowed_actions: ["open_item", "verify_readback", "identify_items"],
      };
    }
  }

  // 5. Inbound waybill scan
  const trackingNorm = waybill(normalizedUpper);
  const carrier = input.carrier_code ? await validCarrier(db, input.carrier_code) : undefined;
  const rows = await candidates(db, trackingNorm, carrier);

  if (rows.length > 1) {
    await bumpSessionCounts(db, sessionId, { scanned: 1 });
    const ev = await one<Record<string, any>>(
      db,
      `INSERT INTO receiving_scan_events
         (session_id, warehouse_id, operator_id, raw_code, normalized_code, detected_kind, outcome, detail)
       VALUES ($1, $2, $3, $4, $5, 'tracking', 'ambiguous', $6::jsonb)
       RETURNING *`,
      [sessionId, session.warehouse_id, actor.id, rawCode, trackingNorm, JSON.stringify({ candidate_count: rows.length })],
    );
    return {
      valid: true,
      clear_previous_context: false,
      detected_kind: "tracking" as const,
      outcome: "ambiguous" as const,
      tracking_no: trackingNorm,
      candidate_count: rows.length,
      scan_event: ev,
      allowed_actions: ["select_carrier"],
    };
  }

  const t = rows[0];
  if (t?.package_id) {
    const existingPkg = await one<{
      id: string;
      code: string;
      state: string;
      unpack_status: string;
      revision: number;
      warehouse_id: string | null;
      received_quantity: number;
    }>(
      db,
      "SELECT id, code, state, unpack_status, revision, warehouse_id, received_quantity FROM packages WHERE id = $1",
      [t.package_id],
    );
    await assertWarehouseAccess(db, actor, existingPkg.warehouse_id);
    await bumpSessionCounts(db, sessionId, { scanned: 1, duplicateBlocked: 1 });
    const ev = await one<Record<string, any>>(
      db,
      `INSERT INTO receiving_scan_events
         (session_id, warehouse_id, operator_id, raw_code, normalized_code, detected_kind, outcome, package_id, detail)
       VALUES ($1, $2, $3, $4, $5, 'tracking', 'duplicate_waybill', $6, $7::jsonb)
       RETURNING *`,
      [
        sessionId,
        session.warehouse_id,
        actor.id,
        rawCode,
        trackingNorm,
        existingPkg.id,
        JSON.stringify({ duplicate_detected: true, package_code: existingPkg.code }),
      ],
    );
    return {
      valid: true,
      duplicate_detected: true,
      clear_previous_context: false,
      detected_kind: "tracking" as const,
      outcome: "duplicate_waybill" as const,
      tracking_no: trackingNorm,
      receiving_code: t.receiving_code ?? null,
      package: existingPkg,
      scan_event: ev,
      allowed_actions: ["open_package", "unpack_items", "identify_items"],
    };
  }

  let groupBindings: Record<string, unknown>[] = [];
  let orderIds: string[] = [];
  if (t?.advice_id) {
    orderIds = (
      await db.query<{ order_id: string }>(
        "SELECT order_id FROM advice_orders WHERE advice_id = $1 ORDER BY order_id",
        [t.advice_id],
      )
    ).rows.map((r) => r.order_id);
    groupBindings = (
      await db.query(
        `SELECT pgb.id, pgb.order_id, pgb.service_group_id, pgb.order_line_id,
                pgb.expected_parcel_qty, pgb.supplier_alias, pgb.po_ref,
                csg.group_short_code, csg.group_label, csg.expected_inbound_qty, csg.purchased_base_inspection_qty
         FROM parcel_group_bindings pgb
         LEFT JOIN commerce_service_groups csg ON csg.id = pgb.service_group_id AND csg.org_id = pgb.org_id
         WHERE pgb.advice_id = $1
         ORDER BY pgb.created_at ASC`,
        [t.advice_id],
      )
    ).rows;
  }

  const outcome = !t ? "unmatched" : orderIds.length > 0 ? "matched" : t.org_id ? "user_only" : "unmatched";
  await bumpSessionCounts(db, sessionId, { scanned: 1 });
  const ev = await one<Record<string, any>>(
    db,
    `INSERT INTO receiving_scan_events
       (session_id, warehouse_id, operator_id, raw_code, normalized_code, detected_kind, outcome, detail)
     VALUES ($1, $2, $3, $4, $5, 'tracking', $6, $7::jsonb)
     RETURNING *`,
    [
      sessionId,
      session.warehouse_id,
      actor.id,
      rawCode,
      trackingNorm,
      outcome,
      JSON.stringify({ advice_id: t?.advice_id ?? null, order_ids: orderIds }),
    ],
  );
  const intakeContext =
    outcome === "matched" || outcome === "user_only"
      ? await getIntakeContext(db, actor, { tracking_no: trackingNorm })
      : null;

  return {
    valid: true,
    duplicate_detected: false,
    clear_previous_context: false,
    detected_kind: "tracking" as const,
    outcome,
    tracking_no: trackingNorm,
    advice_id: t?.advice_id ?? null,
    receiving_code: t?.receiving_code ?? null,
    order_ids: orderIds,
    group_bindings: groupBindings,
    intake_context: intakeContext,
    scan_event: ev,
    allowed_actions: outcome === "unmatched" ? ["check_in_unmatched"] : ["check_in"],
  };
}

export async function continuousCheckInParcel(db: DB, actor: Actor, rawInput: unknown) {
  role(actor, "receiver", "warehouse_admin");
  const input = continuousCheckInSchema.parse(rawInput);

  let sessionWarehouseId: string | null = null;
  if (input.session_id) {
    const sess = await one<{ id: string; warehouse_id: string | null; status: string }>(
      db,
      "SELECT id, warehouse_id, status FROM receiving_sessions WHERE id = $1",
      [input.session_id],
    );
    guard(sess.status === "active", "RECEIVING_SESSION_CLOSED", "Receiving session is closed.", 409);
    sessionWarehouseId = sess.warehouse_id;
    await assertWarehouseAccess(db, actor, sessionWarehouseId);
  }

  let effectiveWarehouseId = input.warehouse_id ?? sessionWarehouseId ?? null;
  if (effectiveWarehouseId) {
    await assertWarehouseAccess(db, actor, effectiveWarehouseId);
  }
  if (input.location_id) {
    const loc = await one<{ id: string; warehouse_id: string | null }>(
      db,
      "SELECT id, warehouse_id FROM storage_locations WHERE id = $1",
      [input.location_id],
    );
    await assertWarehouseAccess(db, actor, loc.warehouse_id);
    if (effectiveWarehouseId && loc.warehouse_id && loc.warehouse_id !== effectiveWarehouseId) {
      guard(
        false,
        "WAREHOUSE_LOCATION_MISMATCH",
        "Selected receiving location does not belong to the active warehouse.",
        422,
      );
    }
    effectiveWarehouseId = effectiveWarehouseId ?? loc.warehouse_id;
  }

  const tracking = waybill(input.tracking_no);
  const carrier = input.carrier_code ? await validCarrier(db, input.carrier_code) : undefined;
  await lock(db, "waybill:" + tracking);

  const existingMatches = await candidates(db, tracking, carrier);
  guard(existingMatches.length <= 1, "TRACKING_REVIEW_REQUIRED", "More than one parcel matches. Verify the carrier.");
  const existing = existingMatches[0];
  if (existing?.package_id) {
    const existingPkg = await one<Record<string, any>>(
      db,
      `SELECT p.*, sl.code AS location_code, sl.zone AS location_zone
       FROM packages p
       LEFT JOIN storage_locations sl ON sl.id = p.location_id
       WHERE p.id = $1`,
      [existing.package_id],
    );
    await assertWarehouseAccess(db, actor, existingPkg.warehouse_id ?? null);
    if (input.session_id) {
      await bumpSessionCounts(db, input.session_id, { scanned: 1, duplicateBlocked: 1 });
    }
    await db.query(
      `INSERT INTO receiving_scan_events
         (session_id, warehouse_id, operator_id, raw_code, normalized_code, detected_kind, outcome, package_id, detail)
       VALUES ($1, $2, $3, $4, $5, 'tracking', 'duplicate_waybill', $6, $7::jsonb)`,
      [
        input.session_id ?? null,
        effectiveWarehouseId,
        actor.id,
        input.tracking_no,
        tracking,
        existingPkg.id,
        JSON.stringify({ duplicate_detected: true, package_code: existingPkg.code }),
      ],
    );
    return {
      ...existingPkg,
      duplicate_detected: true,
      created: false,
      print_job: null,
    };
  }

  const pkg = await checkIn(db, actor, {
    tracking_no: tracking,
    carrier_code: carrier,
    weight_g: input.weight_g,
    advice_id: input.advice_id,
    outer_media_ids: input.outer_media_ids,
    outer_condition: input.outer_condition,
    condition_note: input.condition_note,
    location_id: input.location_id,
    warehouse_id: effectiveWarehouseId ?? undefined,
  });

  await db.query(
    `UPDATE packages
     SET warehouse_id = COALESCE(warehouse_id, $2),
         receiving_session_id = COALESCE(receiving_session_id, $3),
         declared_parcel_count = COALESCE(declared_parcel_count, $4),
         weight_purpose = 'logistics_receiving'
     WHERE id = $1`,
    [pkg.id, effectiveWarehouseId, input.session_id ?? null, input.declared_parcel_count ?? null],
  );

  if (input.session_id) {
    await bumpSessionCounts(db, input.session_id, {
      scanned: 1,
      checkedIn: 1,
      unmatched: pkg.state === "unmatched" ? 1 : 0,
    });
  }

  await db.query(
    `INSERT INTO receiving_scan_events
       (session_id, warehouse_id, operator_id, raw_code, normalized_code, detected_kind, outcome, package_id, detail)
     VALUES ($1, $2, $3, $4, $5, 'tracking', 'checked_in', $6, $7::jsonb)`,
    [
      input.session_id ?? null,
      effectiveWarehouseId,
      actor.id,
      input.tracking_no,
      tracking,
      pkg.id,
      JSON.stringify({ outer_condition: input.outer_condition, weight_g: input.weight_g ?? null, state: pkg.state }),
    ],
  );

  let printJob: Record<string, any> | null = null;
  if (input.auto_print_parcel_label) {
    printJob = await createPrintJob(db, actor, {
      label_type: "package",
      target_ids: [pkg.id],
      ...(effectiveWarehouseId ? { warehouse_id: effectiveWarehouseId } : {}),
      ...(input.workstation_id ? { workstation_id: input.workstation_id } : {}),
      ...(input.device_id ? { device_id: input.device_id } : {}),
      print_mode: input.print_mode,
      allow_fallback: true,
      idempotency_key: `recv-pkg:${pkg.id}`,
    });
  }

  const refreshed = await one<Record<string, any>>(
    db,
    `SELECT p.*, sl.code AS location_code, sl.zone AS location_zone
     FROM packages p
     LEFT JOIN storage_locations sl ON sl.id = p.location_id
     WHERE p.id = $1`,
    [pkg.id],
  );

  return {
    ...refreshed,
    duplicate_detected: false,
    created: true,
    print_job: printJob,
  };
}

export async function unpackPackageWithComponents(
  db: DB,
  actor: Actor,
  packageId: string,
  rawInput: unknown,
) {
  role(actor, "receiver", "warehouse_admin");
  const input = unpackPackageSchema.parse(rawInput);
  const initial = await one<{ org_id: string | null; warehouse_id: string | null }>(
    db,
    "SELECT org_id, warehouse_id FROM packages WHERE id = $1",
    [packageId],
  );
  if (initial.org_id) await lock(db, "org:" + initial.org_id);
  const pkg = await one<Record<string, any>>(
    db,
    "SELECT * FROM packages WHERE id = $1 FOR UPDATE",
    [packageId],
  );
  const parcelScope={warehouse_id:pkg.warehouse_id??null,location_id:pkg.location_id??null};
  const {scope}=await assertIntakeParcelAccess(db,actor,parcelScope);
  revision(pkg.revision, input.revision);
  const effectiveUnpack = pkg.state==="checked_in" && pkg.unpack_status==="quarantined"
    ? await verifiedLateUnpackStatus(db,packageId) ?? pkg.unpack_status
    : pkg.unpack_status;
  guard(
    pkg.state !== "quarantined" && effectiveUnpack !== "quarantined",
    "PACKAGE_QUARANTINED",
    "Quarantined parcels cannot be unpacked into regular inventory.",
  );

  const locationDemand = new Map<string, number>();
  const reservedCodes = new Set<string>();
  const preparedManualItems: Array<{
    code: string;
    location_id: string;
    component_of: string | null;
    component_role: (typeof COMPONENT_ROLES)[number] | null;
  }> = [];

  if (input.batch_units) {
    const unitQty = input.batch_units.quantity;
    const rolesCount = input.batch_units.component_roles?.length ?? 0;
    locationDemand.set(
      input.batch_units.location_id,
      (locationDemand.get(input.batch_units.location_id) ?? 0) + unitQty * (1 + rolesCount),
    );
  }

  for (const rawItem of input.items ?? []) {
    locationDemand.set(rawItem.location_id, (locationDemand.get(rawItem.location_id) ?? 0) + 1);
    if (rawItem.component_of) {
      const parent = await one<{ id: string; parent_item_id: string | null }>(
        db,
        "SELECT id, parent_item_id FROM warehouse_items WHERE id = $1 AND package_id = $2",
        [rawItem.component_of, packageId],
      );
      guard(
        !parent.parent_item_id,
        "COMPONENT_NESTING_INVALID",
        "Components must attach to a top-level item in the same package.",
        422,
      );
    } else if (rawItem.component_role) {
      guard(
        false,
        "COMPONENT_NESTING_INVALID",
        "component_role requires component_of pointing to a top-level physical unit.",
        422,
      );
    }

    let finalCode: string;
    if (rawItem.code?.trim()) {
      const normalizedCode = rawItem.code.trim().toUpperCase();
      const stripped = normalizedCode.replace(/-/g, "");
      guard(
        /^(?:(?:S|DSP)\d{5,8}|(?:S|DSP)-[A-Z0-9]{5,8})$/.test(normalizedCode),
        "SAMPLE_CODE_INVALID",
        "Use a numeric sample code such as S39204 or a previously printed label with a hyphen.",
        422,
      );
      guard(!reservedCodes.has(stripped), "SAMPLE_CODE_DUPLICATE", `Duplicate sample code ${normalizedCode}.`, 422);
      await lock(db, "sample-code:" + stripped);
      const exists = (
        await db.query<{ code: string }>(
          "SELECT code FROM warehouse_items WHERE replace(upper(code), '-', '') = $1 LIMIT 1",
          [stripped],
        )
      ).rows[0];
      guard(!exists, "SAMPLE_CODE_ALREADY_EXISTS", `Sample code ${exists?.code} has already been issued.`, 409);
      reservedCodes.add(stripped);
      finalCode = normalizedCode;
    } else {
      finalCode = await allocateUniqueSampleCode(db, reservedCodes);
    }

    preparedManualItems.push({
      code: finalCode,
      location_id: rawItem.location_id,
      component_of: rawItem.component_of ?? null,
      component_role: rawItem.component_of ? (rawItem.component_role ?? "accessory") : null,
    });
  }

  guard(effectiveUnpack!=="contents_mapped","UNPACK_ALREADY_COMPLETED",
    "This parcel already has a completed inventory. Use the controlled correction workflow.",409);
  const orderedLocations=[...locationDemand.keys()].sort();
  await lockIntakeLocations(db,scope,parcelScope,orderedLocations);
  for (const locId of orderedLocations) {
    await assertZonePurpose(db, locId, {
      hasOwner: Boolean(pkg.org_id),
      quarantined: false,
      allowReferenceZone: true,
    });
    await requireSpace(db, locId, locationDemand.get(locId)!);
  }

  const batchId = uuid();
  const createdItems: Record<string, any>[] = [];
  let physicalUnitsCreated = 0;
  let componentsCreated = 0;
  const defaultCommissionState = pkg.org_id ? "uncommissioned" : "unmatched_isolated";

  if (input.batch_units) {
    const { quantity, location_id, component_roles = [] } = input.batch_units;
    for (let idx = 0; idx < quantity; idx++) {
      const parentCode = await allocateUniqueSampleCode(db, reservedCodes);
      const parentRow = await one<Record<string, any>>(
        db,
        `INSERT INTO warehouse_items
           (code, org_id, package_id, parent_item_id, intake_batch_id, identity_state, condition_state, custody_state, location_id, received_at, item_kind, component_role, commission_state)
         VALUES ($1, $2, $3, NULL, $4, 'pending', 'unchecked', 'received', $5, now(), 'physical_unit', NULL, $6)
         RETURNING *`,
        [parentCode, pkg.org_id, packageId, batchId, location_id, defaultCommissionState],
      );
      createdItems.push(parentRow);
      physicalUnitsCreated += 1;
      await db.query(
        "INSERT INTO storage_events (item_id, to_location_id, action, operator_id) VALUES ($1, $2, 'intake', $3)",
        [parentRow.id, location_id, actor.id],
      );

      for (const compRole of component_roles) {
        const compCode = await allocateUniqueSampleCode(db, reservedCodes);
        const compRow = await one<Record<string, any>>(
          db,
          `INSERT INTO warehouse_items
             (code, org_id, package_id, parent_item_id, intake_batch_id, identity_state, condition_state, custody_state, location_id, received_at, item_kind, component_role, commission_state)
           VALUES ($1, $2, $3, $4, $5, 'pending', 'unchecked', 'received', $6, now(), 'set_component', $7, $8)
           RETURNING *`,
          [compCode, pkg.org_id, packageId, parentRow.id, batchId, location_id, compRole, defaultCommissionState],
        );
        createdItems.push(compRow);
        componentsCreated += 1;
        await db.query(
          "INSERT INTO storage_events (item_id, to_location_id, action, operator_id) VALUES ($1, $2, 'intake', $3)",
          [compRow.id, location_id, actor.id],
        );
      }
    }
  }

  for (const manualItem of preparedManualItems) {
    const isComponent = Boolean(manualItem.component_of);
    const row = await one<Record<string, any>>(
      db,
      `INSERT INTO warehouse_items
         (code, org_id, package_id, parent_item_id, intake_batch_id, identity_state, condition_state, custody_state, location_id, received_at, item_kind, component_role, commission_state)
       VALUES ($1, $2, $3, $4, $5, 'pending', 'unchecked', 'received', $6, now(), $7, $8, $9)
       RETURNING *`,
      [
        manualItem.code,
        pkg.org_id,
        packageId,
        manualItem.component_of,
        batchId,
        manualItem.location_id,
        isComponent ? "set_component" : "physical_unit",
        manualItem.component_role,
        defaultCommissionState,
      ],
    );
    createdItems.push(row);
    if (isComponent) componentsCreated += 1;
    else physicalUnitsCreated += 1;
    await db.query(
      "INSERT INTO storage_events (item_id, to_location_id, action, operator_id) VALUES ($1, $2, 'intake', $3)",
      [row.id, manualItem.location_id, actor.id],
    );
  }

  const counted=await one<{ physical_unit_count:number;component_count:number;same_owner:boolean }>(db,`
    SELECT count(*) FILTER (WHERE parent_item_id IS NULL)::int AS physical_unit_count,
      count(*) FILTER (WHERE parent_item_id IS NOT NULL)::int AS component_count,
      COALESCE(bool_and(org_id IS NOT DISTINCT FROM $2::uuid),true) AS same_owner
    FROM warehouse_items WHERE package_id=$1`,[packageId,pkg.org_id]);
  const {same_owner,...summary}=counted;
  if (input.complete_unpack) {
    guard(same_owner && summary.physical_unit_count===Number(pkg.received_quantity??0)+physicalUnitsCreated &&
      !(summary.physical_unit_count===0 && summary.component_count>0) &&
      !(input.empty_parcel_confirmed && (summary.physical_unit_count>0 || summary.component_count>0)),
      "UNPACK_COUNT_MISMATCH","Reconcile the parcel inventory before completing it.",409);
    guard(summary.physical_unit_count>0 || input.empty_parcel_confirmed,
      "UNPACK_INCOMPLETE_EMPTY","Record at least one physical item or explicitly confirm an empty parcel before completing unpack.",422);
  }

  const nextUnpackStatus=input.complete_unpack?"contents_mapped":"in_progress";

  await db.query(
    `UPDATE packages
     SET revision = revision + 1,
         received_quantity = received_quantity + $2,
         unpack_status = $3,
         contents_mapped_at = CASE WHEN $3='contents_mapped' AND unpack_status<>'contents_mapped'
           THEN statement_timestamp() ELSE contents_mapped_at END
     WHERE id = $1`,
    [packageId, physicalUnitsCreated, nextUnpackStatus],
  );

  await audit(db, actor, "unpack_package_with_components", "packages", packageId, {
    intake_batch_id: batchId,
    physical_units_created: physicalUnitsCreated,
    components_created: componentsCreated,
    unpack_status: nextUnpackStatus,
  });
  if (nextUnpackStatus==="contents_mapped" && pkg.unpack_status!=="contents_mapped") {
    await refreshOrdersAfterDeclaredCarton(db,packageId);
  }

  return {
    package_id: packageId,
    revision: Number(pkg.revision) + 1,
    unpack_status: nextUnpackStatus,
    physical_units_created: physicalUnitsCreated,
    components_created: componentsCreated,
    items: createdItems,
    summary,
  };
}

// Use the newest production row, including a voided newest row: never fall back
// to a superseded sticker. This is the ordering used by recordVerifiedLabelReadback.
const latestReceivingLabel = `
  SELECT ji.id, ji.job_id, ji.label_serial, ji.status, ji.entity_code, ji.created_at,
         ji.readback_verified_at, ji.readback_verified_by,
         (ji.rendered_fields->>'qr_payload'=ji.label_serial) AS unique_recovery_qr, j.status AS job_status, j.warehouse_id, j.job_no
  FROM label_print_job_items ji JOIN label_print_jobs j ON j.id=ji.job_id AND NOT j.is_test
  WHERE ji.target_type='item' AND ji.target_id=w.id
  ORDER BY ji.created_at DESC, ji.id DESC LIMIT 1`;

// The mutable ticket alone is not proof of the block to release. The original
// batch, creation audit and the current exception must identify the same case.
const receivingBlock = `
  SELECT ob.id, ib.id AS batch_id
  FROM identification_batches ib
  JOIN order_blocks ob ON ob.order_id=ib.order_id AND ob.reason='identity_mismatch'
    AND ob.object_key='wrong_item:' || ib.id::text AND ob.resolved_at IS NULL
  WHERE re.exception_type='wrong_item' AND re.status IN ('open','waiting_customer')
    AND ib.batch_mode='wrong_item_exception' AND ib.package_id=re.package_id AND ib.org_id=re.org_id
    AND ib.order_id=re.order_id AND ib.service_group_id IS NOT DISTINCT FROM re.service_group_id
    AND k.category='receipt_mismatch' AND k.org_id=re.org_id AND k.order_id=re.order_id
    AND k.details->>'package_id'=re.package_id::text AND k.details->>'identification_batch_id'=ib.id::text
    AND k.details->'item_ids'=to_jsonb(ib.item_ids)
    AND EXISTS (SELECT 1 FROM audit_events ae
      WHERE ae.action='identify_wrong_item_exception' AND ae.entity_type='packages'
        AND ae.entity_id=re.package_id AND ae.after->>'exception_id'=re.id::text AND ae.after->>'batch_id'=ib.id::text)`;

type ReceivingScope = { order_id?: string; order_line_id?: string; service_group_id?: string };

async function verifiedExceptionScope(db: DB, pkg: Record<string, any>, input: ReceivingScope, item?: Record<string, any>) {
  const lineId = input.order_line_id ?? item?.bound_line_id ?? null;
  let orderId = input.order_id ?? null;
  let groupId = input.service_group_id ?? item?.bound_group_id ?? null;
  guard(!item || ((!item.bound_line_id || lineId === item.bound_line_id) &&
    (!item.bound_group_id || groupId === item.bound_group_id)), "RECEIVING_EXCEPTION_SCOPE_MISMATCH",
    "Check the assignment of the selected physical unit.", 409);
  guard(pkg.org_id || (!orderId && !lineId && !groupId), "PARCEL_OWNER_UNVERIFIED",
    "Verify parcel ownership before associating an order.", 409);
  if (lineId) {
    const line = await one<{order_id: string; group_id: string | null}>(db,
      "SELECT order_id, options->>'service_group_id' AS group_id FROM order_lines WHERE id=$1 AND org_id=$2",
      [lineId, pkg.org_id]);
    guard(!orderId || orderId === line.order_id, "ORDER_LINE_NOT_IN_ORDER", "Check the order line.", 409);
    guard(!groupId || !line.group_id || groupId === line.group_id,
      "SERVICE_GROUP_NOT_IN_ORDER", "Check the service group for this order line.", 409);
    orderId = line.order_id;
    groupId ??= line.group_id;
  }
  if (groupId) {
    const group = await one<{converted_order_id: string | null}>(db,
      "SELECT converted_order_id FROM commerce_service_groups WHERE id=$1 AND org_id=$2", [groupId, pkg.org_id]);
    guard(group.converted_order_id && (!orderId || orderId === group.converted_order_id),
      "SERVICE_GROUP_NOT_IN_ORDER", "Check the paid order for the selected service group.", 409);
    orderId = group.converted_order_id;
  }
  if (orderId) {
    const order = await one<{paid_at: Date | null; related: boolean}>(db, `SELECT o.paid_at,
      (EXISTS (SELECT 1 FROM advice_orders ao WHERE ao.advice_id=$3 AND ao.order_id=o.id)
       OR EXISTS (SELECT 1 FROM warehouse_items w
         JOIN order_line_item_links a ON a.item_id=w.id AND a.org_id=o.org_id AND a.unlinked_at IS NULL
         JOIN order_lines l ON l.id=a.order_line_id AND l.order_id=o.id AND l.org_id=o.org_id
         WHERE w.package_id=$4 AND w.org_id=o.org_id AND ($5::uuid IS NULL OR l.id=$5))
       OR EXISTS (SELECT 1 FROM warehouse_items w
         JOIN commerce_service_groups g ON g.id=w.service_group_id AND g.org_id=o.org_id AND g.converted_order_id=o.id
         WHERE w.package_id=$4 AND w.org_id=o.org_id AND ($6::uuid IS NULL OR g.id=$6))) AS related
      FROM orders o WHERE o.id=$1 AND o.org_id=$2 FOR UPDATE OF o`,
      [orderId, pkg.org_id, pkg.advice_id, pkg.id, lineId, groupId]);
    guard(order.paid_at && order.related, "RECEIVING_EXCEPTION_SCOPE_MISMATCH",
      "Select a paid order associated with this parcel.", 409);
  }
  return { orderId, lineId, groupId };
}

export async function getPackageIdentificationWorkspace(db: DB, actor: Actor, packageId: string) {
  role(actor, "receiver", "warehouse_admin", "support", "super_admin");
  const parcel = await one<Record<string, any>>(
    db,
    `SELECT p.*, sl.code AS location_code, sl.zone AS location_zone,
            t.tracking_norm, t.carrier_code,
            (SELECT crp.receiving_code FROM customer_receiving_profiles crp WHERE crp.org_id = p.org_id LIMIT 1) AS receiving_code
     FROM packages p
     LEFT JOIN storage_locations sl ON sl.id = p.location_id
     LEFT JOIN tracking_records t ON t.package_id = p.id AND t.direction = 'inbound' AND t.closed_at IS NULL
     WHERE p.id = $1`,
    [packageId],
  );
  const { warehouseId } = await assertIntakeParcelAccess(db,actor,{warehouse_id:parcel.warehouse_id??null,location_id:parcel.location_id??null});
  if (parcel.state==="checked_in" && parcel.unpack_status==="quarantined") {
    parcel.unpack_status=await verifiedLateUnpackStatus(db,packageId) ?? parcel.unpack_status;
  }

  const rawItems = (
    await db.query(
      `SELECT w.*, sl.code AS location_code, sl.zone AS location_zone,
              a.order_line_id, a.expected_item_id, e.position AS expected_position,
              ol.order_id, o.public_no AS order_public_no,
              csg.group_short_code, csg.group_label,
              label.job_id AS active_print_job_id, label.id AS active_print_job_item_id,
              label.status AS active_print_item_status, label.label_serial AS active_label_serial,
              label.job_no AS active_print_job_no, label.created_at AS active_print_created_at,
              label.unique_recovery_qr AS active_print_recovery_qr
       FROM warehouse_items w
       LEFT JOIN LATERAL (${latestReceivingLabel}) label
         ON label.entity_code=w.code AND label.warehouse_id IS NOT DISTINCT FROM $2::uuid
         AND label.job_status<>'cancelled' AND label.status NOT IN ('voided','quarantined')
       LEFT JOIN storage_locations sl ON sl.id = w.location_id
       LEFT JOIN order_line_item_links a ON a.item_id = w.id AND a.unlinked_at IS NULL
       LEFT JOIN expected_items e ON e.id = a.expected_item_id
       LEFT JOIN order_lines ol ON ol.id = a.order_line_id
       LEFT JOIN orders o ON o.id = ol.order_id
       LEFT JOIN commerce_service_groups csg ON csg.id = w.service_group_id
       WHERE w.package_id = $1
       ORDER BY w.received_at ASC, w.code ASC`,
      [packageId, warehouseId],
    )
  ).rows;

  const componentsByParent = new Map<string, Record<string, any>[]>();
  const physicalUnits: Record<string, any>[] = [];
  for (const row of rawItems) {
    if (row.parent_item_id) {
      const list = componentsByParent.get(row.parent_item_id) ?? [];
      list.push(row);
      componentsByParent.set(row.parent_item_id, list);
    } else {
      physicalUnits.push(row);
    }
  }
  const structuredUnits = physicalUnits.map((u) => ({
    ...u,
    components: componentsByParent.get(u.id) ?? [],
  }));

  const intakeContext = await getIntakeContext(db, actor, { package_id: packageId });

  const serviceGroups = parcel.org_id
    ? (
        await db.query(
          `SELECT csg.id, csg.group_short_code, csg.group_label, csg.service_type,
                  csg.expected_inbound_qty, csg.purchased_base_inspection_qty, csg.converted_order_id,
                  o.public_no AS order_public_no, o.state AS order_state,
                  (SELECT array_agg(ol.id ORDER BY ol.id) FROM order_lines ol WHERE ol.order_id = o.id) AS order_line_ids
           FROM commerce_service_groups csg
           JOIN orders o ON o.id = csg.converted_order_id
           WHERE csg.org_id = $1
             AND o.paid_at IS NOT NULL
             AND o.state IN ('awaiting_samples', 'on_hold', 'samples_ready', 'queued', 'inspecting')
           ORDER BY csg.created_at DESC`,
          [parcel.org_id],
        )
      ).rows
    : [];

  const groupBindings = parcel.advice_id
    ? (
        await db.query(
          `SELECT pgb.*, csg.group_short_code, csg.group_label, o.public_no AS order_public_no
           FROM parcel_group_bindings pgb
           JOIN orders o ON o.id = pgb.order_id
           LEFT JOIN commerce_service_groups csg ON csg.id = pgb.service_group_id AND csg.org_id = pgb.org_id
           WHERE pgb.advice_id = $1
           ORDER BY pgb.created_at ASC`,
          [parcel.advice_id],
        )
      ).rows
    : [];

  const exceptions = (
    await db.query(
      `SELECT re.*, k.public_no AS ticket_no, o.public_no AS order_public_no,
              EXISTS (${receivingBlock}) AS can_resolve_order_block,
              CASE WHEN re.exception_type IN ('wrong_item','overage_uncommissioned') THEN (
                SELECT COALESCE(jsonb_agg(jsonb_build_object('id',w.id,'code',w.code) ORDER BY w.code),'[]'::jsonb)
                FROM warehouse_items w
                WHERE w.package_id=re.package_id AND w.org_id=re.org_id AND
                  (w.id=re.item_id OR EXISTS (
                    SELECT 1 FROM identification_batches b
                    JOIN audit_events ae ON ae.entity_type='packages' AND ae.entity_id=b.package_id
                      AND ae.after->>'batch_id'=b.id::text AND ae.after->>'exception_id'=re.id::text
                    WHERE b.package_id=re.package_id AND b.org_id=re.org_id AND w.id=ANY(b.item_ids)
                      AND (
                        (re.exception_type='wrong_item' AND b.batch_mode='wrong_item_exception' AND ae.action='identify_wrong_item_exception')
                        OR (re.exception_type='overage_uncommissioned' AND b.batch_mode='uncommissioned_extra' AND ae.action='identify_uncommissioned_extra')
                      )
                  ))
              ) ELSE '[]'::jsonb END AS affected_physical_units
       FROM receiving_exceptions re
       LEFT JOIN orders o ON o.id=re.order_id AND o.org_id=re.org_id AND o.org_id=$2
       LEFT JOIN tickets k ON k.id = re.ticket_id AND k.org_id IS NOT DISTINCT FROM re.org_id
         AND k.order_id IS NOT DISTINCT FROM re.order_id AND k.details->>'package_id'=re.package_id::text
       WHERE re.package_id = $1
       ORDER BY re.created_at DESC`,
      [packageId, parcel.org_id],
    )
  ).rows;

  const identificationBatches = (
    await db.query(
      `SELECT * FROM identification_batches WHERE package_id = $1 ORDER BY created_at DESC LIMIT 20`,
      [packageId],
    )
  ).rows;

  const printJobs = (
    await db.query(
      `SELECT DISTINCT j.id, j.job_no, j.label_type, j.status, j.total_items, j.verified_items, j.failed_items, j.created_at
       FROM label_print_jobs j
       JOIN label_print_job_items ji ON ji.job_id = j.id
       WHERE (ji.target_type = 'package' AND ji.target_id = $1)
          OR (ji.target_type = 'item' AND ji.target_id = ANY($2::uuid[]))
       ORDER BY j.created_at DESC LIMIT 20`,
      [packageId, rawItems.map((r) => r.id)],
    )
  ).rows;

  return {
    parcel,
    physical_units: structuredUnits,
    all_items: rawItems,
    intake_context: intakeContext,
    service_groups: serviceGroups,
    parcel_group_bindings: groupBindings,
    exceptions,
    identification_batches: identificationBatches,
    print_jobs: printJobs,
  };
}

export async function batchIdentifyPackageItems(
  db: DB,
  actor: Actor,
  packageId: string,
  rawInput: unknown,
) {
  role(actor, "receiver", "warehouse_admin");
  const input = batchIdentifySchema.parse(rawInput);
  guard(
    new Set(input.item_ids).size === input.item_ids.length,
    "SAMPLE_CODE_DUPLICATE",
    "Duplicate item IDs in identification batch.",
    422,
  );

  const initial = await one<{ org_id: string | null; warehouse_id: string | null }>(
    db,
    "SELECT org_id, warehouse_id FROM packages WHERE id = $1",
    [packageId],
  );
  guard(
    initial.org_id,
    "PARCEL_OWNER_UNVERIFIED",
    "Verify parcel customer ownership before identifying items.",
    409,
  );
  await lock(db, "org:" + initial.org_id);
  const pkg = await one<Record<string, any>>(
    db,
    "SELECT * FROM packages WHERE id = $1 AND org_id = $2 FOR UPDATE",
    [packageId, initial.org_id],
  );
  const {warehouseId} = await assertIntakeParcelAccess(db, actor, {warehouse_id: pkg.warehouse_id, location_id: pkg.location_id});
  revision(pkg.revision, input.revision);
  guard(
    pkg.state !== "quarantined",
    "PACKAGE_QUARANTINED",
    "Quarantined parcels cannot be identified.",
    409,
  );

  const sortedItemIds = [...input.item_ids].sort();
  const itemRows = (
    await db.query<
      Record<string, any> & {
        has_active_link: boolean;
        has_active_disposition: boolean;
      }
    >(
      `SELECT w.*,
              EXISTS(SELECT 1 FROM order_line_item_links l WHERE l.item_id = w.id AND l.unlinked_at IS NULL) AS has_active_link,
              EXISTS(SELECT 1 FROM disposition_requests d WHERE d.item_id = w.id AND d.state NOT IN ('completed', 'cancelled')) AS has_active_disposition
       FROM warehouse_items w
       WHERE w.id = ANY($1::uuid[]) AND w.package_id = $2
       ORDER BY w.id ASC
       FOR UPDATE`,
      [sortedItemIds, packageId],
    )
  ).rows;
  guard(
    itemRows.length === sortedItemIds.length,
    "NOT_FOUND",
    "One or more physical items do not belong to this package.",
    404,
  );

  for (const it of itemRows) {
    guard(it.org_id === initial.org_id, "ASSIGNMENT_UNAVAILABLE", "Item ownership is not aligned with parcel.", 409);
    guard(
      !it.parent_item_id && it.item_kind === "physical_unit",
      "COMPONENT_CANNOT_BE_ASSIGNED_INDEPENDENTLY",
      `Component ${it.code} belongs to a set and cannot be independently commissioned or billed.`,
      422,
    );
    guard(
      it.identity_state !== "quarantined" && it.condition_state !== "restricted",
      "ITEM_QUARANTINED",
      `Quarantined or restricted item ${it.code} cannot be identified for inspection.`,
      409,
    );
    guard(
      ["received", "stored"].includes(it.custody_state),
      "ASSIGNMENT_UNAVAILABLE",
      `Item ${it.code} is no longer in receiving custody.`,
      409,
    );
    guard(!it.has_active_link, "ITEM_ALREADY_ASSIGNED", `Item ${it.code} is already assigned to an order.`, 409);
    guard(!it.has_active_disposition, "ITEM_RESERVED", `Item ${it.code} has an active disposition.`, 409);
  }

  const componentRows = (
    await db.query<{ id: string }>(
      `SELECT id FROM warehouse_items
       WHERE parent_item_id = ANY($1::uuid[]) AND package_id = $2
       ORDER BY code ASC`,
      [sortedItemIds, packageId],
    )
  ).rows;
  const componentIds = componentRows.map((c) => c.id);
  const componentCount = componentIds.length;

  await assertReceivingAssignmentReview(db, packageId, sortedItemIds);

  const evidenceIds = [...new Set(input.evidence_media_ids ?? [])];
  if (evidenceIds.length > 0) {
    await attachEvidence(db, actor, evidenceIds, "label_photo", {
      org: initial.org_id,
      package: packageId,
    });
  }

  const normalizedMode =
    input.mode === "wrong_item" ? "wrong_item_exception" : input.mode;

  // Branch A: Uncommissioned extra items (overage) -> NEVER bill, NEVER create inspection tasks!
  if (normalizedMode === "uncommissioned_extra") {
    const {orderId, lineId, groupId} = await verifiedExceptionScope(db, pkg, input);
    const note = (input.note ?? "Uncommissioned extra physical unit(s) received inside parcel").trim();
    const batch = await one<{ id: string }>(
      db,
      `INSERT INTO identification_batches
         (org_id, package_id, order_id, order_line_id, service_group_id, batch_mode, item_ids, physical_unit_count, component_count, billing_unit_count, observed_summary, evidence_media_ids, requires_label_readback, operator_id)
       VALUES ($1, $2, $3, $10, $11, 'uncommissioned_extra', $4, $5, $6, 0, $7::jsonb, $8, false, $9)
       RETURNING id`,
      [
        initial.org_id,
        packageId,
        orderId,
        sortedItemIds,
        sortedItemIds.length,
        componentCount,
        JSON.stringify({ ...(input.observed_attributes ?? {}), note }),
        evidenceIds,
        actor.id,
        lineId,
        groupId,
      ],
    );

    for (const it of itemRows) {
      await db.query(
        `UPDATE warehouse_items
         SET identity_state = 'pending',
             custody_state = 'stored',
             commission_state = 'extra_overage',
             service_group_id = NULL,
             identification_batch_id = $2,
             actual_attributes = actual_attributes || $3::jsonb,
             revision = revision + 1
         WHERE id = $1`,
        [it.id, batch.id, JSON.stringify(input.observed_attributes ?? {})],
      );
    }

    const customerOptions = ["supplement_inspection", "hold_storage", "forward_domestic", "return_to_seller"];
    const ticketId = uuid();
    const ticketNo = code("OVR-");
    await db.query(
      `INSERT INTO tickets (id, public_no, org_id, order_id, category, state, subject, details, next_action_at)
       VALUES ($1, $2, $3, $4, 'receipt_mismatch', 'waiting_customer', $5, $6::jsonb, now() + interval '48 hours')`,
      [
        ticketId,
        ticketNo,
        initial.org_id,
        orderId,
        `Uncommissioned extra item(s) received in parcel ${pkg.code} (${sortedItemIds.length} unit(s))`,
        JSON.stringify({
          package_id: packageId,
          package_code: pkg.code,
          identification_batch_id: batch.id,
          order_line_id: lineId,
          service_group_id: groupId,
          item_ids: sortedItemIds,
          customer_options: customerOptions,
          note,
          evidence_ids: evidenceIds,
        }),
      ],
    );
    await db.query(
      `INSERT INTO ticket_events (id, ticket_id, actor_type, actor_id, kind, body, media_ids)
       VALUES ($1, $2, 'staff', $3, 'message', $4, $5)`,
      [uuid(), ticketId, actor.id, note, evidenceIds.length ? evidenceIds : null],
    );

    const exception = await one<Record<string, any>>(
      db,
      `INSERT INTO receiving_exceptions
         (org_id, warehouse_id, package_id, order_id, exception_type, scope_level, status, expected_qty, actual_qty, observed_summary, evidence_media_ids, ticket_id, customer_options, created_by, service_group_id, item_id)
       VALUES ($1, $2, $3, $4, 'overage_uncommissioned', 'item_level', 'waiting_customer', 0, $5, $6, $7, $8, $9::jsonb, $10, $11, $12)
       RETURNING *`,
      [
        initial.org_id,
        warehouseId,
        packageId,
        orderId,
        sortedItemIds.length,
        note,
        evidenceIds,
        ticketId,
        JSON.stringify(customerOptions),
        actor.id,
        groupId,
        sortedItemIds.length === 1 ? sortedItemIds[0] : null,
      ],
    );
    await db.query("UPDATE packages SET revision = revision + 1 WHERE id = $1", [packageId]);
    await event(db, "order.receiving_exception", {
      org_id: initial.org_id,
      package_id: packageId,
      order_id: orderId,
      exception_id: exception.id,
      exception_type: "overage_uncommissioned",
      ticket_id: ticketId,
    });
    await audit(db, actor, "identify_uncommissioned_extra", "packages", packageId, {
      batch_id: batch.id,
      item_ids: sortedItemIds,
      ticket_id: ticketId, order_id: orderId, order_line_id: lineId, service_group_id: groupId,
      exception_id: exception.id,
    });

    return {
      batch_id: batch.id,
      mode: "uncommissioned_extra" as const,
      physical_unit_count: sortedItemIds.length,
      component_count: componentCount,
      billing_unit_count: 0,
      item_ids: sortedItemIds,
      exception,
      ticket_no: ticketNo,
      print_job: null,
    };
  }

  // Branch B: Wrong item exception -> hold only affected items/specified order, NEVER freeze unrelated orders!
  if (normalizedMode === "wrong_item_exception") {
    const note = (input.note ?? "").trim();
    guard(
      note.length >= 4,
      "VALIDATION_FAILED",
      "Provide a clear description of the wrong item discrepancy (at least 4 characters).",
      422,
    );
    const {orderId, lineId, groupId} = await verifiedExceptionScope(db, pkg, input);
    const batch = await one<{ id: string }>(
      db,
      `INSERT INTO identification_batches
         (org_id, package_id, order_id, order_line_id, service_group_id, batch_mode, item_ids, physical_unit_count, component_count, billing_unit_count, observed_summary, evidence_media_ids, requires_label_readback, operator_id)
       VALUES ($1, $2, $3, $4, $5, 'wrong_item_exception', $6, $7, $8, 0, $9::jsonb, $10, false, $11)
       RETURNING id`,
      [
        initial.org_id,
        packageId,
        orderId,
        lineId,
        groupId,
        sortedItemIds,
        sortedItemIds.length,
        componentCount,
        JSON.stringify({ ...(input.observed_attributes ?? {}), note }),
        evidenceIds,
        actor.id,
      ],
    );

    for (const it of itemRows) {
      await db.query(
        `UPDATE warehouse_items
         SET identity_state = 'mismatch',
             custody_state = 'stored',
             commission_state = 'wrong_item_hold',
             service_group_id = NULL,
             identification_batch_id = $2,
             actual_attributes = actual_attributes || $3::jsonb,
             revision = revision + 1
         WHERE id = $1`,
        [it.id, batch.id, JSON.stringify(input.observed_attributes ?? {})],
      );
    }

    const customerOptions = ["replace_sample", "return_to_seller", "forward_domestic", "hold_storage"];
    const ticketId = uuid();
    const ticketNo = code("WRG-");
    await db.query(
      `INSERT INTO tickets (id, public_no, org_id, order_id, category, state, subject, details, next_action_at)
       VALUES ($1, $2, $3, $4, 'receipt_mismatch', 'waiting_customer', $5, $6::jsonb, now() + interval '48 hours')`,
      [
        ticketId,
        ticketNo,
        initial.org_id,
        orderId,
        `Wrong item received in parcel ${pkg.code} (${sortedItemIds.length} unit(s))`,
        JSON.stringify({
          package_id: packageId,
          package_code: pkg.code,
          identification_batch_id: batch.id,
          order_line_id: lineId,
          service_group_id: groupId,
          item_ids: sortedItemIds,
          customer_options: customerOptions,
          note,
          evidence_ids: evidenceIds,
        }),
      ],
    );
    await db.query(
      `INSERT INTO ticket_events (id, ticket_id, actor_type, actor_id, kind, body, media_ids)
       VALUES ($1, $2, 'staff', $3, 'message', $4, $5)`,
      [uuid(), ticketId, actor.id, note, evidenceIds.length ? evidenceIds : null],
    );

    if (orderId) {
      await db.query(
        `INSERT INTO order_blocks (id, order_id, reason, object_key, opened_at)
         VALUES ($1, $2, 'identity_mismatch', $3, now())
         ON CONFLICT (order_id, reason, object_key) WHERE resolved_at IS NULL DO NOTHING`,
        [uuid(), orderId, `wrong_item:${batch.id}`],
      );
    }

    const exception = await one<Record<string, any>>(
      db,
      `INSERT INTO receiving_exceptions
         (org_id, warehouse_id, package_id, order_id, service_group_id, exception_type, scope_level, status, observed_summary, evidence_media_ids, ticket_id, customer_options, created_by, item_id)
       VALUES ($1, $2, $3, $4, $5, 'wrong_item', 'item_level', 'waiting_customer', $6, $7, $8, $9::jsonb, $10, $11)
       RETURNING *`,
      [
        initial.org_id,
        warehouseId,
        packageId,
        orderId,
        groupId,
        note,
        evidenceIds,
        ticketId,
        JSON.stringify(customerOptions),
        actor.id,
        sortedItemIds.length === 1 ? sortedItemIds[0] : null,
      ],
    );
    await db.query("UPDATE packages SET revision = revision + 1 WHERE id = $1", [packageId]);
    await event(db, "order.receiving_exception", {
      org_id: initial.org_id,
      package_id: packageId,
      order_id: orderId,
      exception_id: exception.id,
      exception_type: "wrong_item",
      ticket_id: ticketId,
    });
    await audit(db, actor, "identify_wrong_item_exception", "packages", packageId, {
      batch_id: batch.id,
      item_ids: sortedItemIds,
      ticket_id: ticketId, order_id: orderId, order_line_id: lineId, service_group_id: groupId,
      exception_id: exception.id,
    });

    return {
      batch_id: batch.id,
      mode: "wrong_item_exception" as const,
      physical_unit_count: sortedItemIds.length,
      component_count: componentCount,
      billing_unit_count: 0,
      item_ids: sortedItemIds,
      exception,
      ticket_no: ticketNo,
      print_job: null,
    };
  }

  // Branch C: Same-scope batch or single item identification -> links to expected_items + optional print job
  guard(
    input.order_line_id,
    "ASSIGNMENT_REQUIRED",
    "Select an order line within the customer's paid scope for identification.",
    422,
  );
  const line = await one<{ id: string; org_id: string; order_id: string; options: Record<string, any> }>(
    db,
    "SELECT id, org_id, order_id, options FROM order_lines WHERE id = $1 AND org_id = $2",
    [input.order_line_id, initial.org_id],
  );
  const order = await one<{ id: string; public_no: string; state: string; accepts_assignment: boolean }>(
    db,
    `SELECT o.id, o.public_no, o.state, (${orderAcceptsSampleAssignmentSql}) AS accepts_assignment
     FROM orders o WHERE o.id = $1 FOR UPDATE`,
    [line.order_id],
  );
  guard(
    order.accepts_assignment,
    "ASSIGNMENT_UNAVAILABLE",
    "Order is not paid or is not in a sample-receiving state.",
    409,
  );

  const lineGroupId = typeof line.options?.service_group_id === "string" ? line.options.service_group_id : null;
  guard(!input.service_group_id || !lineGroupId || input.service_group_id === lineGroupId,
    "SERVICE_GROUP_NOT_IN_ORDER", "The selected service group does not match the order line.", 409);
  const effectiveServiceGroupId = lineGroupId ?? input.service_group_id ?? null;
  let groupRow: {
    id: string;
    org_id: string;
    converted_order_id: string | null;
    is_full_batch_inbound: boolean;
    expected_inbound_qty: number;
  } | null = null;
  if (effectiveServiceGroupId) {
    groupRow = await one<{
      id: string;
      org_id: string;
      converted_order_id: string | null;
      is_full_batch_inbound: boolean;
      expected_inbound_qty: number;
    }>(
      db,
      "SELECT id, org_id, converted_order_id, is_full_batch_inbound, expected_inbound_qty FROM commerce_service_groups WHERE id = $1",
      [effectiveServiceGroupId],
    );
    guard(
      groupRow.org_id === initial.org_id && groupRow.converted_order_id === order.id,
      "SERVICE_GROUP_NOT_IN_ORDER",
      "Selected service group does not belong to this customer order.",
      409,
    );
  }

  const deferLinkingForFullBatch = Boolean(groupRow?.is_full_batch_inbound && !input.expected_item_ids?.length);
  const availableExpected = (
    await db.query<{ id: string; position: number; declared_fields: Record<string, unknown> | null }>(
      `SELECT e.id, e.position, e.declared_fields
       FROM expected_items e
       WHERE e.order_line_id = $1
         AND e.in_scope
         AND NOT EXISTS (
           SELECT 1 FROM order_line_item_links a
           WHERE a.expected_item_id = e.id AND a.unlinked_at IS NULL
         )
       ORDER BY e.position ASC
       FOR UPDATE`,
      [line.id],
    )
  ).rows;

  let chosenExpected: typeof availableExpected = [];
  if (deferLinkingForFullBatch && groupRow) {
    const grpIdentified = await one<{ n: number }>(
      db,
      `SELECT count(*)::int AS n
       FROM warehouse_items
       WHERE service_group_id = $1 AND parent_item_id IS NULL AND identity_state = 'identified'`,
      [groupRow.id],
    );
    guard(
      grpIdentified.n + sortedItemIds.length <= groupRow.expected_inbound_qty,
      "OVERAGE_EXCEEDS_DECLARED_QTY",
      `Received batch (${grpIdentified.n + sortedItemIds.length}) exceeds declared expected inbound quantity (${groupRow.expected_inbound_qty}). Route extra items via uncommissioned_extra.`,
      409,
    );
  } else if (input.expected_item_ids?.length) {
    guard(
      input.expected_item_ids.length === sortedItemIds.length,
      "VALIDATION_FAILED",
      "expected_item_ids length must match item_ids length.",
      422,
    );
    const availMap = new Map(availableExpected.map((e) => [e.id, e]));
    const expectedByItem = new Map(input.item_ids.map((itemId, index) => [itemId, input.expected_item_ids![index]!]));
    guard(new Set(input.expected_item_ids).size === input.expected_item_ids.length,
      "VALIDATION_FAILED", "Each physical item needs a distinct expected position.", 422);
    chosenExpected = sortedItemIds.map((itemId) => {
      const eid = expectedByItem.get(itemId)!;
      const hit = availMap.get(eid);
      guard(hit, "OVERAGE_EXCEEDS_DECLARED_QTY", "One or more expected positions are already bound or out of scope.", 409);
      return hit;
    });
  } else {
    guard(
      sortedItemIds.length <= availableExpected.length,
      "OVERAGE_EXCEEDS_DECLARED_QTY",
      `Received batch (${sortedItemIds.length}) exceeds remaining unlinked declared positions (${availableExpected.length}). Route extra items via uncommissioned_extra.`,
      409,
    );
    if (availableExpected.some(exp => hasDeclaredVariant(exp.declared_fields))) {
      const remaining = new Map(availableExpected.map(exp => [exp.id, exp]));
      chosenExpected = itemRows.map(it => {
        const observed = { ...it.actual_attributes, ...input.observed_attributes };
        const matches = [...remaining.values()].filter(exp => matchesDeclaredVariant(exp.declared_fields, observed));
        const variantIds = new Set(matches.map(exp => exp.declared_fields?.declared_variant_id));
        guard(variantIds.size === 1, "EXPECTED_VARIANT_MISMATCH",
          "Enter the observed SKU, color or size to identify a single declared variant.", 409);
        const match = matches[0]!;
        remaining.delete(match.id);
        return match;
      });
    } else {
      chosenExpected = availableExpected.slice(0, sortedItemIds.length);
    }
  }
  guard(chosenExpected.every((exp, index) => matchesDeclaredVariant(exp.declared_fields, {
    ...itemRows[index]?.actual_attributes, ...input.observed_attributes,
  })), "EXPECTED_VARIANT_MISMATCH", "The observed item does not match the declared variant.", 409);

  // Tracking consistency check across chosen positions
  const pkgTrackRow = (
    await db.query<{ tracking_norm: string }>(
      "SELECT tracking_norm FROM tracking_records WHERE package_id = $1 AND direction = 'inbound' AND closed_at IS NULL ORDER BY generation DESC LIMIT 1",
      [packageId],
    )
  ).rows[0];
  const actualTrack = pkgTrackRow?.tracking_norm ? waybill(pkgTrackRow.tracking_norm) : "";
  const orderAdvisedTracks = (
    await db.query<{ tracking_norm: string }>(
      `SELECT DISTINCT tr.tracking_norm
       FROM advice_orders ao
       JOIN tracking_records tr ON tr.advice_id = ao.advice_id AND tr.direction = 'inbound' AND tr.closed_at IS NULL
       WHERE ao.order_id = $1`,
      [order.id],
    )
  ).rows.map((r) => waybill(r.tracking_norm));

  const mismatchExpected = chosenExpected.find((exp) => {
    const df = exp.declared_fields ?? {};
    const rawDecl = String(df.declared_tracking_no ?? df.tracking_no ?? df.waybill ?? df.source_tracking_no ?? "").trim();
    const declaredTrack = rawDecl ? waybill(rawDecl) : "";
    const itemMismatch = Boolean(declaredTrack && actualTrack && declaredTrack !== actualTrack);
    const orderMismatch = Boolean(
      !declaredTrack && actualTrack && orderAdvisedTracks.length > 0 && !orderAdvisedTracks.includes(actualTrack),
    );
    return itemMismatch || orderMismatch;
  });

  if (mismatchExpected) {
    const cleanReason = (input.override_reason ?? "").trim();
    guard(
      input.force_tracking_mismatch === true && cleanReason.length >= 4 && evidenceIds.length >= 1,
      "TRACKING_MISMATCH_CONFIRMATION_REQUIRED",
      "Parcel tracking differs from declared tracking; controlled override requires force_tracking_mismatch=true, override_reason (>=4 chars), and photo evidence.",
      409,
    );
  }

  const batch = await one<{ id: string }>(
    db,
    `INSERT INTO identification_batches
       (org_id, package_id, order_id, order_line_id, service_group_id, batch_mode, item_ids, physical_unit_count, component_count, billing_unit_count, observed_summary, evidence_media_ids, requires_label_readback, operator_id)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $8, $10::jsonb, $11, $12, $13)
     RETURNING id`,
    [
      initial.org_id,
      packageId,
      order.id,
      line.id,
      effectiveServiceGroupId,
      normalizedMode === "single_item" ? "single_item" : "same_scope_batch",
      sortedItemIds,
      sortedItemIds.length,
      componentCount,
      JSON.stringify({ ...(input.observed_attributes ?? {}), ...(input.note ? { note: input.note } : {}) }),
      evidenceIds,
      input.require_label_readback,
      actor.id,
    ],
  );

  for (let i = 0; i < sortedItemIds.length; i++) {
    const itemId = sortedItemIds[i]!;
    if (!deferLinkingForFullBatch) {
      const exp = chosenExpected[i]!;
      await db.query(
        `INSERT INTO order_line_item_links (org_id, order_line_id, expected_item_id, item_id, linked_at)
         VALUES ($1, $2, $3, $4, now())`,
        [initial.org_id, line.id, exp.id, itemId],
      );
    }
    await db.query(
      `UPDATE warehouse_items
       SET identity_state = 'identified',
           custody_state = 'stored',
           commission_state = 'assigned_to_order',
           service_group_id = $2,
           identified_at = now(),
           identified_by = $3,
           identification_batch_id = $4,
           label_readback_required = $5,
           label_readback_verified_at = CASE WHEN $5 THEN NULL ELSE label_readback_verified_at END,
           label_readback_verified_by = CASE WHEN $5 THEN NULL ELSE label_readback_verified_by END,
           label_readback_job_id = CASE WHEN $5 THEN NULL ELSE label_readback_job_id END,
           actual_attributes = actual_attributes || $6::jsonb,
           revision = revision + 1
       WHERE id = $1`,
      [
        itemId,
        effectiveServiceGroupId,
        actor.id,
        batch.id,
        input.require_label_readback,
        JSON.stringify(input.observed_attributes ?? {}),
      ],
    );
  }

  await db.query("UPDATE packages SET revision = revision + 1 WHERE id = $1", [packageId]);

  let printJob: Record<string, any> | null = null;
  if (input.auto_create_print_job) {
    guard(sortedItemIds.length+componentIds.length<=100,"IDENTIFY_PRINT_BATCH_TOO_LARGE",
      "Split this identification batch so no main unit or component is left without its required sticker.",422);
    printJob = await createPrintJob(db, actor, {
      label_type: "item",
      target_ids: [...sortedItemIds, ...componentIds],
      ...(pkg.warehouse_id ? { warehouse_id: pkg.warehouse_id } : {}),
      ...(input.workstation_id ? { workstation_id: input.workstation_id } : {}),
      ...(input.device_id ? { device_id: input.device_id } : {}),
      print_mode: input.print_mode,
      allow_fallback: true,
      idempotency_key: `ident-batch:${batch.id}`,
    });
  }

  await readyOrder(db, order.id);
  const refreshedOrder = await one<{ state: string }>(
    db,
    "SELECT state FROM orders WHERE id = $1",
    [order.id],
  );

  await audit(db, actor, "batch_identify_items", "packages", packageId, {
    batch_id: batch.id,
    order_id: order.id,
    order_line_id: line.id,
    physical_unit_count: sortedItemIds.length,
    component_count: componentCount,
    billing_unit_count: sortedItemIds.length,
    require_label_readback: input.require_label_readback,
  });

  return {
    batch_id: batch.id,
    mode: normalizedMode === "single_item" ? ("single_item" as const) : ("same_scope_batch" as const),
    physical_unit_count: sortedItemIds.length,
    component_count: componentCount,
    billing_unit_count: sortedItemIds.length,
    item_ids: sortedItemIds,
    component_ids: componentIds,
    order_id: order.id,
    order_public_no: order.public_no,
    order_state: refreshedOrder.state,
    label_readback_required: input.require_label_readback,
    print_job: printJob,
  };
}

export async function recordReceivingException(
  db: DB,
  actor: Actor,
  packageId: string,
  rawInput: unknown,
) {
  role(actor, "receiver", "warehouse_admin");
  const input = recordReceivingExceptionSchema.parse(rawInput);
  const initial = await one<{ org_id: string | null }>(
    db,
    "SELECT org_id FROM packages WHERE id = $1",
    [packageId],
  );
  if (initial.org_id) await lock(db, "org:" + initial.org_id);
  const pkg = await one<Record<string, any>>(
    db,
    "SELECT * FROM packages WHERE id = $1 FOR UPDATE",
    [packageId],
  );
  const { warehouseId } = await assertIntakeParcelAccess(db, actor, {warehouse_id: pkg.warehouse_id, location_id: pkg.location_id});
  if (input.revision !== undefined) revision(pkg.revision, input.revision);
  const kind = input.exception_type;
  const itemScope = input.scope_level === "item_level";
  const parcelScope = input.scope_level === "parcel_level";
  guard(itemScope === Boolean(input.item_id) &&
    (!input.print_job_item_id || (itemScope && kind === "mislabelled_item")),
    "RECEIVING_EXCEPTION_TARGET_REQUIRED", "Select a physical target for item-level exceptions only.", 422);
  if (kind === "wrong_item" || kind === "overage_uncommissioned") {
    // The mobile/single-item route must use the same isolation, ticket, billing
    // and order-block transaction as the identification workbench.
    guard(input.item_id && itemScope, "RECEIVING_EXCEPTION_TARGET_REQUIRED", "Select a physical unit.", 422);
    const result = await batchIdentifyPackageItems(db, actor, packageId, {
      revision: pkg.revision, mode: kind === "wrong_item" ? "wrong_item_exception" : "uncommissioned_extra",
      item_ids: [input.item_id], order_id: input.order_id, order_line_id: input.order_line_id,
      service_group_id: input.service_group_id, evidence_media_ids: input.evidence_media_ids, note: input.note,
    });
    guard("exception" in result && result.exception, "RECEIVING_EXCEPTION_REVIEW_REQUIRED", "Recheck the isolated unit.", 409);
    return {...result.exception, ticket_no: result.ticket_no, package_revision: Number(pkg.revision) + 1};
  }
  // Preserve a dock-level mobile observation before any unit has been recorded
  // on an unowned parcel. Once unpacked, a missing part belongs to its main unit.
  const dockObservation = kind === "missing_component" && parcelScope && !pkg.org_id &&
    !(await db.query("SELECT 1 FROM warehouse_items WHERE package_id=$1 LIMIT 1", [packageId])).rowCount;
  const scopeAllowed = kind === "mislabelled_item" ? parcelScope || itemScope
    : kind === "damaged_item" ? itemScope
    : kind === "missing_component" ? itemScope || dockObservation
    : kind === "shortage_confirmed" ? !itemScope
    : parcelScope;
  guard(scopeAllowed, "RECEIVING_EXCEPTION_TARGET_REQUIRED", "Choose a valid target for this exception.", 422);
  guard(kind !== "unmatched_parcel" || (!pkg.org_id && pkg.state === "unmatched"),
    "RECEIVING_EXCEPTION_SCOPE_MISMATCH", "This parcel has already been attributed.", 409);
  const item = input.item_id ? await one<Record<string, any>>(db, `
    SELECT w.*, sl.warehouse_id AS item_warehouse_id, a.order_line_id AS bound_line_id,
           COALESCE(parent.service_group_id,w.service_group_id) AS bound_group_id
    FROM warehouse_items w
    LEFT JOIN warehouse_items parent ON parent.id=w.parent_item_id AND parent.package_id=w.package_id
      AND parent.org_id IS NOT DISTINCT FROM w.org_id AND parent.item_kind='physical_unit'
    LEFT JOIN order_line_item_links a ON a.item_id=COALESCE(parent.id,w.id) AND a.org_id=w.org_id AND a.unlinked_at IS NULL
    LEFT JOIN storage_locations sl ON sl.id=w.location_id
    WHERE w.id=$1 AND w.package_id=$2 AND w.org_id IS NOT DISTINCT FROM $3::uuid
      AND ((w.parent_item_id IS NULL AND w.item_kind='physical_unit') OR (w.item_kind='set_component' AND parent.id IS NOT NULL))
    FOR UPDATE OF w`, [input.item_id, packageId, pkg.org_id]) : undefined;
  if (item) {
    guard((!item.item_warehouse_id || item.item_warehouse_id === warehouseId) &&
      ["received","stored"].includes(item.custody_state) && pkg.state !== "quarantined" &&
      item.identity_state !== "quarantined" && item.condition_state !== "restricted" &&
      (kind !== "missing_component" || !item.parent_item_id),
      "RECEIVING_EXCEPTION_SCOPE_MISMATCH", "Recheck the target and its current custody.", 409);
    const pending = await db.query(`SELECT 1 FROM receiving_exceptions
      WHERE package_id=$1 AND item_id=$2 AND exception_type=$3 AND status<>'resolved' LIMIT 1`,
      [packageId, item.id, kind]);
    guard(!pending.rowCount, "RECEIVING_EXCEPTION_REVIEW_REQUIRED", "Review the existing exception for this unit.", 409);
  }
  const {orderId: effectiveOrderId, lineId, groupId} = await verifiedExceptionScope(db, pkg, input, item);
  if (kind === "shortage_confirmed") {
    guard(parcelScope || effectiveOrderId, "RECEIVING_EXCEPTION_TARGET_REQUIRED", "Select the paid scope being counted.", 422);
    guard((input.expected_qty === undefined && input.actual_qty === undefined) ||
      (input.expected_qty !== undefined && input.actual_qty !== undefined && input.expected_qty > input.actual_qty),
      "RECEIVING_EXCEPTION_SCOPE_MISMATCH", "Check the expected and actual shortage counts.", 409);
  }

  // Anti-fabrication guard: NEVER allow SKU-level shortage while parcel/order unpacking is incomplete or unidentified items remain!
  if (input.exception_type === "shortage_confirmed" && input.scope_level === "sku_level") {
    guard(
      pkg.unpack_status === "contents_mapped",
      "UNIDENTIFIED_ITEMS_REMAINING",
      `Cannot confirm a SKU-level shortage before parcel ${pkg.code} finishes complete unpacking (contents_mapped).`,
      409,
    );
    const unidentifiedPkg = await one<{ n: number }>(
      db,
      `SELECT count(*)::int AS n
       FROM warehouse_items
       WHERE package_id = $1
         AND parent_item_id IS NULL
         AND identity_state = 'pending'
         AND commission_state = 'uncommissioned'`,
      [packageId],
    );
    guard(
      unidentifiedPkg.n === 0,
      "UNIDENTIFIED_ITEMS_REMAINING",
      `Cannot confirm a SKU-level shortage while ${unidentifiedPkg.n} unidentified physical item(s) remain in parcel ${pkg.code}. Identify all unpacked items first.`,
      409,
    );
    if (effectiveOrderId) {
      const incompleteOrderPkgs = await one<{ n: number }>(
        db,
        `SELECT count(*)::int AS n
         FROM advice_orders ao
         JOIN packages op ON op.advice_id = ao.advice_id
         WHERE ao.order_id = $1
           AND op.unpack_status IN ('pending', 'in_progress')`,
        [effectiveOrderId],
      );
      guard(
        incompleteOrderPkgs.n === 0,
        "UNIDENTIFIED_ITEMS_REMAINING",
        `Cannot confirm a SKU-level shortage on this order while ${incompleteOrderPkgs.n} received parcel(s) still have incomplete unpacking.`,
        409,
      );
      const unidentifiedOrderPkgs = await one<{ n: number }>(
        db,
        `SELECT count(*)::int AS n
         FROM advice_orders ao
         JOIN packages op ON op.advice_id = ao.advice_id
         JOIN warehouse_items wi ON wi.package_id = op.id
         WHERE ao.order_id = $1
           AND wi.parent_item_id IS NULL
           AND wi.identity_state = 'pending'
           AND wi.commission_state = 'uncommissioned'`,
        [effectiveOrderId],
      );
      guard(
        unidentifiedOrderPkgs.n === 0,
        "UNIDENTIFIED_ITEMS_REMAINING",
        `Cannot confirm a SKU-level shortage on this order while ${unidentifiedOrderPkgs.n} received physical item(s) remain unidentified.`,
        409,
      );
    }
  }

  const evidenceIds = [...new Set(input.evidence_media_ids ?? [])];
  if (evidenceIds.length > 0) {
    await attachEvidence(db, actor, evidenceIds, "label_photo", {
      org: pkg.org_id ?? null,
      package: packageId,
    });
  }

  let voidedPrintItem: string | null = null;
  if (item && kind === "damaged_item") {
    await db.query("UPDATE warehouse_items SET condition_state='damaged',revision=revision+1 WHERE id=$1", [item.id]);
  }
  if (item && kind === "mislabelled_item") {
    const {rows:[label]} = await withReadbackLock(() => db.query(`
      SELECT current_label.* FROM warehouse_items w
      JOIN LATERAL (${latestReceivingLabel} FOR UPDATE OF ji,j NOWAIT) current_label ON true
      WHERE w.id=$1`, [item.id]));
    const live = label && label.job_status !== "cancelled" && !["voided","quarantined"].includes(label.status);
    // Older mobile clients have no print row selector. Never guess between two
    // live labels, or silently void a previous sticker after a reprint.
    const otherLive = !input.print_job_item_id && (await db.query(`
      SELECT 1 FROM label_print_job_items ji JOIN label_print_jobs j ON j.id=ji.job_id
      WHERE ji.target_type='item' AND ji.target_id=$1 AND NOT j.is_test AND j.status<>'cancelled'
        AND ji.status NOT IN ('voided','quarantined') AND ji.id IS DISTINCT FROM $2::uuid LIMIT 1`,
      [item.id, label?.id ?? null])).rowCount;
    guard(!otherLive && (!input.print_job_item_id || (live && label.id === input.print_job_item_id)) &&
      (!live || (label.entity_code === item.code && label.warehouse_id === warehouseId &&
        ["device_printed","awaiting_readback","readback_verified"].includes(label.status))),
      "RECEIVING_LABEL_TARGET_MISMATCH", "Recheck the current production sticker on this unit.", 409);
    if (live) {
      voidedPrintItem = label.id;
      await voidPrintJobItem(db, actor, label.id, {reason: input.note.slice(0,500), quarantine: false});
    }
    // voidPrintJobItem already clears the last verified sticker. Older history
    // must never keep this unit verified, and a never-printed unit needs a label too.
    await db.query(`UPDATE warehouse_items SET label_readback_verified_at=NULL,
      label_readback_verified_by=NULL, label_readback_job_id=NULL, label_readback_required=true, revision=revision+1
      WHERE id=$1 AND ($2::uuid IS NULL OR label_readback_verified_at IS NOT NULL
        OR label_readback_verified_by IS NOT NULL OR label_readback_job_id IS NOT NULL OR NOT label_readback_required)`,
      [item.id, voidedPrintItem]);
  }

  let ticketId: string | null = null;
  let ticketNo: string | null = null;
  if (pkg.org_id) {
    ticketId = uuid();
    ticketNo = code("EXC-");
    await db.query(
      `INSERT INTO tickets (id, public_no, org_id, order_id, category, state, subject, details, next_action_at)
       VALUES ($1, $2, $3, $4, 'receipt_mismatch', 'waiting_customer', $5, $6::jsonb, now() + interval '48 hours')`,
      [
        ticketId,
        ticketNo,
        pkg.org_id,
        effectiveOrderId,
        `Parcel ${pkg.code} receiving exception (${input.exception_type})`,
        JSON.stringify({
          package_id: packageId,
          package_code: pkg.code,
          exception_type: input.exception_type,
          scope_level: input.scope_level,
          item_id: input.item_id ?? null,
          order_line_id: lineId,
          service_group_id: groupId,
          expected_qty: input.expected_qty ?? null,
          actual_qty: input.actual_qty ?? null,
          note: input.note,
          evidence_ids: evidenceIds,
        }),
      ],
    );
    await db.query(
      `INSERT INTO ticket_events (id, ticket_id, actor_type, actor_id, kind, body, media_ids)
       VALUES ($1, $2, 'staff', $3, 'message', $4, $5)`,
      [uuid(), ticketId, actor.id, input.note, evidenceIds.length ? evidenceIds : null],
    );
  }

  const exception = await one<Record<string, any>>(
    db,
    `INSERT INTO receiving_exceptions
       (org_id, warehouse_id, package_id, item_id, order_id, service_group_id, exception_type, scope_level, status, expected_qty, actual_qty, observed_summary, evidence_media_ids, ticket_id, customer_options, created_by)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15::jsonb, $16)
     RETURNING *`,
    [
      pkg.org_id ?? null,
      warehouseId,
      packageId,
      input.item_id ?? null,
      effectiveOrderId,
      groupId,
      input.exception_type,
      input.scope_level,
      pkg.org_id ? "waiting_customer" : "open",
      input.expected_qty ?? null,
      input.actual_qty ?? null,
      input.note,
      evidenceIds,
      ticketId,
      JSON.stringify(input.customer_options ?? []),
      actor.id,
    ],
  );

  await db.query("UPDATE packages SET revision = revision + 1 WHERE id = $1", [packageId]);
  if (pkg.org_id) {
    await event(db, "order.receiving_exception", {
      org_id: pkg.org_id, package_id: packageId, order_id: effectiveOrderId,
      exception_id: exception.id, exception_type: kind, ticket_id: ticketId,
    });
  }
  await audit(db, actor, "record_receiving_exception", "packages", packageId, {
    item_id: input.item_id ?? null, order_id: effectiveOrderId, order_line_id: lineId,
    service_group_id: groupId, voided_print_job_item_id: voidedPrintItem,
    evidence_media_ids: evidenceIds, ticket_id: ticketId,
    exception_id: exception.id,
    exception_type: input.exception_type,
    scope_level: input.scope_level,
    ticket_no: ticketNo,
  });

  return {
    ...exception,
    ticket_no: ticketNo,
    package_revision: Number(pkg.revision) + 1,
  };
}

export async function resolveReceivingException(
  db: DB,
  actor: Actor,
  exceptionId: string,
  rawInput: unknown,
) {
  role(actor, "receiver", "warehouse_admin", "support", "super_admin");
  const input = resolveReceivingExceptionSchema.parse(rawInput);
  guard(input.note.length >= 4 && input.note !== "仓库核实后已妥善处理", "RECEIVING_EXCEPTION_NOTE_REQUIRED",
    "Record the checks performed and their outcome.", 422);
  const initial = await one<{package_id:string; org_id:string|null}>(db,`
    SELECT re.package_id,p.org_id FROM receiving_exceptions re JOIN packages p ON p.id=re.package_id WHERE re.id=$1`,
    [exceptionId]);
  if (initial.org_id) await lock(db, "org:" + initial.org_id);
  const pkg = await one<Record<string,any>>(db, "SELECT * FROM packages WHERE id=$1 FOR UPDATE", [initial.package_id]);
  const {warehouseId} = await assertIntakeParcelAccess(db, actor, {warehouse_id:pkg.warehouse_id, location_id:pkg.location_id});
  const exc = await one<Record<string,any>>(db,
    "SELECT * FROM receiving_exceptions WHERE id=$1 AND package_id=$2 FOR UPDATE", [exceptionId, pkg.id]);
  guard(!exc.warehouse_id || exc.warehouse_id === warehouseId, "NOT_FOUND", "Receiving exception not found.", 404);
  guard(exc.status !== "resolved", "RECEIVING_EXCEPTION_ALREADY_RESOLVED",
    "This receiving exception has already been resolved.", 409);
  guard(pkg.org_id && exc.exception_type !== "unmatched_parcel" && exc.status !== "quarantined" &&
    pkg.state !== "quarantined" && (!exc.org_id || exc.org_id === pkg.org_id),
    "RECEIVING_EXCEPTION_REVIEW_REQUIRED", "Complete ownership or quarantine review through intake first.", 409);

  let verifiedJobId: string | null = null;
  if (exc.exception_type === "mislabelled_item" && exc.scope_level === "item_level") {
    // Compare timestamps inside PostgreSQL to retain microseconds. Both the
    // production row and the physical unit must attest to the replacement.
    const {rows:[verified]} = await withReadbackLock(() => db.query(`
      SELECT label.job_id FROM receiving_exceptions re
      JOIN warehouse_items w ON w.id=re.item_id AND w.package_id=re.package_id
      JOIN LATERAL (${latestReceivingLabel} FOR UPDATE OF ji,j NOWAIT) label ON true
      WHERE re.id=$1 AND w.org_id IS NOT DISTINCT FROM $2::uuid AND label.entity_code=w.code
        AND label.warehouse_id IS NOT DISTINCT FROM $3::uuid AND label.created_at>re.created_at
        AND label.unique_recovery_qr AND label.job_status<>'cancelled' AND label.status='readback_verified'
        AND label.readback_verified_at>=label.created_at AND label.readback_verified_by IS NOT NULL
        AND w.label_readback_job_id=label.job_id AND w.label_readback_verified_at>=label.created_at
        AND w.label_readback_verified_by IS NOT NULL
      FOR UPDATE OF w NOWAIT`, [exceptionId, pkg.org_id, warehouseId]));
    guard(verified, "RECEIVING_LABEL_RECHECK_REQUIRED", "Reprint and verify the new sticker on this unit first.", 409);
    verifiedJobId = verified.job_id;
  }

  if (exc.ticket_id) {
    const {rows:[ticket]} = await db.query(`SELECT k.id FROM tickets k
      WHERE k.id=$1 AND k.category='receipt_mismatch' AND k.org_id=$2 AND k.order_id IS NOT DISTINCT FROM $3::uuid
        AND k.details->>'package_id'=$4 AND k.merged_into_ticket_id IS NULL
        AND (k.warehouse_id IS NULL OR k.warehouse_id=$5)
        AND (k.details->>'exception_type' IS NULL OR k.details->>'exception_type'=$6)
        AND (k.details->>'item_id' IS NULL OR k.details->>'item_id'=$7)
      FOR UPDATE OF k`, [exc.ticket_id, exc.org_id, exc.order_id, pkg.id, warehouseId, exc.exception_type, exc.item_id]);
    guard(ticket, "RECEIVING_EXCEPTION_REVIEW_REQUIRED", "Recheck the receiving case and linked ticket.", 409);
  }

  const {rows:[block]} = await db.query(`SELECT link.* FROM receiving_exceptions re
    JOIN tickets k ON k.id=re.ticket_id JOIN LATERAL (${receivingBlock} FOR UPDATE OF ob) link ON true
    WHERE re.id=$1`, [exceptionId]);
  guard(!input.resolve_order_blocks || block, "RECEIVING_EXCEPTION_BLOCK_MISMATCH",
    "No active order block is confirmed for this case.", 409);
  guard(!block || input.resolve_order_blocks, "RECEIVING_EXCEPTION_BLOCK_CONFIRMATION_REQUIRED",
    "Confirm the outcome before releasing this case's order block.", 409);
  if (block) {
    await db.query("UPDATE order_blocks SET resolved_at=now() WHERE id=$1 AND resolved_at IS NULL", [block.id]);
  } else if (exc.exception_type === "wrong_item") {
    // A mismatched ticket must not turn a real active block into an orphan.
    const unverified = await db.query(`
      SELECT 1 FROM audit_events ae JOIN identification_batches ib ON ib.id::text=ae.after->>'batch_id'
      JOIN order_blocks ob ON ob.order_id=ib.order_id AND ob.reason='identity_mismatch'
        AND ob.object_key='wrong_item:' || ib.id::text AND ob.resolved_at IS NULL
      WHERE ae.action='identify_wrong_item_exception' AND ae.entity_type='packages'
        AND ae.entity_id=$1 AND ae.after->>'exception_id'=$2 LIMIT 1`, [pkg.id, exceptionId]);
    guard(!unverified.rowCount, "RECEIVING_EXCEPTION_BLOCK_MISMATCH", "Recheck the original wrong-item hold.", 409);
  }

  const updated = await one<Record<string,any>>(db, `UPDATE receiving_exceptions
    SET status='resolved', resolution_note=$2, resolved_by=$3, resolved_at=now(), updated_at=now()
    WHERE id=$1 RETURNING *`, [exceptionId, input.note, actor.id]);
  if (exc.ticket_id) {
    const changed = await db.query(`UPDATE tickets SET state='resolved', resolved_at=now(),
      next_action_at=NULL, next_follow_up_at=NULL, revision=revision+1
      WHERE id=$1 AND state IN ('open','waiting_customer','waiting_internal')`, [exc.ticket_id]);
    if (changed.rowCount) {
      await db.query(`INSERT INTO ticket_events (id,ticket_id,actor_type,actor_id,kind,body,visibility,source_channel)
        VALUES ($1,$2,'staff',$3,'state_change',$4,'internal','staff_portal')`, [uuid(),exc.ticket_id,actor.id,input.note]);
    }
  }
  await db.query("UPDATE packages SET revision=revision+1 WHERE id=$1", [pkg.id]);
  await audit(db, actor, "resolve_receiving_exception", "receiving_exceptions", exceptionId, {
    resolution_note: input.note, package_id: pkg.id, item_id: exc.item_id, order_id: exc.order_id,
    ticket_id: exc.ticket_id, verified_print_job_id: verifiedJobId,
    resolved_block_id: block?.id ?? null, identification_batch_id: block?.batch_id ?? null,
    resolve_order_blocks: input.resolve_order_blocks,
  });
  return updated;
}

// Reuse the same warehouse boundary for a new scan and its saved receipt.
export async function assertReceivingReadbackAccess(
  db:DB,actor:Actor,parcel:{warehouse_id:string|null;location_id:string|null}|null,
  job:{warehouse_id:string|null}|null,
) {
  if(parcel)await assertIntakeParcelAccess(db,actor,parcel);
  if(job) {
    if(!parcel && !job.warehouse_id) {
      guard(await resolveScopedWarehouses(db,actor)===null,"WAREHOUSE_SCOPE_DENIED",
        "Verify the package in its authorized warehouse before scanning its labels.",403);
    }
    await assertWarehouseAccess(db,actor,job.warehouse_id);
  }
}

export async function verifyReceivingReadback(db: DB, actor: Actor, rawInput: unknown) {
  role(actor, "receiver", "warehouse_admin", "inspector", "super_admin");
  const input = verifyReceivingReadbackSchema.parse(rawInput);
  const scannedCodes = input.scanned_codes.map((s) => s.trim().toUpperCase()).filter(Boolean);

  if (scannedCodes.some((c) => /^TEST-/.test(c))) {
    await persistBlockedScanAudit({
      sessionId: input.session_id ?? null,
      operatorId: actor.id,
      rawCode: scannedCodes.join(","),
      normalizedCode: scannedCodes.find((c) => /^TEST-/.test(c)) ?? "TEST-BLOCKED",
      detectedKind: "test_label_blocked",
      outcome: "blocked_test_label",
      packageId: input.package_id ?? null,
    });
    guard(
      false,
      "TEST_LABEL_NOT_FOR_PRODUCTION",
      "Test print labels (TEST-*) cannot pass production sticker readback verification.",
      422,
    );
  }

  const parcel=input.package_id ? await one<{id:string;code:string;warehouse_id:string|null;location_id:string|null}>(db,
    "SELECT id,code,warehouse_id,location_id FROM packages WHERE id=$1",[input.package_id]) : null;
  // The print job warehouse is fixed at creation. Leave the domain's
  // job/item write lock ordering untouched by the authorization read.
  const job=input.print_job_id ? await one<{warehouse_id:string|null}>(db,
    "SELECT warehouse_id FROM label_print_jobs WHERE id=$1",[input.print_job_id]) : null;
  await assertReceivingReadbackAccess(db,actor,parcel,job);

  if (input.print_job_id) {
    let result: Record<string, any>;
    try {
      result = await verifyPrintJobReadback(db, actor, input.print_job_id, {
        scanned_codes: scannedCodes,
        scanner_device_id: input.scanner_device_id,
      }, {packageId: input.package_id});
    } catch (err) {
      if (err instanceof Problem && err.code === "VERSION_CONFLICT") throw err;
      await persistBlockedScanAudit({
        sessionId: input.session_id ?? null,
        operatorId: actor.id,
        rawCode: scannedCodes.join(","),
        normalizedCode: scannedCodes[0] ?? "UNKNOWN",
        detectedKind: "item",
        outcome: "readback_mismatch",
        packageId: input.package_id ?? null,
        detail: { print_job_id: input.print_job_id },
      });
      throw err;
    }

    for (const codeVal of scannedCodes) {
      await db.query(
        `INSERT INTO receiving_scan_events
           (session_id, warehouse_id, operator_id, raw_code, normalized_code, detected_kind, outcome, package_id, detail)
         VALUES ($1, $2, $3, $4, $5, 'item', 'readback_verified', $6, $7::jsonb)`,
        [
          input.session_id ?? null,
          result.job?.warehouse_id ?? null,
          actor.id,
          codeVal,
          codeVal,
          input.package_id ?? null,
          JSON.stringify({ print_job_id: input.print_job_id }),
        ],
      );
    }
    return result;
  }

  // Direct package-scoped sticker readback verification
  guard(parcel,"NOT_FOUND","Receiving package not found.",404);
  const pkg=parcel;

  const pkgItems = (
    await db.query<{ id: string; code: string; identity_state: string; custody_state: string }>(
      `SELECT id, code, identity_state, custody_state
       FROM warehouse_items
       WHERE package_id = $1 AND custody_state IN ('received', 'stored') AND identity_state = 'identified'
       ORDER BY code ASC`,
      [pkg.id],
    )
  ).rows;

  const matchedIds: string[] = [];
  const unmatched: string[] = [];
  for (const sc of scannedCodes) {
    const hit = pkgItems.find(
      (it) => it.code.replace(/-/g, "").toUpperCase() === sc.replace(/-/g, "").toUpperCase(),
    );
    if (!hit) {
      unmatched.push(sc);
    } else if (!matchedIds.includes(hit.id)) {
      matchedIds.push(hit.id);
    }
  }

  if (unmatched.length > 0) {
    await persistBlockedScanAudit({
      sessionId: input.session_id ?? null,
      warehouseId: pkg.warehouse_id,
      operatorId: actor.id,
      rawCode: unmatched.join(","),
      normalizedCode: unmatched[0]!,
      detectedKind: "item",
      outcome: "readback_mismatch",
      packageId: pkg.id,
      detail: { unexpected_codes: unmatched },
    });
    guard(
      false,
      "LABEL_READBACK_MISMATCH",
      `Scanned sticker code(s) [${unmatched.join(", ")}] do not belong to identified items in parcel ${pkg.code}.`,
      409,
    );
  }

  // Validate print-job item states BEFORE acquiring FOR UPDATE locks so persistBlockedScanAudit never contends on locks.
  const candidateJobItemByItem = new Map<string, { id: string; job_id: string; status: string }>();
  for (const itemId of matchedIds) {
    const latestJobItem = (
      await db.query<{ id: string; job_id: string; status: string }>(
        `SELECT id, job_id, status
         FROM label_print_job_items
         WHERE target_type = 'item' AND target_id = $1
           AND status NOT IN ('voided', 'quarantined')
         ORDER BY created_at DESC, id DESC
         LIMIT 1`,
        [itemId],
      )
    ).rows[0];
    if (latestJobItem) {
      if (!["device_printed", "awaiting_readback", "readback_verified"].includes(latestJobItem.status)) {
        await persistBlockedScanAudit({
          sessionId: input.session_id ?? null,
          warehouseId: pkg.warehouse_id,
          operatorId: actor.id,
          rawCode: scannedCodes.join(","),
          normalizedCode: scannedCodes[0]!,
          detectedKind: "item",
          outcome: "readback_mismatch",
          packageId: pkg.id,
          itemId,
          detail: { print_job_item_status: latestJobItem.status },
        });
        guard(
          false,
          "LABEL_READBACK_MISMATCH",
          `Latest print job sticker status '${latestJobItem.status}' is not ready for readback (retry failed/queued print job first).`,
          409,
        );
      }
      candidateJobItemByItem.set(itemId, latestJobItem);
    }
  }

  // Commit phase: lock items and print job items, re-verify status, then update.
  await db.query(`SELECT id FROM warehouse_items WHERE id = ANY($1::uuid[]) ORDER BY id FOR UPDATE`, [matchedIds]);
  const touchedJobIds = new Set<string>();
  const verifiedJobIdByItem = new Map<string, string>();
  for (const itemId of matchedIds) {
    const cand = candidateJobItemByItem.get(itemId);
    if (!cand) continue;
    const lockedJobItem = (
      await db.query<{ id: string; job_id: string; status: string }>(
        `SELECT id, job_id, status
         FROM label_print_job_items
         WHERE target_type = 'item' AND target_id = $1
           AND status NOT IN ('voided', 'quarantined')
         ORDER BY created_at DESC, id DESC
         LIMIT 1
         FOR UPDATE`,
        [itemId],
      )
    ).rows[0];
    if (lockedJobItem) {
      guard(
        ["device_printed", "awaiting_readback", "readback_verified"].includes(lockedJobItem.status),
        "LABEL_READBACK_MISMATCH",
        `Latest print job sticker status '${lockedJobItem.status}' is not ready for readback (retry failed/queued print job first).`,
        409,
      );
      verifiedJobIdByItem.set(itemId, lockedJobItem.job_id);
      if (lockedJobItem.status !== "readback_verified") {
        await db.query(
          `UPDATE label_print_job_items
           SET status = 'readback_verified',
               readback_verified_at = now(),
               readback_verified_by = $2,
               readback_scanner_device_id = $3,
               updated_at = now()
           WHERE id = $1`,
          [lockedJobItem.id, actor.id, input.scanner_device_id ?? null],
        );
        await db.query(
          `INSERT INTO label_print_events (job_id, job_item_id, event_type, to_status, actor_id, device_id, detail)
           VALUES ($1, $2, 'readback_verified', 'readback_verified', $3, $4, $5::jsonb)`,
          [lockedJobItem.job_id, lockedJobItem.id, actor.id, input.scanner_device_id ?? null, JSON.stringify({ via: "package_readback" })],
        );
        touchedJobIds.add(lockedJobItem.job_id);
      }
    }
  }

  for (const jid of touchedJobIds) {
    await recalculatePrintJobCounts(db, actor, jid);
  }

  for (const itemId of matchedIds) {
    await recordVerifiedLabelReadback(db, itemId, actor.id, verifiedJobIdByItem.get(itemId) ?? null);
  }
  for (const sc of scannedCodes) {
    const hit = pkgItems.find(
      (it) => it.code.replace(/-/g, "").toUpperCase() === sc.replace(/-/g, "").toUpperCase(),
    );
    await db.query(
      `INSERT INTO receiving_scan_events
         (session_id, warehouse_id, operator_id, raw_code, normalized_code, detected_kind, outcome, package_id, item_id)
       VALUES ($1, $2, $3, $4, $5, 'item', 'readback_verified', $6, $7)`,
      [input.session_id ?? null, pkg.warehouse_id, actor.id, sc, hit?.code ?? sc, pkg.id, hit?.id ?? null],
    );
  }

  const checkedOrders = await refreshOrdersAfterSampleReadback(db, matchedIds);

  await audit(db, actor, "verify_receiving_readback", "packages", pkg.id, {
    verified_item_ids: matchedIds,
  });

  return {
    verified: true,
    package_id: pkg.id,
    verified_count: matchedIds.length,
    verified_item_ids: matchedIds,
    checked_orders: checkedOrders,
  };
}
