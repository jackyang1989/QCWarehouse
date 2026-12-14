import { hydratePaidTask } from "./paid-scope-recovery";
import { assignedCommercialVideos, commercialVideoCode, commercialVideoDeliveries, loadCommercialVideoEvidence } from "./commercial-video";
import { z } from "zod";
import type { DB } from "../db";
import { audit, guard, lock, one, uuid, type Actor } from "./common";
import { issueCaptureCommand, type EVIDENCE_PURPOSES } from "./capture-evidence";
import { resolveOrderWarehouseIds, resolveTaskWarehouseId } from "./inspection-workbench";
import { assertWarehouseAccess, resolveScopedWarehouses } from "./label-templates";
import { requireStaffPermission } from "./rbac-admin";
import { assertSessionLiveAndAuthorized, CAMERA_ROLES, isSupervisor } from "./wireless-capture";

const ALLOWED_COUNTDOWNS = new Set([0, 3, 5, 10, 15]);
const CONSOLE_EVIDENCE_PURPOSES = [
  "inspection_shot",
  "inspection_measurement",
  "inspection_defect",
  "comparison_group",
  "stocktake",
  "receiving_outer",
  "receiving_open",
  "packing_dispatch",
  "incident",
  "device_test",
] as const;

export const consolePreferencesSchema = z.object({
  workstation_scope: z.union([z.literal("*"), z.uuid()]).default("*"),
  layout_mode: z.enum(["collapsed", "docked", "enlarged"]).default("docked"),
  docked_width_px: z.number().int().min(320).max(720).default(420),
  default_countdown_sec: z.number().int().default(5),
  sound_feedback_enabled: z.boolean().default(true),
  grid_overlay_enabled: z.boolean().default(false),
  preferred_camera_role: z.enum(CAMERA_ROLES).nullable().optional(),
});

export const triggerConsoleShutterSchema = z.object({
  command_key: z.string().trim().min(3).max(120),
  session_id: z.uuid(),
  action_mode: z.enum(["still", "burst", "video_start"]),
  countdown_sec: z.number().int().default(0),
  evidence_purpose: z.enum(CONSOLE_EVIDENCE_PURPOSES).default("inspection_measurement"),
  inspection_task_id: z.uuid().nullable().optional(),
  order_id: z.uuid().nullable().optional(),
  warehouse_item_id: z.uuid().nullable().optional(),
  checkpoint_code: z.string().trim().max(80).nullable().optional(),
  measurement_attempt_id: z.uuid().nullable().optional(),
  defect_id: z.uuid().nullable().optional(),
  preset_code: z.string().trim().max(80).nullable().optional(),
  burst_count: z.number().int().min(2).max(10).optional(),
  burst_interval_ms: z.number().int().min(300).max(10_000).optional(),
  max_duration_sec: z.number().int().min(5).max(600).optional(),
  browser_video: z.boolean().optional(),
  orientation_hint: z.enum(["landscape", "portrait", "auto"]).default("landscape"),
  expires_in_seconds: z.number().int().min(30).max(3600).default(900),
});

export const stopConsoleVideoSchema = z.object({
  session_id: z.uuid(),
  actual_duration_ms: z.number().int().min(0).max(86_400_000).optional(),
  stop_reason: z.string().trim().max(200).optional(),
});

export const requestGalleryImportSchema = z.object({
  request_key: z.string().trim().min(3).max(120),
  session_id: z.uuid(),
  evidence_purpose: z.enum(CONSOLE_EVIDENCE_PURPOSES).default("inspection_shot"),
  allowed_file_kinds: z.array(z.enum(["photo", "video"])).min(1).max(2).default(["photo", "video"]),
  max_files: z.number().int().min(1).max(10).default(3),
  inspection_task_id: z.uuid().nullable().optional(),
  order_id: z.uuid().nullable().optional(),
  warehouse_item_id: z.uuid().nullable().optional(),
  checkpoint_code: z.string().trim().max(80).nullable().optional(),
  measurement_attempt_id: z.uuid().nullable().optional(),
  defect_id: z.uuid().nullable().optional(),
  expires_in_seconds: z.number().int().min(60).max(600).default(300),
});

export const respondGalleryImportSchema = z.object({
  session_id: z.uuid(),
  next_status: z.enum(["picker_opened", "selected", "uploaded", "declined_permission", "cancelled"]),
  selected_files_count: z.number().int().min(0).max(10).optional(),
  note: z.string().trim().max(300).optional(),
});

export const cameraControlAdjustmentSchema = z.object({
  control_type: z.enum(["tap_focus", "autofocus_reset", "torch_toggle", "exposure_bias", "select_lens", "zoom_ratio"]),
  focus_x: z.number().min(0).max(1).optional(),
  focus_y: z.number().min(0).max(1).optional(),
  torch_enabled: z.boolean().optional(),
  exposure_ev: z.number().min(-3).max(3).optional(),
  lens_code: z.string().trim().min(1).max(40).optional(),
  zoom_factor: z.number().min(0.5).max(10).optional(),
  optical_zoom_claimed: z.boolean().default(false),
});

export async function getCaptureConsolePreferences(db: DB, actor: Actor, workstationScope = "*") {
  await requireStaffPermission(db, actor, "capture_channel.read");
  if (workstationScope !== "*") {
    const ws = (await db.query<{ id: string; warehouse_id: string }>(`select id, warehouse_id from workstations where id = $1`, [workstationScope])).rows[0];
    guard(ws, "NOT_FOUND", `Workstation '${workstationScope}' not found.`, 404);
    await assertWarehouseAccess(db, actor, ws.warehouse_id);
  }
  const row = (
    await db.query(
      `select * from capture_console_layout_preferences
       where user_id = $1 and workstation_scope in ($2, '*')
       order by (workstation_scope = '*') asc limit 1`,
      [actor.id, workstationScope],
    )
  ).rows[0];
  return row ?? {
    user_id: actor.id,
    workstation_scope: workstationScope,
    layout_mode: "docked",
    docked_width_px: 420,
    default_countdown_sec: 5,
    sound_feedback_enabled: true,
    grid_overlay_enabled: false,
    preferred_camera_role: null,
  };
}

export async function saveCaptureConsolePreferences(
  db: DB,
  actor: Actor,
  rawInput: z.infer<typeof consolePreferencesSchema>,
) {
  await requireStaffPermission(db, actor, "capture_channel.read");
  const input = consolePreferencesSchema.parse(rawInput);
  guard(
    ALLOWED_COUNTDOWNS.has(input.default_countdown_sec),
    "CAPTURE_COUNTDOWN_INVALID",
    "Countdown seconds must be one of 0, 3, 5, 10, or 15.",
    422,
  );
  if (input.workstation_scope !== "*") {
    const ws = (
      await db.query<{ id: string; warehouse_id: string }>(`select id, warehouse_id from workstations where id = $1`, [
        input.workstation_scope,
      ])
    ).rows[0];
    guard(ws, "NOT_FOUND", `Workstation '${input.workstation_scope}' not found.`, 404);
    await assertWarehouseAccess(db, actor, ws.warehouse_id);
  }

  return one(
    db,
    `insert into capture_console_layout_preferences (
       id, user_id, workstation_scope, layout_mode, docked_width_px, default_countdown_sec,
       sound_feedback_enabled, grid_overlay_enabled, preferred_camera_role, updated_at
     ) values ($1,$2,$3,$4,$5,$6,$7,$8,$9,now())
     on conflict (user_id, workstation_scope) do update set
       layout_mode = excluded.layout_mode,
       docked_width_px = excluded.docked_width_px,
       default_countdown_sec = excluded.default_countdown_sec,
       sound_feedback_enabled = excluded.sound_feedback_enabled,
       grid_overlay_enabled = excluded.grid_overlay_enabled,
       preferred_camera_role = excluded.preferred_camera_role,
       updated_at = now()
     returning *`,
    [
      uuid(),
      actor.id,
      input.workstation_scope,
      input.layout_mode,
      input.docked_width_px,
      input.default_countdown_sec,
      input.sound_feedback_enabled,
      input.grid_overlay_enabled,
      input.preferred_camera_role ?? null,
    ],
  );
}

async function resolveEffectiveTaskContext(db: DB, taskId: string) {
  const row = (
    await db.query<{
      id: string;
      order_id: string;
      warehouse_id: string | null;
      workstation_id: string | null;
      ws_warehouse_id: string | null;
      active_camera_preset_code: string | null;
    }>(
      `select t.id, l.order_id, t.warehouse_id, t.workstation_id, ws.warehouse_id as ws_warehouse_id, t.active_camera_preset_code
       from inspection_tasks t
       join order_lines l on l.id = t.order_line_id
       left join workstations ws on ws.id = t.workstation_id
       where t.id = $1`,
      [taskId],
    )
  ).rows[0];
  guard(row, "NOT_FOUND", `Inspection task '${taskId}' not found.`, 404);
  const warehouseId = row.warehouse_id ?? row.ws_warehouse_id ?? (await resolveTaskWarehouseId(db, taskId));
  return { ...row, warehouse_id: warehouseId };
}

async function resolveItemWarehouseId(db: DB, itemId: string) {
  const row = (
    await db.query<{ id: string; warehouse_id: string | null }>(
      `select w.id, coalesce(sl.warehouse_id, sl_pkg.warehouse_id) as warehouse_id
       from warehouse_items w
       left join storage_locations sl on sl.id = w.location_id
       left join packages pkg on pkg.id = w.package_id
       left join storage_locations sl_pkg on sl_pkg.id = pkg.location_id
       where w.id = $1`,
      [itemId],
    )
  ).rows[0];
  guard(row, "NOT_FOUND", `Warehouse item '${itemId}' not found.`, 404);
  return row.warehouse_id;
}

async function assertContextBindingsForWarehouse(
  db: DB,
  actor: Actor,
  expectedWarehouseId: string | null,
  input: {
    inspection_task_id?: string | null;
    warehouse_item_id?: string | null;
    order_id?: string | null;
  },
) {
  let taskOrderId: string | null = null;
  if (input.inspection_task_id) {
    const taskCtx = await resolveEffectiveTaskContext(db, input.inspection_task_id);
    taskOrderId = taskCtx.order_id;
    await assertWarehouseAccess(db, actor, taskCtx.warehouse_id);
    if (taskCtx.warehouse_id && expectedWarehouseId) {
      guard(
        taskCtx.warehouse_id === expectedWarehouseId,
        "WAREHOUSE_LOCATION_MISMATCH",
        "Inspection task belongs to another warehouse and cannot bind to this camera session.",
        422,
      );
    } else if (!taskCtx.warehouse_id && expectedWarehouseId) {
      const ordWhs = await resolveOrderWarehouseIds(db, taskCtx.order_id);
      if (ordWhs.length > 0) {
        guard(
          ordWhs.includes(expectedWarehouseId),
          "WAREHOUSE_LOCATION_MISMATCH",
          "Inspection task order belongs to another warehouse and cannot bind to this camera session.",
          422,
        );
      }
    }
  }

  if (input.warehouse_item_id) {
    const itemWh = await resolveItemWarehouseId(db, input.warehouse_item_id);
    await assertWarehouseAccess(db, actor, itemWh);
    if (itemWh && expectedWarehouseId) {
      guard(
        itemWh === expectedWarehouseId,
        "WAREHOUSE_LOCATION_MISMATCH",
        "Warehouse item belongs to another warehouse and cannot bind to this camera session.",
        422,
      );
    }
    if (input.inspection_task_id) {
      const linked = (
        await db.query(
          `select 1
           from inspection_tasks t
           left join order_line_item_links a on a.id = t.assignment_id
           left join group_members gm on gm.group_id = t.group_id
           left join order_line_item_links ga on ga.id = gm.assignment_id
           where t.id = $1 and (a.item_id = $2 or ga.item_id = $2)
           limit 1`,
          [input.inspection_task_id, input.warehouse_item_id],
        )
      ).rows[0];
      guard(
        linked,
        "WAREHOUSE_LOCATION_MISMATCH",
        "Warehouse item does not belong to the specified inspection task.",
        422,
      );
    }
  }

  if (input.order_id) {
    const ord = (await db.query<{ id: string }>(`select id from orders where id = $1`, [input.order_id])).rows[0];
    guard(ord, "NOT_FOUND", `Order '${input.order_id}' not found.`, 404);
    if (taskOrderId) {
      guard(taskOrderId === input.order_id, "EVIDENCE_ORDER_MISMATCH", "Inspection task does not belong to order.", 422);
    }
    const ordWhs = await resolveOrderWarehouseIds(db, input.order_id);
    if (ordWhs.length > 0) {
      const scoped = await resolveScopedWarehouses(db, actor);
      if (scoped !== null && !actor.roles.includes("super_admin")) {
        guard(
          ordWhs.some((w) => scoped.includes(w)),
          "WAREHOUSE_SCOPE_DENIED",
          "You do not have access to this order's warehouse.",
          403,
        );
      }
      if (expectedWarehouseId) {
        guard(
          ordWhs.includes(expectedWarehouseId),
          "WAREHOUSE_LOCATION_MISMATCH",
          "Order belongs to another warehouse and cannot bind to this camera session.",
          422,
        );
      }
    }
  }
}

export async function getPcCaptureConsoleContext(
  db: DB,
  actor: Actor,
  query: { workstation_id?: string; inspection_task_id?: string; preset_code?: string },
) {
  await requireStaffPermission(db, actor, "capture_channel.read");
  const scoped = await resolveScopedWarehouses(db, actor);

  let effectiveWorkstationId = query.workstation_id ?? null;
  let wsWarehouseId: string | null = null;
  if (effectiveWorkstationId) {
    const ws = (await db.query<{ id: string; warehouse_id: string }>(`select id, warehouse_id from workstations where id = $1`, [effectiveWorkstationId])).rows[0];
    guard(ws, "NOT_FOUND", `Workstation '${effectiveWorkstationId}' not found.`, 404);
    await assertWarehouseAccess(db, actor, ws.warehouse_id);
    wsWarehouseId = ws.warehouse_id;
  }

  let taskRow: Awaited<ReturnType<typeof resolveEffectiveTaskContext>> | null = null;
  let taskOrderWarehouses: string[] | null = null;
  if (query.inspection_task_id) {
    taskRow = await resolveEffectiveTaskContext(db, query.inspection_task_id);
    await assertWarehouseAccess(db, actor, taskRow.warehouse_id);
    const ordWhs = await resolveOrderWarehouseIds(db, taskRow.order_id);
    if (!taskRow.warehouse_id) {
      if (ordWhs.length > 0 && scoped !== null && !actor.roles.includes("super_admin")) {
        guard(
          ordWhs.some((w) => scoped.includes(w)),
          "WAREHOUSE_SCOPE_DENIED",
          "You do not have access to this inspection task's warehouse.",
          403,
        );
      }
      if (ordWhs.length > 0) {
        taskOrderWarehouses = ordWhs;
      }
    }
    if (wsWarehouseId && taskRow.warehouse_id) {
      guard(
        taskRow.warehouse_id === wsWarehouseId,
        "WAREHOUSE_LOCATION_MISMATCH",
        "Inspection task warehouse does not match requested workstation warehouse.",
        422,
      );
    } else if (wsWarehouseId && taskOrderWarehouses && !taskOrderWarehouses.includes(wsWarehouseId)) {
      guard(
        false,
        "WAREHOUSE_LOCATION_MISMATCH",
        "Inspection task order warehouse does not match requested workstation warehouse.",
        422,
      );
    }
    if (!effectiveWorkstationId && taskRow.workstation_id) {
      effectiveWorkstationId = taskRow.workstation_id;
      const ws = (await db.query<{ id: string; warehouse_id: string }>(`select id, warehouse_id from workstations where id = $1`, [effectiveWorkstationId])).rows[0];
      guard(ws, "NOT_FOUND", `Workstation '${effectiveWorkstationId}' not found.`, 404);
      await assertWarehouseAccess(db, actor, ws.warehouse_id);
      if (taskRow.warehouse_id) {
        guard(
          taskRow.warehouse_id === ws.warehouse_id,
          "WAREHOUSE_LOCATION_MISMATCH",
          "Inspection task warehouse does not match task workstation warehouse.",
          422,
        );
      }
      wsWarehouseId = ws.warehouse_id;
    }
  }

  const effectiveWarehouseId = wsWarehouseId ?? taskRow?.warehouse_id ?? null;
  const preferences = await getCaptureConsolePreferences(db, actor, effectiveWorkstationId ?? "*");

  const sessions = (
    await db.query<any>(
      `select s.*, d.device_code, d.spec_meta, d.capability_tags, d.online_status, d.approval_status,
              w.station_code, u.display_name as operator_name
       from capture_control_sessions s
       join warehouse_devices d on d.id = s.device_id
       join workstations w on w.id = s.workstation_id
       join users u on u.id = s.operator_user_id
       where s.session_status in ('active', 'reconnecting')
         and ($1::uuid is null or s.workstation_id = $1)
         and ($2::uuid[] is null or s.warehouse_id = any($2::uuid[]))
         and ($3::uuid is null or s.warehouse_id = $3)
         and ($4::uuid[] is null or s.warehouse_id = any($4::uuid[]))
       order by s.camera_role asc, s.updated_at desc`,
      [effectiveWorkstationId, scoped, effectiveWarehouseId, taskOrderWarehouses],
    )
  ).rows;

  const sessionByDeviceId = new Map<string, string>();
  for (const s of sessions) {
    if (!sessionByDeviceId.has(s.device_id as string)) {
      sessionByDeviceId.set(s.device_id as string, s.id as string);
    }
  }

  const deviceIds = sessions.map((s) => s.device_id as string);
  const activeRecordings =
    deviceIds.length === 0
      ? []
      : (
          await db.query(
            `select c.id as command_id, c.command_key, c.device_id, c.camera_role, c.inspection_task_id,
                    c.checkpoint_code, c.capture_params, c.server_issued_at
             from capture_commands c
             where c.device_id = any($1::uuid[])
               and c.capture_mode = 'video'
               and c.command_status in ('issued', 'acknowledged')
               and not exists (
                 select 1 from capture_command_events ev
                 where ev.command_id = c.id and ev.event_type in ('recording_stopped', 'cancelled', 'expired', 'failed')
               )
             order by c.server_issued_at desc`,
            [deviceIds],
          )
        ).rows.map((r) => ({ ...r, session_id: sessionByDeviceId.get(r.device_id as string) ?? null }));

  const pendingCommands =
    deviceIds.length === 0
      ? []
      : (
          await db.query(
            `select c.id, c.command_key, c.capture_mode, c.device_id, c.camera_role, c.command_status,
                    c.capture_params, c.server_issued_at, c.expires_at,
                    (select ev.countdown_remaining_ms from capture_command_events ev
                     where ev.command_id = c.id and ev.countdown_remaining_ms is not null
                     order by ev.seq desc limit 1) as countdown_remaining_ms
             from capture_commands c
             where c.device_id = any($1::uuid[])
               and c.capture_mode in ('photo', 'burst')
               and c.command_status in ('issued', 'acknowledged')
               and (c.expires_at is null or c.expires_at > now())
               and not exists (
                 select 1 from capture_command_events ev2
                 where ev2.command_id = c.id
                   and ev2.event_type in ('file_generated', 'local_persisted', 'ready', 'cancelled', 'expired', 'failed')
               )
             order by c.server_issued_at desc limit 20`,
            [deviceIds],
          )
        ).rows.map((r) => ({ ...r, session_id: sessionByDeviceId.get(r.device_id as string) ?? null }));

  const activeBursts =
    deviceIds.length === 0
      ? []
      : (
          await db.query(
            `select * from capture_burst_batches where device_id = any($1::uuid[]) and batch_status = 'running'`,
            [deviceIds],
          )
        ).rows;

  const pendingGalleryImports =
    deviceIds.length === 0
      ? []
      : (
          await db.query(
            `select * from capture_gallery_import_requests
             where device_id = any($1::uuid[])
               and request_status in ('requested', 'picker_opened', 'selected')
               and expires_at > now()
             order by created_at desc`,
            [deviceIds],
          )
        ).rows;

  // Preset resolution & honest camera-role availability feedback (§114.3)
  const targetPresetCode = query.preset_code ?? taskRow?.active_camera_preset_code ?? null;
  const preset =
    (targetPresetCode
      ? (await db.query<any>(`select * from measurement_camera_presets where code = $1`, [targetPresetCode])).rows[0]
      : (await db.query<any>(`select * from measurement_camera_presets where active = true order by sort_order asc limit 1`)).rows[0]) ??
    null;
  const recommendedRole: string = preset?.recommended_camera_role ?? "A_overhead";
  const matchingOnlineSession = sessions.find(
    (s) => s.camera_role === recommendedRole && s.control_channel_state === "connected" && s.camera_permission_state !== "revoked",
  );
  const fallbackSessions = sessions.filter((s) => s.id !== matchingOnlineSession?.id);

  // Separate locally persisted pending queue items vs server-verified READY media records
  const localQueue =
    deviceIds.length === 0
      ? []
      : (
          await db.query(
            `select q.* from capture_local_upload_queue_items q
             where q.device_id = any($1::uuid[])
             order by q.created_at desc limit 40`,
            [deviceIds],
          )
        ).rows;

  const recentTaskMedia = query.inspection_task_id
    ? (
        await db.query(
          `select m.id, m.capture_key, m.media_kind, m.source_type, m.processing_state, m.original_ready,
                  m.original_object_id, m.pixel_width, m.pixel_height, m.actual_captured_at, m.device_id, m.camera_role
           from media_evidence_records m
           join capture_commands c on c.id = m.command_id
           where c.inspection_task_id = $1
             and ($2::uuid[] is null or c.warehouse_id is null or c.warehouse_id = any($2::uuid[]))
           order by m.created_at desc limit 30`,
          [query.inspection_task_id, scoped],
        )
      ).rows
    : [];

  const taskContext = query.inspection_task_id
    ? (
        await db.query<{
          order_public_no: string | null;
          item_code: string | null;
          workstation_code: string | null;
          warehouse_code: string | null;
          warehouse_id: string | null;
        }>(
          `select o.public_no as order_public_no,
                  wi.code as item_code,
                  ws.station_code as workstation_code,
                  wh.warehouse_code as warehouse_code,
                  coalesce(t.warehouse_id, ws.warehouse_id) as warehouse_id
           from inspection_tasks t
           join order_lines l on l.id = t.order_line_id
           join orders o on o.id = l.order_id
           left join order_line_item_links a on a.id = t.assignment_id
           left join warehouse_items wi on wi.id = a.item_id
           left join workstations ws on ws.id = coalesce(t.workstation_id, $2::uuid)
           left join warehouses wh on wh.id = coalesce(t.warehouse_id, ws.warehouse_id, $3::uuid)
           where t.id = $1`,
          [query.inspection_task_id, effectiveWorkstationId, effectiveWarehouseId],
        )
      ).rows[0] ?? null
    : null;

  const availableWorkstations = (
    await db.query(
      `select w.id, w.warehouse_id, w.station_code, w.station_type, w.name_zh, w.name_en,
              wh.warehouse_code, wh.name_zh as warehouse_name_zh, wh.name_en as warehouse_name_en
       from workstations w
       join warehouses wh on wh.id = w.warehouse_id
       where w.status = 'active' and wh.status = 'active'
         and ($1::uuid[] is null or w.warehouse_id = any($1::uuid[]))
         and ($2::uuid is null or w.warehouse_id = $2::uuid)
       order by wh.warehouse_code asc, w.station_code asc
       limit 100`,
      [scoped, effectiveWarehouseId],
    )
  ).rows;

  const videoTask = query.inspection_task_id ? (await db.query(`select t.compiled_modules,t.assignee_id,t.order_line_id,l.attributes line_attributes,o.commerce_cart_id,o.commercial_snapshot,o.paid_at
    from inspection_tasks t join order_lines l on l.id=t.order_line_id join orders o on o.id=l.order_id where t.id=$1`,
  [query.inspection_task_id])).rows[0] : undefined;
  if (videoTask?.assignee_id === actor.id) await hydratePaidTask(db,videoTask);
  const videoSlots = videoTask && videoTask.assignee_id === actor.id ? assignedCommercialVideos(videoTask) : [];
  const deliveredVideo = videoSlots.length && query.inspection_task_id
    ? commercialVideoDeliveries(videoSlots,await loadCommercialVideoEvidence(db,[query.inspection_task_id])) : [];

  const pairings = (
    await db.query(
      `select p.id, p.device_id, p.workstation_id, p.warehouse_id, p.camera_role,
              p.last_connected_at, d.device_code, d.online_status, w.station_code
       from capture_device_pairings p
       join warehouse_devices d on d.id = p.device_id
       join workstations w on w.id = p.workstation_id
       where p.status = 'active'
         and d.approval_status = 'approved'
         and p.device_auth_generation = d.auth_generation
         and ($1::uuid is null or p.workstation_id = $1)
         and ($2::uuid[] is null or p.warehouse_id = any($2::uuid[]))
         and ($3::uuid is null or p.warehouse_id = $3)
         and ($4::uuid[] is null or p.warehouse_id = any($4::uuid[]))
       order by p.camera_role asc, p.last_connected_at desc nulls last
       limit 30`,
      [effectiveWorkstationId, scoped, effectiveWarehouseId, taskOrderWarehouses],
    )
  ).rows;

  return {
    preferences,
    workstation_id: effectiveWorkstationId,
    warehouse_id: effectiveWarehouseId,
    task_context: taskContext,
    available_workstations: availableWorkstations,
    pairings,
    sessions,
    pending_commands: pendingCommands,
    active_recordings: activeRecordings,
    commercial_video_slots: videoSlots.map(slot => ({ ...slot, delivered: deliveredVideo.find(clip => clip.code === slot.code) ?? null })),
    active_bursts: activeBursts,
    pending_gallery_imports: pendingGalleryImports,
    preset_recommendation: preset
      ? {
          preset,
          recommended_camera_role: recommendedRole,
          recommended_camera_available: Boolean(matchingOnlineSession),
          recommended_session_id: matchingOnlineSession?.id ?? null,
          fallback_sessions: fallbackSessions.map((f) => ({ id: f.id, device_code: f.device_code, camera_role: f.camera_role })),
          reason: matchingOnlineSession
            ? `Preset '${preset.code}' matched online ${recommendedRole} device ${matchingOnlineSession.device_code}.`
            : `Recommended role ${recommendedRole} has no connected camera on workstation; select an available fallback camera or reconnect.`,
        }
      : null,
    local_upload_queue: localQueue,
    recent_task_media: recentTaskMedia,
  };
}

export async function triggerPcConsoleShutter(
  db: DB,
  actor: Actor,
  rawInput: z.infer<typeof triggerConsoleShutterSchema>,
) {
  await requireStaffPermission(db, actor, "capture_channel.control");
  const input = triggerConsoleShutterSchema.parse(rawInput);
  guard(
    ALLOWED_COUNTDOWNS.has(input.countdown_sec),
    "CAPTURE_COUNTDOWN_INVALID",
    "Countdown delay must be one of 0, 3, 5, 10, or 15 seconds.",
    422,
  );

  // Target ONLY the explicitly selected active session/lease holder — never broadcast
  const sess = await assertSessionLiveAndAuthorized(db, actor, input.session_id, { requireControlLeaseOwner: true });
  await lock(db, `device:${sess.device_id}`);

  await assertContextBindingsForWarehouse(db, actor, sess.warehouse_id, {
    inspection_task_id: input.inspection_task_id,
    warehouse_item_id: input.warehouse_item_id,
    order_id: input.order_id,
  });

  let captureMode: "photo" | "burst" | "video" = "photo";
  if (input.action_mode === "burst") {
    captureMode = "burst";
    guard(
      input.burst_count !== undefined && input.burst_interval_ms !== undefined,
      "INVALID_REQUEST",
      "Bounded burst mode requires burst_count (2-10) and burst_interval_ms (300-10000).",
      422,
    );
    const activeBurst = (
      await db.query(`select id from capture_burst_batches where device_id = $1 and batch_status = 'running'`, [sess.device_id])
    ).rows[0];
    guard(!activeBurst, "CAPTURE_BURST_ALREADY_RUNNING", "This camera already has an active bounded burst in progress.", 409);
  } else if (input.action_mode === "video_start") {
    captureMode = "video";
    guard(
      input.max_duration_sec !== undefined,
      "INVALID_REQUEST",
      "Video capture requires explicit max_duration_sec (5-600 seconds).",
      422,
    );
    const activeVideo = (
      await db.query(
        `select c.id from capture_commands c
         where c.device_id = $1 and c.capture_mode = 'video' and c.command_status in ('issued', 'acknowledged')
           and not exists (
             select 1 from capture_command_events ev
             where ev.command_id = c.id and ev.event_type in ('recording_stopped', 'cancelled', 'expired', 'failed')
           )`,
        [sess.device_id],
      )
    ).rows[0];
    guard(!activeVideo, "CAPTURE_VIDEO_ALREADY_RECORDING", "Stop the active video recording on this camera before starting another.", 409);
  }

  const browserVideo = captureMode === "video" && (input.browser_video === true || commercialVideoCode.test(input.checkpoint_code ?? ""));
  const cmdRes = await issueCaptureCommand(db, actor, {
    command_key: input.command_key,
    source_type: input.evidence_purpose === "device_test" ? "device_test" : "pc_remote_mobile",
    capture_mode: captureMode,
    evidence_purpose: input.evidence_purpose as (typeof EVIDENCE_PURPOSES)[number],
    order_id: input.order_id ?? null,
    warehouse_item_id: input.warehouse_item_id ?? null,
    inspection_task_id: input.inspection_task_id ?? null,
    checkpoint_code: input.checkpoint_code ?? null,
    measurement_attempt_id: input.measurement_attempt_id ?? null,
    defect_id: input.defect_id ?? null,
    warehouse_id: sess.warehouse_id,
    workstation_id: sess.workstation_id,
    device_id: sess.device_id,
    camera_role: sess.camera_role,
    control_lease_id: sess.control_lease_id,
    preset_version: input.preset_code ?? null,
    capture_params: {
      countdown_sec: input.countdown_sec,
      orientation_hint: input.orientation_hint,
      ...(input.action_mode === "burst" ? { burst_count: input.burst_count, burst_interval_ms: input.burst_interval_ms } : {}),
      ...(input.action_mode === "video_start" ? { max_duration_sec: input.max_duration_sec, browser_video: browserVideo } : {}),
    },
    expires_in_seconds: input.expires_in_seconds,
  });

  if (cmdRes.replayed) {
    return cmdRes;
  }

  const cmdId = cmdRes.command.id as string;
  await db.query(
    `insert into capture_command_events (command_id, session_id, device_id, event_type, countdown_remaining_ms, actor_user_id, details_json)
     values ($1,$2,$3,'created',$4,$5,$6::jsonb)`,
    [
      cmdId,
      sess.id,
      sess.device_id,
      input.countdown_sec * 1000,
      actor.id,
      JSON.stringify({ action_mode: input.action_mode, camera_role: sess.camera_role }),
    ],
  );

  let burstBatch: Record<string, unknown> | null = null;
  if (input.action_mode === "burst") {
    burstBatch = await one(
      db,
      `insert into capture_burst_batches (
         id, batch_key, session_id, device_id, warehouse_id, parent_command_id,
         target_count, interval_ms, batch_status, created_by
       ) values ($1,$2,$3,$4,$5,$6,$7,$8,'running',$9) returning *`,
      [
        uuid(),
        `BURST-${input.command_key}`,
        sess.id,
        sess.device_id,
        sess.warehouse_id,
        cmdId,
        input.burst_count!,
        input.burst_interval_ms!,
        actor.id,
      ],
    );
  }

  return { ...cmdRes, burst_batch: burstBatch };
}

export async function stopPcConsoleBurst(db: DB, actor: Actor, batchId: string) {
  await requireStaffPermission(db, actor, "capture_channel.control");
  // Rotation, reconnection and shutter creation also serialize by device.
  // Never wait for that lock while holding the batch (or its parent command).
  const snapshot=(await db.query<{device_id:string;warehouse_id:string;parent_command_id:string}>(
    `select device_id,warehouse_id,parent_command_id from capture_burst_batches where id=$1`,[batchId],
  )).rows[0];
  guard(snapshot, "NOT_FOUND", `Burst batch '${batchId}' not found.`, 404);
  await assertWarehouseAccess(db, actor, snapshot.warehouse_id);
  await lock(db, `device:${snapshot.device_id}`);
  await db.query("select id from capture_commands where id=$1 for update",[snapshot.parent_command_id]);
  const batch = (
    await db.query<{
      id: string;
      session_id: string;
      device_id: string;
      warehouse_id: string;
      parent_command_id: string;
      batch_status: string;
      created_by: string;
    }>(
      `select id, session_id, device_id, warehouse_id, parent_command_id, batch_status, created_by
       from capture_burst_batches where id = $1 for update`,
      [batchId],
    )
  ).rows[0];
  guard(batch, "NOT_FOUND", `Burst batch '${batchId}' not found.`, 404);
  guard(batch.device_id===snapshot.device_id && batch.warehouse_id===snapshot.warehouse_id &&
    batch.parent_command_id===snapshot.parent_command_id,"RECORD_CONFLICT","Burst changed. Reload before stopping.",409);

  // Authorize via supervisor OR current active device lease holder OR original creator when unleased
  // so stale/reconnected sessions never permanently lock out one_running_burst_per_device (P1-2)
  const activeLease = (
    await db.query<{ holder_user_id: string }>(
      `select holder_user_id from device_control_leases
       where device_id = $1 and status = 'active' and expires_at > now()`,
      [batch.device_id],
    )
  ).rows[0];
  if (!isSupervisor(actor)) {
    if (activeLease) {
      guard(
        activeLease.holder_user_id === actor.id,
        "DEVICE_LEASE_CONFLICT",
        "Active camera lease belongs to another operator; perform handover or supervisor takeover to stop burst.",
        409,
      );
    } else {
      guard(
        batch.created_by === actor.id,
        "DEVICE_REVOKED_OR_STALE_GENERATION",
        "Device has no active lease owned by you and only a supervisor or batch creator can stop this burst.",
        403,
      );
    }
  }
  guard(batch.batch_status === "running", "RECORD_CONFLICT", `Burst batch is not running (${batch.batch_status}).`, 409);

  const stopped = await one(
    db,
    `update capture_burst_batches
     set batch_status = 'stopped', stopped_by = $2, stopped_at = now(), updated_at = now()
     where id = $1 returning *`,
    [batch.id, actor.id],
  );
  await db.query(
    `update capture_commands
     set command_status = 'cancelled', cancelled_at = now(), cancelled_by = $2, cancel_reason = 'burst_stopped'
     where id = $1 and command_status in ('issued', 'acknowledged')`,
    [batch.parent_command_id, actor.id],
  );
  const currentSess = (
    await db.query<{ id: string }>(
      `select id from capture_control_sessions where device_id = $1 and session_status in ('active', 'reconnecting') order by updated_at desc limit 1`,
      [batch.device_id],
    )
  ).rows[0];
  await db.query(
    `insert into capture_command_events (command_id, session_id, device_id, event_type, actor_user_id, details_json)
     values ($1, $2, $3, 'cancelled', $4, $5::jsonb)`,
    [batch.parent_command_id, currentSess?.id ?? batch.session_id, batch.device_id, actor.id, JSON.stringify({ reason: "burst_stopped", batch_id: batch.id })],
  );
  return stopped;
}

export async function stopPcConsoleVideo(
  db: DB,
  actor: Actor,
  commandId: string,
  rawInput: z.infer<typeof stopConsoleVideoSchema>,
) {
  await requireStaffPermission(db, actor, "capture_channel.control");
  const input = stopConsoleVideoSchema.parse(rawInput);
  const sess = await assertSessionLiveAndAuthorized(db, actor, input.session_id, { requireControlLeaseOwner: true });

  const cmd = (
    await db.query<{ id: string; capture_mode: string; device_id: string | null; command_status: string; control_lease_id: string | null; browser_video: boolean }>(
      `select id, capture_mode, device_id, command_status, control_lease_id,
        capture_params @> '{"browser_video":true}'::jsonb browser_video from capture_commands where id = $1 for update`,
      [commandId],
    )
  ).rows[0];
  guard(cmd, "NOT_FOUND", `Capture command '${commandId}' not found.`, 404);
  guard(cmd.capture_mode === "video", "INVALID_REQUEST", "Target command is not a video recording command.", 422);
  guard(cmd.device_id === sess.device_id, "WAREHOUSE_LOCATION_MISMATCH", "Command belongs to another device.", 422);
  guard(
    ["issued", "acknowledged"].includes(cmd.command_status),
    "RECORD_CONFLICT",
    `Video command cannot be stopped in status '${cmd.command_status}'.`,
    409,
  );

  if (cmd.browser_video) {
    guard(cmd.control_lease_id === sess.control_lease_id, "DEVICE_LEASE_INVALID",
      "Only the current recording session can request a stop.", 403);
    await db.query(`insert into capture_command_events (command_id,session_id,device_id,event_type,actor_user_id,details_json)
      select $1,$2,$3,'recording_stop_requested',$4,$5::jsonb
      where not exists (select 1 from capture_command_events where command_id=$1 and event_type='recording_stop_requested')`,
    [cmd.id,sess.id,sess.device_id,actor.id,JSON.stringify({ reason: input.stop_reason ?? "operator_stop" })]);
    return { command: cmd, stop_requested: true };
  }

  await db.query(
    `insert into capture_command_events (command_id, session_id, device_id, event_type, actor_user_id, details_json)
     values ($1,$2,$3,'recording_stopped',$4,$5::jsonb)`,
    [
      cmd.id,
      sess.id,
      sess.device_id,
      actor.id,
      JSON.stringify({
        actual_duration_ms: input.actual_duration_ms ?? null,
        stop_reason: input.stop_reason ?? "operator_stop",
      }),
    ],
  );
  const updated = await one(
    db,
    `update capture_commands set command_status = 'captured' where id = $1 returning *`,
    [cmd.id],
  );
  return { command: updated };
}

export async function requestPhoneGalleryImport(
  db: DB,
  actor: Actor,
  rawInput: z.infer<typeof requestGalleryImportSchema>,
) {
  await requireStaffPermission(db, actor, "capture_channel.control");
  const input = requestGalleryImportSchema.parse(rawInput);
  const sess = await assertSessionLiveAndAuthorized(db, actor, input.session_id, { requireControlLeaseOwner: true });

  await assertContextBindingsForWarehouse(db, actor, sess.warehouse_id, {
    inspection_task_id: input.inspection_task_id,
    warehouse_item_id: input.warehouse_item_id,
    order_id: input.order_id,
  });

  // Must always record source_type='gallery_file_import', NEVER 'pc_remote_mobile' (§114.2)
  const cmdRes = await issueCaptureCommand(db, actor, {
    command_key: input.request_key,
    source_type: input.evidence_purpose === "device_test" ? "device_test" : "gallery_file_import",
    capture_mode: "import",
    evidence_purpose: input.evidence_purpose as (typeof EVIDENCE_PURPOSES)[number],
    order_id: input.order_id ?? null,
    warehouse_item_id: input.warehouse_item_id ?? null,
    inspection_task_id: input.inspection_task_id ?? null,
    checkpoint_code: input.checkpoint_code ?? null,
    measurement_attempt_id: input.measurement_attempt_id ?? null,
    defect_id: input.defect_id ?? null,
    warehouse_id: sess.warehouse_id,
    workstation_id: sess.workstation_id,
    device_id: sess.device_id,
    camera_role: sess.camera_role,
    control_lease_id: sess.control_lease_id,
    capture_params: {
      authorized_picker_only: true,
      allowed_file_kinds: input.allowed_file_kinds,
      max_files: input.max_files,
    },
    expires_in_seconds: input.expires_in_seconds,
  });

  if (cmdRes.replayed) {
    const existingReq = (
      await db.query(`select * from capture_gallery_import_requests where request_key = $1`, [input.request_key])
    ).rows[0];
    return { replayed: true, command: cmdRes.command, import_request: existingReq ?? null };
  }

  const reqRow = await one(
    db,
    `insert into capture_gallery_import_requests (
       id, request_key, command_id, session_id, warehouse_id, device_id, requested_by,
       allowed_file_kinds, max_files, request_status, expires_at
     ) values ($1,$2,$3,$4,$5,$6,$7,$8::text[],$9,'requested', now() + make_interval(secs => $10))
     returning *`,
    [
      uuid(),
      input.request_key,
      cmdRes.command.id,
      sess.id,
      sess.warehouse_id,
      sess.device_id,
      actor.id,
      input.allowed_file_kinds,
      input.max_files,
      input.expires_in_seconds,
    ],
  );

  return { replayed: false, command: cmdRes.command, import_request: reqRow };
}

export async function respondPhoneGalleryImport(
  db: DB,
  actor: Actor,
  requestId: string,
  rawInput: z.infer<typeof respondGalleryImportSchema>,
) {
  await requireStaffPermission(db, actor, "capture_channel.control");
  const input = respondGalleryImportSchema.parse(rawInput);
  const sess = await assertSessionLiveAndAuthorized(db, actor, input.session_id, { requireControlLeaseOwner: true });

  const reqRow = (
    await db.query<{
      id: string;
      command_id: string;
      warehouse_id: string;
      device_id: string;
      max_files: number;
      request_status: string;
      expired: boolean;
    }>(
      `select id, command_id, warehouse_id, device_id, max_files, request_status, (expires_at <= now()) as expired
       from capture_gallery_import_requests where id = $1 for update`,
      [requestId],
    )
  ).rows[0];
  guard(reqRow, "NOT_FOUND", `Gallery import request '${requestId}' not found.`, 404);
  guard(reqRow.device_id === sess.device_id, "WAREHOUSE_LOCATION_MISMATCH", "Gallery import request targets another device.", 422);
  guard(!reqRow.expired && reqRow.request_status !== "expired", "PAIRING_CHALLENGE_EXPIRED", "Gallery import request expired.", 410);
  guard(
    !["uploaded", "declined_permission", "cancelled"].includes(reqRow.request_status),
    "GALLERY_IMPORT_INVALID_STATE",
    `Gallery import request already finished in state '${reqRow.request_status}'.`,
    409,
  );

  const allowedTransitions: Record<string, readonly string[]> = {
    requested: ["picker_opened", "selected", "declined_permission", "cancelled"],
    picker_opened: ["selected", "declined_permission", "cancelled"],
    selected: ["uploaded", "cancelled"],
  };
  guard(
    (allowedTransitions[reqRow.request_status] ?? []).includes(input.next_status),
    "GALLERY_IMPORT_INVALID_STATE",
    `Invalid gallery import transition '${reqRow.request_status}' -> '${input.next_status}'.`,
    409,
  );

  if (input.selected_files_count !== undefined) {
    guard(
      input.selected_files_count <= reqRow.max_files,
      "INVALID_REQUEST",
      `selected_files_count must not exceed max_files (${reqRow.max_files}).`,
      422,
    );
  }
  let effectiveSelectedCount: number | null = input.selected_files_count ?? null;
  if (input.next_status === "selected") {
    effectiveSelectedCount = input.selected_files_count ?? 1;
    guard(
      effectiveSelectedCount >= 1 && effectiveSelectedCount <= reqRow.max_files,
      "INVALID_REQUEST",
      `selected_files_count must be between 1 and ${reqRow.max_files}.`,
      422,
    );
  }
  if (input.next_status === "uploaded") {
    const hasUploadOrMedia = (
      await db.query(
        `select 1 where exists (select 1 from media_evidence_records where command_id = $1)
                    or exists (select 1 from capture_local_upload_queue_items where command_id = $1)`,
        [reqRow.command_id],
      )
    ).rows[0];
    guard(
      hasUploadOrMedia,
      "GALLERY_IMPORT_INVALID_STATE",
      "Cannot mark gallery import as uploaded before a phone queue item or evidence upload record is registered for its command.",
      409,
    );
  }

  const updated = await one(
    db,
    `update capture_gallery_import_requests
     set request_status = $2,
         selected_files_count = coalesce($3, selected_files_count),
         device_response_note = coalesce($4, device_response_note),
         responded_by = $5,
         responded_at = now(),
         updated_at = now()
     where id = $1 returning *`,
    [reqRow.id, input.next_status, effectiveSelectedCount, input.note ?? null, actor.id],
  );

  if (input.next_status === "declined_permission" || input.next_status === "cancelled") {
    await db.query(
      `update capture_commands
       set command_status = 'cancelled', cancelled_at = now(), cancelled_by = $2, cancel_reason = $3
       where id = $1 and command_status in ('issued', 'acknowledged')`,
      [reqRow.command_id, actor.id, input.next_status],
    );
    await db.query(
      `insert into capture_command_events (command_id, session_id, device_id, event_type, actor_user_id, details_json)
       values ($1, $2, $3, 'cancelled', $4, $5::jsonb)`,
      [reqRow.command_id, sess.id, reqRow.device_id, actor.id, JSON.stringify({ reason: input.next_status })],
    );
  } else if (input.next_status === "uploaded") {
    await db.query(
      `update capture_commands set command_status = 'captured' where id = $1 and command_status in ('issued', 'acknowledged')`,
      [reqRow.command_id],
    );
    await db.query(
      `insert into capture_command_events (command_id, session_id, device_id, event_type, actor_user_id, details_json)
       values ($1, $2, $3, 'file_generated', $4, $5::jsonb)`,
      [reqRow.command_id, sess.id, reqRow.device_id, actor.id, JSON.stringify({ source_type: "gallery_file_import" })],
    );
  }

  return updated;
}

export async function sendCameraControlAdjustment(
  db: DB,
  actor: Actor,
  sessionId: string,
  rawInput: z.infer<typeof cameraControlAdjustmentSchema>,
) {
  await requireStaffPermission(db, actor, "capture_channel.control");
  const input = cameraControlAdjustmentSchema.parse(rawInput);
  const sess = await assertSessionLiveAndAuthorized(db, actor, sessionId, { requireControlLeaseOwner: true });

  const dev = await one<{ spec_meta: Record<string, unknown> }>(
    db,
    `select spec_meta from warehouse_devices where id = $1`,
    [sess.device_id],
  );
  const caps = (dev.spec_meta ?? {}) as Record<string, unknown>;

  if (input.control_type === "tap_focus") {
    guard(Boolean(caps.supports_tap_focus), "CAMERA_CAPABILITY_UNSUPPORTED", "Connected camera does not support remote tap-to-focus.", 422);
  } else if (input.control_type === "torch_toggle") {
    guard(Boolean(caps.supports_torch), "CAMERA_CAPABILITY_UNSUPPORTED", "Connected camera does not expose remote torch/flash control.", 422);
  } else if (input.control_type === "exposure_bias") {
    guard(Boolean(caps.supports_exposure_comp), "CAMERA_CAPABILITY_UNSUPPORTED", "Connected camera does not support exposure compensation.", 422);
  } else if (input.control_type === "select_lens") {
    const lenses = Array.isArray(caps.available_lenses) ? caps.available_lenses.map(String) : [];
    guard(
      Boolean(input.lens_code && lenses.includes(input.lens_code)),
      "CAMERA_CAPABILITY_UNSUPPORTED",
      `Lens '${input.lens_code ?? ""}' is unavailable on this device (available: ${lenses.join(",") || "none"}).`,
      422,
    );
  } else if (input.control_type === "zoom_ratio" && input.optical_zoom_claimed) {
    guard(
      Boolean(caps.supports_optical_zoom),
      "CAMERA_CAPABILITY_UNSUPPORTED",
      "Digital preview zoom cannot be claimed as optical zoom on devices without optical lens support.",
      422,
    );
  }

  const paramsJson = {
    ...(input.focus_x !== undefined ? { focus_x: input.focus_x } : {}),
    ...(input.focus_y !== undefined ? { focus_y: input.focus_y } : {}),
    ...(input.torch_enabled !== undefined ? { torch_enabled: input.torch_enabled } : {}),
    ...(input.exposure_ev !== undefined ? { exposure_ev: input.exposure_ev } : {}),
    ...(input.lens_code !== undefined ? { lens_code: input.lens_code } : {}),
    ...(input.zoom_factor !== undefined ? { zoom_factor: input.zoom_factor } : {}),
    optical_zoom_claimed: input.optical_zoom_claimed,
  };
  const evt = await one<{ id: string; seq: string }>(
    db,
    `insert into capture_camera_control_events (session_id, device_id, control_type, params_json, actor_user_id)
     values ($1, $2, $3, $4::jsonb, $5) returning id, seq`,
    [sess.id, sess.device_id, input.control_type, JSON.stringify(paramsJson), actor.id],
  );

  await audit(db, actor, "capture_camera_control_adjusted", "capture_control_sessions", sess.id, {
    device_id: sess.device_id,
    control_type: input.control_type,
    event_id: evt.id,
  });
  return {
    session_id: sess.id,
    device_id: sess.device_id,
    control_type: input.control_type,
    event_id: evt.id,
    seq: Number(evt.seq),
    applied: true,
  };
}
