import { z } from "zod";
import type { DB } from "../db";
import { audit, guard, lock, one, Problem, uuid, type Actor } from "./common";
import { requireStaffMfa } from "./auth";
import { requireStaffPermission } from "./rbac-admin";
import { issueCaptureCommand } from "./capture-evidence";

export const CAPTURE_DEVICE_PLATFORMS = [
  "ios_safari",
  "ios_native_capture",
  "android_chrome",
  "android_native_capture",
  "desktop_browser",
] as const;

export const CAPTURE_NETWORK_TOPOLOGIES = [
  "warehouse_wifi_lan",
  "warehouse_wifi_ap_isolated",
  "cross_nat_turn",
  "isolated_lab_harness",
] as const;

export const CAPTURE_STILL_MODES = [
  "image_capture_api",
  "native_avfoundation",
  "native_camerax",
  "canvas_preview_rejected",
  "unsupported",
] as const;

export const CAPTURE_PERSISTENCE_BACKENDS = [
  "opfs",
  "indexeddb",
  "native_sandbox",
  "localstorage_rejected",
  "none",
] as const;

export const CAPTURE_VERDICTS = [
  "passed_real_hardware",
  "passed_isolated_harness",
  "failed_capability",
  "pending_real_hardware",
] as const;

export const CAPTURE_IOS_TRACKS = [
  "web_safari",
  "native_ios_avfoundation",
  "pending_real_device_verification",
] as const;

export const CAPTURE_ANDROID_TRACKS = [
  "web_chrome",
  "native_android_camerax",
  "pending_real_device_verification",
] as const;

export const CAPTURE_DECISION_STATUSES = [
  "pending_real_hardware",
  "provisional_harness_verified",
  "approved_with_real_devices",
] as const;

export type CaptureTechVerificationRunRow = {
  id: string;
  warehouse_id: string | null;
  workstation_id: string | null;
  device_id: string | null;
  probe_command_id: string | null;
  run_label: string;
  device_platform: (typeof CAPTURE_DEVICE_PLATFORMS)[number];
  device_model: string;
  os_version: string;
  browser_or_app_version: string;
  network_topology: (typeof CAPTURE_NETWORK_TOPOLOGIES)[number];
  is_real_hardware: boolean;
  camera_permission_ok: boolean;
  still_capture_mode: (typeof CAPTURE_STILL_MODES)[number];
  still_is_canvas_fallback: boolean;
  still_original_width: number | null;
  still_original_height: number | null;
  still_original_sha256: string | null;
  still_media_evidence_id: string | null;
  video_recording_ok: boolean;
  video_mime_type: string | null;
  video_duration_sec: number | null;
  video_media_evidence_id: string | null;
  preview_transport: "webrtc_lan" | "webrtc_turn" | "unavailable";
  preview_webrtc_latency_ms: number | null;
  control_ws_rtt_ms: number | null;
  local_persistence_backend: (typeof CAPTURE_PERSISTENCE_BACKENDS)[number];
  storage_direct_upload_ok: boolean;
  context_freeze_late_upload_ok: boolean;
  reconnect_resume_ok: boolean;
  wake_lock_supported: boolean;
  soak_duration_minutes: number;
  verdict: (typeof CAPTURE_VERDICTS)[number];
  limitations_json: unknown;
  evidence_notes: string | null;
  recorded_by: string;
  created_at: Date;
};

export const issueProbeCommandInputSchema = z.object({
  command_key: z.string().trim().min(3).max(120),
  warehouse_id: z.uuid().nullable().optional(),
  workstation_id: z.uuid().nullable().optional(),
  device_id: z.uuid().nullable().optional(),
  camera_role: z.string().trim().max(40).nullable().optional(),
  capture_params: z.record(z.string(), z.unknown()).optional(),
  expires_in_seconds: z.number().int().min(30).max(3600).default(900),
});

export const recordVerificationRunInputSchema = z.object({
  warehouse_id: z.uuid().nullable().optional(),
  workstation_id: z.uuid().nullable().optional(),
  device_id: z.uuid().nullable().optional(),
  probe_command_id: z.uuid().nullable().optional(),
  run_label: z.string().trim().min(2).max(160),
  device_platform: z.enum(CAPTURE_DEVICE_PLATFORMS),
  device_model: z.string().trim().min(1).max(120),
  os_version: z.string().trim().min(1).max(80),
  browser_or_app_version: z.string().trim().min(1).max(120),
  network_topology: z.enum(CAPTURE_NETWORK_TOPOLOGIES),
  is_real_hardware: z.boolean().default(false),
  camera_permission_ok: z.boolean().default(false),
  still_capture_mode: z.enum(CAPTURE_STILL_MODES),
  still_is_canvas_fallback: z.boolean().default(false),
  still_original_width: z.number().int().positive().max(20_000).nullable().optional(),
  still_original_height: z.number().int().positive().max(20_000).nullable().optional(),
  still_original_sha256: z
    .string()
    .regex(/^[a-f0-9]{64}$/i)
    .transform((v) => v.toLowerCase())
    .nullable()
    .optional(),
  still_media_evidence_id: z.uuid().nullable().optional(),
  video_recording_ok: z.boolean().default(false),
  video_mime_type: z.string().trim().max(80).nullable().optional(),
  video_duration_sec: z.number().int().min(0).max(86_400).nullable().optional(),
  video_media_evidence_id: z.uuid().nullable().optional(),
  preview_transport: z.enum(["webrtc_lan", "webrtc_turn", "unavailable"]),
  preview_webrtc_latency_ms: z.number().int().min(0).max(600_000).nullable().optional(),
  control_ws_rtt_ms: z.number().int().min(0).max(600_000).nullable().optional(),
  local_persistence_backend: z.enum(CAPTURE_PERSISTENCE_BACKENDS),
  storage_direct_upload_ok: z.boolean().default(false),
  context_freeze_late_upload_ok: z.boolean().default(false),
  reconnect_resume_ok: z.boolean().default(false),
  wake_lock_supported: z.boolean().default(false),
  soak_duration_minutes: z.number().int().min(0).max(1440).default(0),
  verdict: z.enum(CAPTURE_VERDICTS),
  limitations: z.array(z.string().trim().min(1).max(300)).max(50).default([]),
  evidence_notes: z.string().trim().max(2000).nullable().optional(),
});

export const recordRouteDecisionInputSchema = z.object({
  ios_track: z.enum(CAPTURE_IOS_TRACKS),
  android_track: z.enum(CAPTURE_ANDROID_TRACKS),
  decision_status: z.enum(CAPTURE_DECISION_STATUSES),
  required_native_platforms: z.array(z.enum(["ios", "android"])).max(2).optional(),
  ios_run_id: z.uuid().nullable().optional(),
  android_run_id: z.uuid().nullable().optional(),
  pc_run_id: z.uuid().nullable().optional(),
  supported_device_matrix: z
    .array(
      z.object({
        platform: z.enum(CAPTURE_DEVICE_PLATFORMS),
        min_os_or_browser: z.string().trim().min(1).max(120),
        supported: z.boolean(),
        note: z.string().trim().max(300).optional(),
      }),
    )
    .max(30)
    .default([]),
  known_limitations: z.array(z.string().trim().min(1).max(300)).max(50).default([]),
  rationale: z.string().trim().min(5).max(2000),
});

async function assertIsolatedProbeEvidence(
  db: Pick<DB, "query">,
  evidenceId: string,
  expectedSha?: string | null,
  scope?: { warehouseId?: string | null; workstationId?: string | null },
  verifiedCapture?: { deviceId: string; kind: "photo" | "video"; commandId?: string; width?: number; height?: number },
) {
  const row = (
    await db.query<{
      id: string;
      evidence_purpose: string;
      source_type: string;
      is_business_evidence: boolean;
      original_ready: boolean;
      processing_state: string;
      warehouse_id: string | null;
      workstation_id: string | null;
      original_sha256: string;
      device_id: string | null;
      media_kind: string;
      pixel_width: number | null;
      pixel_height: number | null;
      duration_ms: number | null;
      command_id: string | null;
      command_device_id: string | null;
      command_purpose: string | null;
      storage_status: string | null;
      storage_purpose: string | null;
      storage_org_id: string | null;
      storage_verified_sha256: string | null;
      has_non_test_link: boolean;
    }>(
      `select m.id, m.evidence_purpose, m.source_type, m.is_business_evidence, m.original_ready, m.processing_state,
              m.warehouse_id, m.workstation_id, m.original_sha256,
              m.device_id, m.media_kind, m.pixel_width, m.pixel_height, m.actual_duration_ms as duration_ms,
              m.command_id, c.device_id as command_device_id, c.evidence_purpose as command_purpose,
              s.status as storage_status, s.purpose as storage_purpose, s.org_id as storage_org_id, s.verified_sha256 as storage_verified_sha256,
              exists(select 1 from media_evidence_links l where l.evidence_id = m.id and l.entity_type <> 'device_test') as has_non_test_link
       from media_evidence_records m
       left join storage_objects s on s.id = m.original_object_id
       left join capture_commands c on c.id = m.command_id
       where m.id = $1`,
      [evidenceId],
    )
  ).rows[0];
  guard(row, "NOT_FOUND", `Probe evidence '${evidenceId}' not found.`, 404);
  guard(
    row.evidence_purpose === "device_test" &&
      row.source_type === "device_test" &&
      !row.is_business_evidence &&
      !row.has_non_test_link &&
      row.storage_org_id === null &&
      row.storage_purpose === "device_test",
    "CAPTURE_PROBE_ISOLATION_VIOLATION",
    "Verification spike runs may only reference isolated 'device_test' media evidence and storage objects without customer links.",
    422,
  );
  guard(
    row.original_ready && row.processing_state === "ready" && row.storage_status === "ready",
    "CAPTURE_PROBE_ISOLATION_VIOLATION",
    `Probe evidence '${evidenceId}' and its backing storage object must be 'ready' (evidence=${row.processing_state}, storage=${row.storage_status ?? "missing"}).`,
    422,
  );
  guard(
    Boolean(row.storage_verified_sha256) &&
      row.original_sha256.toLowerCase() === row.storage_verified_sha256!.toLowerCase(),
    "CHECKSUM_MISMATCH",
    "Probe evidence record checksum is missing or disagrees with the verified storage object SHA-256.",
    422,
  );
  if (expectedSha) {
    guard(
      row.storage_verified_sha256!.toLowerCase() === expectedSha.toLowerCase(),
      "CHECKSUM_MISMATCH",
      "Provided still_original_sha256 does not match the verified stored object SHA-256.",
      422,
    );
  }
  if (scope?.warehouseId && row.warehouse_id) {
    guard(
      row.warehouse_id === scope.warehouseId,
      "WAREHOUSE_LOCATION_MISMATCH",
      "Probe evidence belongs to a different warehouse than the verification run.",
      422,
    );
  }
  if (scope?.workstationId && row.workstation_id) {
    guard(
      row.workstation_id === scope.workstationId,
      "WAREHOUSE_LOCATION_MISMATCH",
      "Probe evidence belongs to a different workstation than the verification run.",
      422,
    );
  }
  if (verifiedCapture) {
    guard(
      row.warehouse_id === scope?.warehouseId && row.workstation_id === scope.workstationId &&
        row.device_id === verifiedCapture.deviceId && row.command_device_id === verifiedCapture.deviceId &&
        row.command_purpose === "device_test" && row.media_kind === verifiedCapture.kind &&
        (!verifiedCapture.commandId || row.command_id === verifiedCapture.commandId) &&
        (verifiedCapture.kind === "photo"
          ? row.pixel_width === verifiedCapture.width && row.pixel_height === verifiedCapture.height
          : Number(row.duration_ms) > 0),
      "CAPTURE_DECISION_HARDWARE_INCOMPLETE",
      "Stored media and its command must match the verified workstation, device and capture type.",
      422,
    );
  }
}

async function validateProbeInfrastructureScope(
  db: Pick<DB, "query">,
  opts: {
    warehouse_id?: string | null;
    workstation_id?: string | null;
    device_id?: string | null;
    requireApprovedDevice: boolean;
  },
): Promise<{ warehouseId: string | null; workstationId: string | null; deviceId: string | null }> {
  let effectiveWarehouseId = opts.warehouse_id ?? null;

  if (opts.warehouse_id) {
    const wh = (
      await db.query<{ id: string; status: string }>(
        `select id, status from warehouses where id = $1`,
        [opts.warehouse_id],
      )
    ).rows[0];
    guard(wh, "NOT_FOUND", `Warehouse '${opts.warehouse_id}' not found.`, 404);
    guard(wh.status === "active", "WAREHOUSE_LOCATION_MISMATCH", `Warehouse '${opts.warehouse_id}' is not active (${wh.status}).`, 422);
  }

  if (opts.workstation_id) {
    const ws = (
      await db.query<{ id: string; warehouse_id: string; status: string }>(
        `select id, warehouse_id, status from workstations where id = $1`,
        [opts.workstation_id],
      )
    ).rows[0];
    guard(ws, "NOT_FOUND", `Workstation '${opts.workstation_id}' not found.`, 404);
    guard(ws.status === "active", "WAREHOUSE_LOCATION_MISMATCH", `Workstation '${opts.workstation_id}' is not active (${ws.status}).`, 422);
    if (effectiveWarehouseId) {
      guard(
        ws.warehouse_id === effectiveWarehouseId,
        "WAREHOUSE_LOCATION_MISMATCH",
        "Workstation does not belong to the selected warehouse.",
        422,
      );
    } else {
      effectiveWarehouseId = ws.warehouse_id;
    }
  }

  if (opts.device_id) {
    const dev = (
      await db.query<{
        id: string;
        warehouse_id: string;
        workstation_id: string | null;
        approval_status: string;
      }>(
        `select id, warehouse_id, workstation_id, approval_status from warehouse_devices where id = $1`,
        [opts.device_id],
      )
    ).rows[0];
    guard(dev, "NOT_FOUND", `Warehouse device '${opts.device_id}' not found.`, 404);
    guard(
      !["revoked", "rejected"].includes(dev.approval_status),
      "DEVICE_NOT_APPROVED",
      `Device '${opts.device_id}' is ${dev.approval_status} and cannot run capture probes.`,
      409,
    );
    if (opts.requireApprovedDevice) {
      guard(
        dev.approval_status === "approved",
        "DEVICE_NOT_APPROVED",
        `Device '${opts.device_id}' must be approved before passing real-hardware probes (status=${dev.approval_status}).`,
        409,
      );
    }
    if (effectiveWarehouseId) {
      guard(
        dev.warehouse_id === effectiveWarehouseId,
        "WAREHOUSE_LOCATION_MISMATCH",
        "Device does not belong to the selected warehouse.",
        422,
      );
    } else {
      effectiveWarehouseId = dev.warehouse_id;
    }
    if (opts.workstation_id && dev.workstation_id && dev.workstation_id !== opts.workstation_id) {
      guard(
        false,
        "WAREHOUSE_LOCATION_MISMATCH",
        "Device is bound to a different workstation than the probe run.",
        422,
      );
    }
  }

  return {
    warehouseId: effectiveWarehouseId,
    workstationId: opts.workstation_id ?? null,
    deviceId: opts.device_id ?? null,
  };
}

function assertPlatformModeAlignment(input: {
  device_platform: (typeof CAPTURE_DEVICE_PLATFORMS)[number];
  still_capture_mode: (typeof CAPTURE_STILL_MODES)[number];
  local_persistence_backend: (typeof CAPTURE_PERSISTENCE_BACKENDS)[number];
}) {
  const validMap: Record<
    (typeof CAPTURE_DEVICE_PLATFORMS)[number],
    { still: readonly string[]; persistence: readonly string[] }
  > = {
    ios_safari: { still: ["image_capture_api"], persistence: ["opfs", "indexeddb"] },
    ios_native_capture: { still: ["native_avfoundation"], persistence: ["native_sandbox"] },
    android_chrome: { still: ["image_capture_api"], persistence: ["opfs", "indexeddb"] },
    android_native_capture: { still: ["native_camerax"], persistence: ["native_sandbox"] },
    desktop_browser: { still: ["image_capture_api"], persistence: ["opfs", "indexeddb"] },
  };
  const expected = validMap[input.device_platform];
  guard(
    expected.still.includes(input.still_capture_mode) &&
      expected.persistence.includes(input.local_persistence_backend),
    "CAPTURE_TRACK_RUN_MISMATCH",
    `Platform '${input.device_platform}' requires still_capture_mode IN [${expected.still.join(",")}] and local_persistence_backend IN [${expected.persistence.join(",")}].`,
    422,
  );
}

function runPassesRealHardwareStillAndStorage(run: CaptureTechVerificationRunRow): boolean {
  return (
    run.is_real_hardware &&
    run.network_topology !== "isolated_lab_harness" &&
    run.verdict === "passed_real_hardware" &&
    run.camera_permission_ok &&
    !run.still_is_canvas_fallback &&
    ["image_capture_api", "native_avfoundation", "native_camerax"].includes(run.still_capture_mode) &&
    ["opfs", "indexeddb", "native_sandbox"].includes(run.local_persistence_backend) &&
    run.storage_direct_upload_ok &&
    run.context_freeze_late_upload_ok &&
    run.reconnect_resume_ok
  );
}

async function assertRealProbeEvidence(db: Pick<DB, "query">, run: CaptureTechVerificationRunRow) {
  const { warehouse_id, workstation_id, device_id, probe_command_id, still_media_evidence_id,
    video_media_evidence_id, still_original_sha256, still_original_width, still_original_height } = run;
  guard(warehouse_id && workstation_id && device_id && probe_command_id && still_media_evidence_id && video_media_evidence_id &&
    still_original_sha256 && still_original_width && still_original_height && run.video_recording_ok &&
    run.preview_transport !== "unavailable" && run.preview_webrtc_latency_ms != null && run.control_ws_rtt_ms != null,
    "CAPTURE_DECISION_HARDWARE_INCOMPLETE",
    "A real-device pass requires verified original photo and video, authorized device and workstation, and preview and control measurements.",
    422);
  await validateProbeInfrastructureScope(db, { warehouse_id, workstation_id, device_id, requireApprovedDevice: true });
  const scope = { warehouseId: warehouse_id, workstationId: workstation_id };
  await assertIsolatedProbeEvidence(db, still_media_evidence_id, still_original_sha256, scope, {
    deviceId: device_id, kind: "photo", commandId: probe_command_id, width: still_original_width, height: still_original_height,
  });
  await assertIsolatedProbeEvidence(db, video_media_evidence_id, null, scope, {
    deviceId: device_id, kind: "video",
  });
}

function runsShareTrial(ios: CaptureTechVerificationRunRow, android: CaptureTechVerificationRunRow, pc: CaptureTechVerificationRunRow) {
  return ios.warehouse_id === android.warehouse_id && ios.warehouse_id === pc.warehouse_id &&
    new Set([ios.device_id, android.device_id, pc.device_id]).size === 3;
}

/**
 * Computes Web-vs-Necessary-Native routing recommendation from recorded real-hardware probes (§113.3).
 */
export function evaluatePlatformTrackRecommendation(runs: readonly CaptureTechVerificationRunRow[]) {
  const realRuns = runs.filter((r) => r.is_real_hardware && r.network_topology !== "isolated_lab_harness");
  const realIosWeb = realRuns.filter((r) => r.device_platform === "ios_safari");
  const realIosNative = realRuns.filter((r) => r.device_platform === "ios_native_capture");
  const realAndroidWeb = realRuns.filter((r) => r.device_platform === "android_chrome");
  const realAndroidNative = realRuns.filter((r) => r.device_platform === "android_native_capture");
  const realPc = realRuns.filter((r) => r.device_platform === "desktop_browser");

  const reasons: string[] = [];
  let ios_track: (typeof CAPTURE_IOS_TRACKS)[number] = "pending_real_device_verification";
  if (realIosWeb.some(runPassesRealHardwareStillAndStorage)) {
    ios_track = "web_safari";
    reasons.push("Real iPhone Safari probe passed HD still capture, local persistence, direct upload, and frozen-context recovery.");
  } else if (realIosNative.some(runPassesRealHardwareStillAndStorage) || realIosWeb.some((r) => r.verdict === "failed_capability")) {
    ios_track = "native_ios_avfoundation";
    reasons.push("Real iPhone Safari probe failed capability gate (canvas fallback / storage / upload); iOS requires lightweight AVFoundation native Capture component.");
  } else {
    reasons.push("Awaiting real physical iPhone probe on warehouse Wi-Fi.");
  }

  let android_track: (typeof CAPTURE_ANDROID_TRACKS)[number] = "pending_real_device_verification";
  if (realAndroidWeb.some(runPassesRealHardwareStillAndStorage)) {
    android_track = "web_chrome";
    reasons.push("Real Android Chrome probe passed HD still capture, OPFS/IndexedDB persistence, direct upload, and recovery.");
  } else if (
    realAndroidNative.some(runPassesRealHardwareStillAndStorage) ||
    realAndroidWeb.some((r) => r.verdict === "failed_capability")
  ) {
    android_track = "native_android_camerax";
    reasons.push("Real Android Chrome probe failed capability gate; Android requires lightweight CameraX native Capture component.");
  } else {
    reasons.push("Awaiting real physical Android probe on warehouse Wi-Fi.");
  }

  const required_native_platforms: ("ios" | "android")[] = [];
  if (ios_track === "native_ios_avfoundation") required_native_platforms.push("ios");
  if (android_track === "native_android_camerax") required_native_platforms.push("android");

  const has_real_ios_pass = realIosWeb.some(runPassesRealHardwareStillAndStorage) || realIosNative.some(runPassesRealHardwareStillAndStorage);
  const has_real_android_pass =
    realAndroidWeb.some(runPassesRealHardwareStillAndStorage) || realAndroidNative.some(runPassesRealHardwareStillAndStorage);
  const has_real_pc_pass = realPc.some(runPassesRealHardwareStillAndStorage);

  return {
    ios_track,
    android_track,
    required_native_platforms,
    has_real_ios_pass,
    has_real_android_pass,
    has_real_pc_pass,
    ready_for_final_selection: has_real_ios_pass && has_real_android_pass && has_real_pc_pass,
    reasons,
  };
}

export async function getCaptureTechVerificationOverview(db: Pick<DB, "query">, actor: Actor) {
  await requireStaffPermission(db, actor, "capture_verification.read");

  const warehouses = (
    await db.query(`select id, warehouse_code, name_zh, name_en, status from warehouses where status = 'active' order by warehouse_code`)
  ).rows;
  const workstations = (
    await db.query(
      `select w.id, w.warehouse_id, w.station_code, w.station_type, w.name_zh, w.status, wh.warehouse_code
       from workstations w join warehouses wh on wh.id = w.warehouse_id
       order by wh.warehouse_code, w.station_code`,
    )
  ).rows;
  const devices = (
    await db.query(
      `select d.id, d.device_code, d.warehouse_id, d.workstation_id, d.device_role, d.ownership_type,
              d.manufacturer, d.model, d.approval_status, d.online_status, d.auth_generation, d.capability_tags
       from warehouse_devices d order by d.created_at desc limit 50`,
    )
  ).rows;
  const storageTargets = (
    await db.query(
      `select id, instance_key, display_name, provider_type, storage_role, environment, lifecycle_state,
              allow_new_writes, health_status, last_probe_at
       from storage_instances where lifecycle_state in ('active', 'verified') order by storage_role, environment`,
    )
  ).rows;
  const commandSummary = (
    await db.query(
      `select command_status, count(*)::int as count
       from capture_commands where evidence_purpose = 'device_test' group by command_status order by command_status`,
    )
  ).rows;
  const runs = (
    await db.query<CaptureTechVerificationRunRow>(
      `select r.*, u.display_name as recorded_by_name
       from capture_tech_verification_runs r join users u on u.id = r.recorded_by
       order by r.created_at desc limit 50`,
    )
  ).rows;
  const realCandidateRuns = (
    await db.query<CaptureTechVerificationRunRow>(
      `select r.*
       from capture_tech_verification_runs r
       where r.is_real_hardware = true and r.network_topology <> 'isolated_lab_harness'
       order by r.created_at desc`,
    )
  ).rows;
  const decisions = (
    await db.query(
      `select d.*, pu.display_name as proposed_by_name, au.display_name as approved_by_name
       from capture_route_decisions d
       join users pu on pu.id = d.proposed_by
       left join users au on au.id = d.approved_by
       order by d.decision_version desc limit 20`,
    )
  ).rows;

  const verifiedRuns = [];
  for (const run of realCandidateRuns.filter(runPassesRealHardwareStillAndStorage)) {
    try {
      await assertRealProbeEvidence(db, run);
      verifiedRuns.push(run);
    } catch (error) {
      if (!(error instanceof Problem)) throw error;
    }
  }
  const recommendation = evaluatePlatformTrackRecommendation([
    ...verifiedRuns,
    ...realCandidateRuns.filter(run => run.verdict === "failed_capability"),
  ]);
  const iosRuns = verifiedRuns.filter(run => run.device_platform.startsWith("ios_"));
  const androidRuns = verifiedRuns.filter(run => run.device_platform.startsWith("android_"));
  const pcRuns = verifiedRuns.filter(run => run.device_platform === "desktop_browser");
  recommendation.ready_for_final_selection = iosRuns.some(ios =>
    androidRuns.some(android => pcRuns.some(pc => runsShareTrial(ios, android, pc))));

  return {
    inventory: {
      warehouses,
      workstations,
      devices,
      storage_targets: storageTargets,
      device_test_commands_by_status: commandSummary,
    },
    real_hardware_gate: {
      ...recommendation,
      status_badge: recommendation.ready_for_final_selection ? "REAL_HARDWARE_VERIFIED" : "PENDING_REAL_HARDWARE",
    },
    runs,
    decisions,
    latest_decision: decisions[0] ?? null,
  };
}

export async function issueIsolatedCaptureProbeCommand(
  db: DB,
  actor: Actor,
  rawInput: z.infer<typeof issueProbeCommandInputSchema>,
) {
  await requireStaffPermission(db, actor, "capture_verification.record");
  const input = issueProbeCommandInputSchema.parse(rawInput);

  const scope = await validateProbeInfrastructureScope(db, {
    warehouse_id: input.warehouse_id,
    workstation_id: input.workstation_id,
    device_id: input.device_id,
    requireApprovedDevice: true,
  });

  // Strict §113.3 isolation: probes use source_type='device_test' and evidence_purpose='device_test'
  // and MUST NOT touch org_id, order_id, package_id, warehouse_item_id, or inspection_task_id.
  return issueCaptureCommand(db, actor, {
    command_key: input.command_key,
    source_type: "device_test",
    capture_mode: "device_test",
    evidence_purpose: "device_test",
    warehouse_id: scope.warehouseId,
    workstation_id: scope.workstationId,
    device_id: scope.deviceId,
    camera_role: input.camera_role ?? null,
    capture_params: {
      ...(input.capture_params ?? {}),
      probe_only: true,
    },
    expires_in_seconds: input.expires_in_seconds,
  });
}

export async function recordCaptureTechVerificationRun(
  db: DB,
  actor: Actor,
  rawInput: z.infer<typeof recordVerificationRunInputSchema>,
  sessionHash: string,
) {
  await requireStaffPermission(db, actor, "capture_verification.record");
  const input = recordVerificationRunInputSchema.parse(rawInput);

  if (input.is_real_hardware) {
    await requireStaffMfa(db, actor, sessionHash, 15);
  }

  // Hard §113.3 anti-forgery domain guards (mirroring DB constraints with explicit error codes)
  if (input.verdict === "passed_real_hardware") {
    guard(
      input.is_real_hardware && input.network_topology !== "isolated_lab_harness",
      "CAPTURE_REAL_HARDWARE_REQUIRED",
      "Real physical hardware and non-lab network topology are required for verdict 'passed_real_hardware'.",
      422,
    );
  }
  if (input.still_is_canvas_fallback || input.still_capture_mode === "canvas_preview_rejected") {
    guard(
      input.verdict === "failed_capability" || input.verdict === "pending_real_hardware",
      "CAPTURE_CANVAS_FALLBACK_FORBIDDEN",
      "Canvas preview screenshots cannot count as verified HD sensor originals; record verdict 'failed_capability' instead.",
      422,
    );
  }
  if (input.local_persistence_backend === "localstorage_rejected") {
    guard(
      input.verdict === "failed_capability" || input.verdict === "pending_real_hardware",
      "CAPTURE_LOCALSTORAGE_FORBIDDEN",
      "localStorage cannot hold raw evidence originals; require OPFS, IndexedDB, or native sandbox persistence.",
      422,
    );
  }
  if (input.verdict === "passed_real_hardware" || input.verdict === "passed_isolated_harness") {
    guard(
      input.camera_permission_ok &&
        input.storage_direct_upload_ok &&
        input.context_freeze_late_upload_ok &&
        input.reconnect_resume_ok &&
        ["image_capture_api", "native_avfoundation", "native_camerax"].includes(input.still_capture_mode) &&
        ["opfs", "indexeddb", "native_sandbox"].includes(input.local_persistence_backend),
      "CAPTURE_CAPABILITY_INCOMPLETE",
      "Passing probe verdict requires verified camera permission, native/ImageCapture HD still, local persistence, direct upload, frozen late upload, and reconnect recovery.",
      422,
    );
    assertPlatformModeAlignment(input);
  }

  const scope = await validateProbeInfrastructureScope(db, {
    warehouse_id: input.warehouse_id,
    workstation_id: input.workstation_id,
    device_id: input.device_id,
    requireApprovedDevice: input.verdict === "passed_real_hardware",
  });

  if (input.probe_command_id) {
    const cmd = (
      await db.query<{
        id: string;
        source_type: string;
        evidence_purpose: string;
        org_id: string | null;
        command_status: string;
        warehouse_id: string | null;
        workstation_id: string | null;
        device_id: string | null;
      }>(
        `select id, source_type, evidence_purpose, org_id, command_status, warehouse_id, workstation_id, device_id
         from capture_commands where id = $1`,
        [input.probe_command_id],
      )
    ).rows[0];
    guard(cmd, "NOT_FOUND", `Probe command '${input.probe_command_id}' not found.`, 404);
    guard(
      cmd.evidence_purpose === "device_test" && cmd.source_type === "device_test" && cmd.org_id === null,
      "CAPTURE_PROBE_ISOLATION_VIOLATION",
      "Probe command must use isolated 'device_test' context with zero customer org binding.",
      422,
    );
    guard(
      !["cancelled", "expired", "failed"].includes(cmd.command_status),
      "CAPTURE_PROBE_ISOLATION_VIOLATION",
      `Probe command '${input.probe_command_id}' is inactive (${cmd.command_status}).`,
      422,
    );
    if (scope.warehouseId && cmd.warehouse_id) {
      guard(
        cmd.warehouse_id === scope.warehouseId,
        "WAREHOUSE_LOCATION_MISMATCH",
        "Probe command belongs to a different warehouse than the verification run.",
        422,
      );
    }
    if (scope.workstationId && cmd.workstation_id) {
      guard(
        cmd.workstation_id === scope.workstationId,
        "WAREHOUSE_LOCATION_MISMATCH",
        "Probe command belongs to a different workstation than the verification run.",
        422,
      );
    }
    if (scope.deviceId && cmd.device_id) {
      guard(
        cmd.device_id === scope.deviceId,
        "WAREHOUSE_LOCATION_MISMATCH",
        "Probe command targets a different device than the verification run.",
        422,
      );
    }
  }
  if (input.still_media_evidence_id) {
    await assertIsolatedProbeEvidence(db, input.still_media_evidence_id, input.still_original_sha256, {
      warehouseId: scope.warehouseId,
      workstationId: scope.workstationId,
    });
  }
  if (input.video_media_evidence_id) {
    await assertIsolatedProbeEvidence(db, input.video_media_evidence_id, null, {
      warehouseId: scope.warehouseId,
      workstationId: scope.workstationId,
    });
  }

  const runId = uuid();
  const row = await one<CaptureTechVerificationRunRow>(
    db,
    `insert into capture_tech_verification_runs (
      id, warehouse_id, workstation_id, device_id, probe_command_id, run_label,
      device_platform, device_model, os_version, browser_or_app_version, network_topology,
      is_real_hardware, camera_permission_ok, still_capture_mode, still_is_canvas_fallback,
      still_original_width, still_original_height, still_original_sha256, still_media_evidence_id,
      video_recording_ok, video_mime_type, video_duration_sec, video_media_evidence_id,
      preview_transport, preview_webrtc_latency_ms, control_ws_rtt_ms, local_persistence_backend,
      storage_direct_upload_ok, context_freeze_late_upload_ok, reconnect_resume_ok,
      wake_lock_supported, soak_duration_minutes, verdict, limitations_json, evidence_notes, recorded_by
    ) values (
      $1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22,$23,$24,$25,$26,$27,$28,$29,$30,$31,$32,$33,$34::jsonb,$35,$36
    ) returning *`,
    [
      runId,
      scope.warehouseId,
      scope.workstationId,
      scope.deviceId,
      input.probe_command_id ?? null,
      input.run_label,
      input.device_platform,
      input.device_model,
      input.os_version,
      input.browser_or_app_version,
      input.network_topology,
      input.is_real_hardware,
      input.camera_permission_ok,
      input.still_capture_mode,
      input.still_is_canvas_fallback,
      input.still_original_width ?? null,
      input.still_original_height ?? null,
      input.still_original_sha256 ?? null,
      input.still_media_evidence_id ?? null,
      input.video_recording_ok,
      input.video_mime_type ?? null,
      input.video_duration_sec ?? null,
      input.video_media_evidence_id ?? null,
      input.preview_transport,
      input.preview_webrtc_latency_ms ?? null,
      input.control_ws_rtt_ms ?? null,
      input.local_persistence_backend,
      input.storage_direct_upload_ok,
      input.context_freeze_late_upload_ok,
      input.reconnect_resume_ok,
      input.wake_lock_supported,
      input.soak_duration_minutes,
      input.verdict,
      JSON.stringify(input.limitations),
      input.evidence_notes ?? null,
      actor.id,
    ],
  );

  await audit(db, actor, "record_capture_tech_verification_run", "capture_tech_verification_runs", runId, {
    device_platform: input.device_platform,
    is_real_hardware: input.is_real_hardware,
    verdict: input.verdict,
  });
  return row;
}

export async function recordCaptureRouteDecision(
  db: DB,
  actor: Actor,
  rawInput: z.infer<typeof recordRouteDecisionInputSchema>,
  sessionHash: string,
) {
  await requireStaffPermission(db, actor, "capture_verification.decide");
  await requireStaffMfa(db, actor, sessionHash, 15);
  await lock(db, "capture:tech:route-decision");
  const input = recordRouteDecisionInputSchema.parse(rawInput);

  const expectedNativePlatforms = [
    ...(input.ios_track === "native_ios_avfoundation" ? (["ios"] as const) : []),
    ...(input.android_track === "native_android_camerax" ? (["android"] as const) : []),
  ];
  if (input.required_native_platforms !== undefined) {
    const uniq = Array.from(new Set(input.required_native_platforms));
    guard(
      uniq.length === input.required_native_platforms.length &&
        uniq.length === expectedNativePlatforms.length &&
        expectedNativePlatforms.every((p) => uniq.includes(p)),
      "CAPTURE_TRACK_RUN_MISMATCH",
      `required_native_platforms must exactly match tracks ([${expectedNativePlatforms.join(",")}]).`,
      422,
    );
  }

  const loadRunOrThrow = async (id: string, label: string) => {
    const run = (
      await db.query<CaptureTechVerificationRunRow>(`select * from capture_tech_verification_runs where id = $1`, [id])
    ).rows[0];
    guard(run, "NOT_FOUND", `${label} probe run '${id}' not found.`, 404);
    return run;
  };

  const iosRun = input.ios_run_id ? await loadRunOrThrow(input.ios_run_id, "iOS") : null;
  const androidRun = input.android_run_id ? await loadRunOrThrow(input.android_run_id, "Android") : null;
  const pcRun = input.pc_run_id ? await loadRunOrThrow(input.pc_run_id, "PC") : null;

  if (input.decision_status === "approved_with_real_devices") {
    guard(
      iosRun,
      "CAPTURE_DECISION_HARDWARE_INCOMPLETE",
      "Final real-device route sign-off requires real verified ios_run_id, android_run_id, and pc_run_id.",
      422,
    );
    guard(
      androidRun,
      "CAPTURE_DECISION_HARDWARE_INCOMPLETE",
      "Final real-device route sign-off requires real verified ios_run_id, android_run_id, and pc_run_id.",
      422,
    );
    guard(
      pcRun,
      "CAPTURE_DECISION_HARDWARE_INCOMPLETE",
      "Final real-device route sign-off requires real verified ios_run_id, android_run_id, and pc_run_id.",
      422,
    );
    guard(
      input.ios_track !== "pending_real_device_verification" && input.android_track !== "pending_real_device_verification",
      "CAPTURE_DECISION_HARDWARE_INCOMPLETE",
      "Select explicit web or lightweight native track for both iOS and Android before signing off with real devices.",
      422,
    );

    guard(
      runPassesRealHardwareStillAndStorage(iosRun) && ["ios_safari", "ios_native_capture"].includes(iosRun.device_platform),
      "CAPTURE_DECISION_HARDWARE_INCOMPLETE",
      "ios_run_id must be a passed real-hardware iOS verification run.",
      422,
    );
    guard(
      runPassesRealHardwareStillAndStorage(androidRun) &&
        ["android_chrome", "android_native_capture"].includes(androidRun.device_platform),
      "CAPTURE_DECISION_HARDWARE_INCOMPLETE",
      "android_run_id must be a passed real-hardware Android verification run.",
      422,
    );
    guard(
      runPassesRealHardwareStillAndStorage(pcRun) && pcRun.device_platform === "desktop_browser",
      "CAPTURE_DECISION_HARDWARE_INCOMPLETE",
      "pc_run_id must be a passed real-hardware PC desktop verification run.",
      422,
    );

    // Re-verify attached still/video device_test storage objects remain ready & unquarantined at sign-off
    for (const run of [iosRun, androidRun, pcRun]) {
      if (run.still_media_evidence_id) {
        await assertIsolatedProbeEvidence(db, run.still_media_evidence_id, run.still_original_sha256, {
          warehouseId: run.warehouse_id,
          workstationId: run.workstation_id,
        });
      }
      if (run.video_media_evidence_id) {
        await assertIsolatedProbeEvidence(db, run.video_media_evidence_id, null, {
          warehouseId: run.warehouse_id,
          workstationId: run.workstation_id,
        });
      }
    }

    // Track <-> Platform alignment check
    const expectedIosPlatform = input.ios_track === "web_safari" ? "ios_safari" : "ios_native_capture";
    const expectedAndroidPlatform = input.android_track === "web_chrome" ? "android_chrome" : "android_native_capture";
    guard(
      iosRun.device_platform === expectedIosPlatform,
      "CAPTURE_TRACK_RUN_MISMATCH",
      `ios_track '${input.ios_track}' requires a real run on '${expectedIosPlatform}', got '${iosRun.device_platform}'.`,
      422,
    );
    guard(
      androidRun.device_platform === expectedAndroidPlatform,
      "CAPTURE_TRACK_RUN_MISMATCH",
      `android_track '${input.android_track}' requires a real run on '${expectedAndroidPlatform}', got '${androidRun.device_platform}'.`,
      422,
    );

    // Dual-control SoD: approver must differ from the technician who recorded the real-hardware runs
    guard(
      iosRun.recorded_by !== actor.id && androidRun.recorded_by !== actor.id && pcRun.recorded_by !== actor.id,
      "SOD_VIOLATION",
      "Dual-control SoD requires route sign-off by a reviewer distinct from the hardware run recorder.",
      403,
    );
    for (const run of [iosRun, androidRun, pcRun]) {
      await assertRealProbeEvidence(db, run);
    }
    guard(runsShareTrial(iosRun, androidRun, pcRun), "CAPTURE_DECISION_HARDWARE_INCOMPLETE",
      "Final sign-off requires three distinct verified devices from the same warehouse.", 422);
  }

  const nextVer = (
    await one<{ n: number }>(db, `select coalesce(max(decision_version), 0)::int + 1 as n from capture_route_decisions`)
  ).n;

  const isApproved = input.decision_status === "approved_with_real_devices";
  const decId = uuid();
  const row = await one(
    db,
    `insert into capture_route_decisions (
      id, decision_version, ios_track, android_track, decision_status, required_native_platforms,
      ios_run_id, android_run_id, pc_run_id, supported_device_matrix, known_limitations,
      rationale, proposed_by, approved_by, approved_at
    ) values (
      $1,$2,$3,$4,$5,$6::text[],$7,$8,$9,$10::jsonb,$11::jsonb,$12,$13,$14,$15
    ) returning *`,
    [
      decId,
      nextVer,
      input.ios_track,
      input.android_track,
      input.decision_status,
      expectedNativePlatforms,
      input.ios_run_id ?? null,
      input.android_run_id ?? null,
      input.pc_run_id ?? null,
      JSON.stringify(input.supported_device_matrix),
      JSON.stringify(input.known_limitations),
      input.rationale,
      actor.id,
      isApproved ? actor.id : null,
      isApproved ? new Date().toISOString() : null,
    ],
  );

  await audit(db, actor, "record_capture_route_decision", "capture_route_decisions", decId, {
    decision_version: nextVer,
    decision_status: input.decision_status,
    ios_track: input.ios_track,
    android_track: input.android_track,
  });
  return row;
}
