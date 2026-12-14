import { createHmac, randomBytes } from "node:crypto";
import { z } from "zod";
import { pool, type DB } from "../db";
import { audit, guard, hash, lock, one, uuid, type Actor } from "./common";
import { requireStaffMfa } from "./auth";
import { lockActiveDeviceOperator } from "./staff-custody-holds";
import { decryptSecret, encryptSecret } from "./crypto";
import { assertWarehouseAccess, resolveScopedWarehouses } from "./label-templates";
import { requireStaffPermission } from "./rbac-admin";
import { claimDeviceLease } from "./workstations-devices";

export const CAMERA_ROLES = ["A_overhead", "B_detail_macro", "C_mobile_handheld"] as const;
export const CHANNEL_COMMAND_EVENT_TYPES = [
  "created",
  "delivered",
  "countdown_started",
  "capturing",
  "recording_started",
  "recording_stopped",
  "file_generated",
  "local_persisted",
  "preview_ready",
  "upload_queued",
  "uploading",
  "upload_verified",
  "ready",
  "cancelled",
  "expired",
  "failed",
  "quarantined",
] as const;

const VALID_STILL_CAPTURE_MODES = ["image_capture_api", "native_avfoundation", "native_camerax"] as const;
const VALID_PERSISTENCE_BACKENDS = ["opfs", "indexeddb", "native_sandbox"] as const;
const POST_CAPTURE_EVENT_TYPES = [
  "recording_stopped",
  "file_generated",
  "local_persisted",
  "preview_ready",
  "upload_queued",
  "uploading",
  "upload_verified",
  "ready",
  "quarantined",
] as const;

const MIN_DEVICE_FREE_BYTES = 50 * 1024 * 1024; // 50 MiB safe floor before blocking new capture

export const issuePairingChallengeSchema = z.object({
  warehouse_id: z.uuid(),
  workstation_id: z.uuid(),
  camera_role: z.enum(CAMERA_ROLES),
  ttl_seconds: z.number().int().min(30).max(600).default(180),
  max_attempts: z.number().int().min(1).max(20).default(5),
});

export const claimPairingChallengeSchema = z.object({
  device_id: z.uuid(),
  challenge_id: z.uuid().optional(),
  challenge_token: z.string().trim().min(1).max(200).optional(),
  manual_code: z.string().trim().min(1).max(24).optional(),
});

export const confirmPairingChallengeSchema = z.object({
  duration_minutes: z.number().int().min(5).max(1440).optional(),
  supervisor_takeover: z.boolean().default(false),
  takeover_reason: z.string().trim().min(3).max(300).optional(),
});

export const reconnectCaptureSessionSchema = z.object({
  pairing_id: z.uuid(),
  duration_minutes: z.number().int().min(5).max(1440).optional(),
  supervisor_takeover: z.boolean().default(false),
  takeover_reason: z.string().trim().min(3).max(300).optional(),
});

export const updateTelemetrySchema = z.object({
  control_channel_state: z.enum(["connected", "degraded", "disconnected"]).optional(),
  preview_channel_state: z.enum(["idle", "negotiating", "lan_direct", "turn_relay", "failed", "disconnected"]).optional(),
  camera_permission_state: z.enum(["granted", "denied", "revoked", "unknown"]).optional(),
  upload_channel_state: z.enum(["idle", "uploading", "paused", "degraded", "storage_low", "blocked"]).optional(),
  preview_width: z.number().int().positive().max(4096).nullable().optional(),
  preview_height: z.number().int().positive().max(4096).nullable().optional(),
  preview_fps: z.number().int().positive().max(120).nullable().optional(),
  device_storage_free_bytes: z.number().int().nonnegative().nullable().optional(),
  device_storage_quota_bytes: z.number().int().nonnegative().nullable().optional(),
  battery_pct: z.number().int().min(0).max(100).nullable().optional(),
  thermal_state: z.enum(["nominal", "fair", "serious", "critical", "unknown"]).optional(),
  clock_offset_ms: z.number().int().min(-315_360_000_000).max(315_360_000_000).nullable().optional(),
});

export const recordCommandEventSchema = z.object({
  session_id: z.uuid(),
  event_type: z.enum(CHANNEL_COMMAND_EVENT_TYPES),
  countdown_remaining_ms: z.number().int().min(0).max(600_000).nullable().optional(),
  device_event_at: z.iso.datetime({ offset: true }).nullable().optional(),
  still_capture_mode: z.string().trim().max(60).optional(),
  local_storage_backend: z.string().trim().max(60).optional(),
  cancel_reason: z.string().trim().max(300).optional(),
  details: z.record(z.string(), z.unknown()).default({}),
});

export const upsertTurnConfigSchema = z.object({
  warehouse_id: z.union([z.literal("*"), z.uuid()]).default("*"),
  turn_urls: z.array(z.string().trim().min(6).max(300)).min(1).max(8),
  stun_urls: z.array(z.string().trim().min(6).max(300)).max(8).default([]),
  realm: z.string().trim().min(2).max(160),
  shared_secret: z.string().min(12).max(256),
  credential_ttl_seconds: z.number().int().min(30).max(300).default(180),
  max_concurrent_relays: z.number().int().min(1).max(500).default(20),
  enabled: z.boolean().default(true),
});

export const postWebRtcSignalSchema = z.object({
  sender_side: z.enum(["pc_controller", "mobile_camera"]),
  signal_type: z.enum(["offer", "answer", "ice_candidate", "renegotiate", "bye"]),
  payload: z.record(z.string(), z.unknown()),
});

export const registerLocalQueueItemSchema = z.object({
  capture_key: z.string().trim().min(3).max(160),
  command_id: z.uuid().nullable().optional(),
  session_id: z.uuid(),
  local_storage_backend: z.string().trim().min(2).max(64),
  capture_source_kind: z.string().trim().min(2).max(64),
  file_kind: z.enum(["photo", "video"]),
  mime_type: z.string().trim().min(3).max(120),
  file_size_bytes: z.number().int().positive().max(10 * 1024 * 1024 * 1024),
  expected_sha256: z.string().regex(/^[a-f0-9]{64}$/i).transform((v) => v.toLowerCase()),
  pixel_width: z.number().int().positive().max(20_000).nullable().optional(),
  pixel_height: z.number().int().positive().max(20_000).nullable().optional(),
  duration_ms: z.number().int().min(0).max(86_400_000).nullable().optional(),
  chunk_count: z.number().int().min(1).max(10_000).default(1),
  storage_free_bytes: z.number().int().nonnegative().nullable().optional(),
  device_event_at: z.iso.datetime({ offset: true }).nullable().optional(),
});

export const updateLocalUploadProgressSchema = z.object({
  uploaded_chunks: z.number().int().min(0).max(10_000),
  bytes_uploaded: z.number().int().nonnegative(),
  queue_state: z.enum(["upload_authorized", "uploading", "upload_paused", "upload_failed", "server_verifying"]),
  last_error_code: z.string().trim().max(80).nullable().optional(),
  last_error_message: z.string().trim().max(400).nullable().optional(),
});

export const verifyQueueEvidenceSchema = z.object({
  evidence_id: z.uuid(),
});

export const createNativeReleaseSchema = z.object({
  platform: z.enum(["ios_avfoundation", "android_camerax"]),
  version_semver: z.string().trim().min(3).max(40),
  build_number: z.number().int().min(1),
  min_os_version: z.string().trim().min(1).max(40),
  bundle_sha256: z.string().regex(/^[a-f0-9]{64}$/i).transform((v) => v.toLowerCase()),
  signature_fingerprint: z.string().trim().max(256).nullable().optional(),
  signing_cert_subject: z.string().trim().max(256).nullable().optional(),
  distribution_channel: z.enum(["mdm_enterprise", "testflight_internal", "signed_apk_internal"]),
  package_object_id: z.uuid().nullable().optional(),
  privacy_permissions: z
    .object({
      camera_only: z.boolean(),
      microphone_opt_in: z.boolean().default(true),
      no_full_photo_library: z.boolean(),
      no_location_contacts: z.boolean(),
    })
    .default({
      camera_only: true,
      microphone_opt_in: true,
      no_full_photo_library: true,
      no_location_contacts: true,
    }),
  release_notes: z.string().trim().min(4).max(2000),
});

export const rollbackNativeReleaseSchema = z.object({
  target_release_id: z.uuid(),
  reason: z.string().trim().min(4).max(400),
});

export function isSupervisor(actor: Actor): boolean {
  return actor.roles.includes("warehouse_admin") || actor.roles.includes("super_admin");
}

function generateShortManualCode(): string {
  const alphabet = "23456789ABCDEFGHJKLMNPQRSTUVWXYZ";
  const bytes = randomBytes(8);
  let out = "";
  for (let i = 0; i < 8; i++) {
    out += alphabet[bytes[i] % alphabet.length];
  }
  return out;
}

/**
 * Autocommit attempt-failure recording on an independent pool connection so an HTTP rollback
 * never erases failed pairing brute-force counts or lockout status (P0-1).
 */
async function recordPairingAttemptFailure(challengeId: string): Promise<{ failed_attempts: number; max_attempts: number; status: string } | null> {
  const res = await pool.query<{ failed_attempts: number; max_attempts: number; status: string }>(
    `update capture_pairing_challenges
     set failed_attempts = failed_attempts + 1,
         status = case when failed_attempts + 1 >= max_attempts then 'locked' else status end
     where id = $1 and status = 'pending'
     returning failed_attempts, max_attempts, status`,
    [challengeId],
  );
  return res.rows[0] ?? null;
}

async function assertWarehouseStationExist(db: DB, warehouseId: string, workstationId: string) {
  const wh = (await db.query<{ id: string; status: string }>(`select id, status from warehouses where id = $1`, [warehouseId])).rows[0];
  guard(wh, "NOT_FOUND", `Warehouse '${warehouseId}' not found.`, 404);
  guard(wh.status === "active", "WAREHOUSE_LOCATION_MISMATCH", `Warehouse '${warehouseId}' is not active.`, 422);

  const ws = (
    await db.query<{ id: string; warehouse_id: string; status: string }>(
      `select id, warehouse_id, status from workstations where id = $1`,
      [workstationId],
    )
  ).rows[0];
  guard(ws, "NOT_FOUND", `Workstation '${workstationId}' not found.`, 404);
  guard(ws.status === "active", "WAREHOUSE_LOCATION_MISMATCH", `Workstation '${workstationId}' is not active.`, 422);
  guard(ws.warehouse_id === warehouseId, "WAREHOUSE_LOCATION_MISMATCH", "Workstation does not belong to warehouse.", 422);
}

export async function assertSessionLiveAndAuthorized(
  db: DB,
  actor: Actor,
  sessionId: string,
  opts: { requireControlLeaseOwner?: boolean } = { requireControlLeaseOwner: true },
) {
  const session = (
    await db.query<{
      id: string;
      pairing_id: string;
      warehouse_id: string;
      workstation_id: string;
      device_id: string;
      camera_role: string;
      control_lease_id: string;
      operator_user_id: string;
      device_auth_generation: number;
      session_status: string;
      pairing_status: string;
      device_approval_status: string;
      current_auth_generation: number;
      lease_status: string;
      lease_holder_user_id: string;
      lease_expired: boolean;
    }>(
      `select s.*, p.status as pairing_status, d.approval_status as device_approval_status,
              d.auth_generation as current_auth_generation, l.status as lease_status,
              l.holder_user_id as lease_holder_user_id, (l.expires_at <= now()) as lease_expired
       from capture_control_sessions s
       join capture_device_pairings p on p.id = s.pairing_id
       join warehouse_devices d on d.id = s.device_id
       join device_control_leases l on l.id = s.control_lease_id
       where s.id = $1`,
      [sessionId],
    )
  ).rows[0];
  guard(session, "NOT_FOUND", `Capture control session '${sessionId}' not found.`, 404);
  await assertWarehouseAccess(db, actor, session.warehouse_id);

  guard(
    ["active", "reconnecting"].includes(session.session_status) &&
      session.pairing_status === "active" &&
      session.device_approval_status === "approved" &&
      session.device_auth_generation === session.current_auth_generation &&
      session.lease_status === "active" &&
      !session.lease_expired,
    "DEVICE_REVOKED_OR_STALE_GENERATION",
    "Capture session is revoked, stale, expired, or its device authorization generation has advanced.",
    403,
  );
  if (opts.requireControlLeaseOwner !== false) {
    guard(
      session.operator_user_id === actor.id && session.lease_holder_user_id === actor.id,
      "DEVICE_LEASE_CONFLICT",
      "Active camera control session and lease belong to another operator; perform handover or supervisor takeover first.",
      409,
    );
  }
  return session;
}

async function assertQueueItemAccess(
  db: DB,
  actor: Actor,
  item: { device_id: string; warehouse_id: string; created_by: string },
) {
  await assertWarehouseAccess(db, actor, item.warehouse_id);
  if (item.created_by === actor.id || isSupervisor(actor)) return;
  const activeLease = (
    await db.query<{ holder_user_id: string }>(
      `select holder_user_id from device_control_leases where device_id = $1 and status = 'active' and expires_at > now()`,
      [item.device_id],
    )
  ).rows[0];
  guard(
    activeLease?.holder_user_id === actor.id,
    "DEVICE_LEASE_CONFLICT",
    "Only the uploader, active lease holder, or warehouse supervisor may manage this capture queue item.",
    409,
  );
}

export async function issueCapturePairingChallenge(
  db: DB,
  actor: Actor,
  rawInput: z.infer<typeof issuePairingChallengeSchema>,
) {
  await requireStaffPermission(db, actor, "capture_channel.pair");
  const input = issuePairingChallengeSchema.parse(rawInput);
  await assertWarehouseAccess(db, actor, input.warehouse_id);
  await assertWarehouseStationExist(db, input.warehouse_id, input.workstation_id);

  const challengeToken = randomBytes(32).toString("base64url");
  const manualCode = generateShortManualCode();
  const id = uuid();
  const row = await one(
    db,
    `insert into capture_pairing_challenges (
       id, warehouse_id, workstation_id, camera_role, challenge_hash, manual_code_hash,
       issued_by, status, max_attempts, expires_at
     ) values ($1,$2,$3,$4,$5,$6,$7,'pending',$8, now() + make_interval(secs => $9))
     returning id, warehouse_id, workstation_id, camera_role, status, max_attempts, expires_at, created_at`,
    [
      id,
      input.warehouse_id,
      input.workstation_id,
      input.camera_role,
      hash(challengeToken),
      hash(manualCode),
      actor.id,
      input.max_attempts,
      input.ttl_seconds,
    ],
  );

  // Never log raw challenge tokens or manual codes in audit_events (§115.2)
  await audit(db, actor, "capture_pairing_challenge_issued", "capture_pairing_challenges", id, {
    warehouse_id: input.warehouse_id,
    workstation_id: input.workstation_id,
    camera_role: input.camera_role,
  });

  return {
    challenge: row,
    qr_payload: {
      v: 1,
      challenge_id: id,
      token: challengeToken,
    },
    manual_code: manualCode,
  };
}

export async function claimCapturePairingChallenge(
  db: DB,
  actor: Actor,
  rawInput: z.infer<typeof claimPairingChallengeSchema>,
) {
  await requireStaffPermission(db, actor, "capture_channel.pair");
  const input = claimPairingChallengeSchema.parse(rawInput);
  guard(
    Boolean(input.challenge_token || input.manual_code),
    "INVALID_REQUEST",
    "Provide challenge_token or manual_code.",
    422,
  );

  // Read WITHOUT FOR UPDATE first so failed-attempt autocommit writes via pool.query never deadlock!
  const candidateQuery = input.challenge_id
    ? `select id, warehouse_id, workstation_id, camera_role, challenge_hash, manual_code_hash,
              status, failed_attempts, max_attempts, (expires_at <= now()) as expired
       from capture_pairing_challenges where id = $1`
    : `select id, warehouse_id, workstation_id, camera_role, challenge_hash, manual_code_hash,
              status, failed_attempts, max_attempts, (expires_at <= now()) as expired
       from capture_pairing_challenges where ${input.challenge_token ? "challenge_hash = $1" : "manual_code_hash = $1"}`;
  const candidateParam = input.challenge_id
    ? input.challenge_id
    : input.challenge_token
      ? hash(input.challenge_token)
      : hash(input.manual_code!.toUpperCase());

  const candidate = (
    await db.query<{
      id: string;
      warehouse_id: string;
      workstation_id: string;
      camera_role: string;
      challenge_hash: string;
      manual_code_hash: string;
      status: string;
      failed_attempts: number;
      max_attempts: number;
      expired: boolean;
    }>(candidateQuery, [candidateParam])
  ).rows[0];
  guard(candidate, "NOT_FOUND", "Pairing challenge not found or invalid.", 404);
  await assertWarehouseAccess(db, actor, candidate.warehouse_id);

  guard(
    candidate.status !== "locked" && candidate.failed_attempts < candidate.max_attempts,
    "PAIRING_CHALLENGE_LOCKED",
    "Pairing challenge locked after exceeding maximum attempts.",
    429,
  );
  guard(!candidate.expired && candidate.status !== "expired", "PAIRING_CHALLENGE_EXPIRED", "Pairing challenge has expired.", 410);
  guard(
    candidate.status === "pending",
    "PAIRING_CHALLENGE_REPLAYED",
    `Pairing challenge cannot be claimed in status '${candidate.status}'.`,
    409,
  );

  // Validate token/code match (counts against max_attempts when challenge_id was targeted)
  const secretMatched = input.challenge_token
    ? hash(input.challenge_token) === candidate.challenge_hash
    : hash(input.manual_code!.toUpperCase()) === candidate.manual_code_hash;
  if (!secretMatched) {
    const updatedFail = await recordPairingAttemptFailure(candidate.id);
    if (updatedFail && (updatedFail.status === "locked" || updatedFail.failed_attempts >= updatedFail.max_attempts)) {
      guard(false, "PAIRING_CHALLENGE_LOCKED", "Pairing challenge locked after exceeding maximum attempts.", 429);
    }
    guard(false, "NOT_FOUND", "Invalid pairing challenge token or manual code.", 404);
  }

  const device = (
    await db.query<{
      id: string;
      warehouse_id: string;
      workstation_id: string | null;
      approval_status: string;
    }>(`select id, warehouse_id, workstation_id, approval_status from warehouse_devices where id = $1`, [input.device_id])
  ).rows[0];
  guard(device, "NOT_FOUND", `Warehouse device '${input.device_id}' not found.`, 404);
  await assertWarehouseAccess(db, actor, device.warehouse_id);

  if (device.warehouse_id !== candidate.warehouse_id || (device.workstation_id && device.workstation_id !== candidate.workstation_id)) {
    const updatedFail = await recordPairingAttemptFailure(candidate.id);
    if (updatedFail && (updatedFail.status === "locked" || updatedFail.failed_attempts >= updatedFail.max_attempts)) {
      guard(false, "PAIRING_CHALLENGE_LOCKED", "Pairing challenge locked after repeated location mismatches.", 429);
    }
    guard(false, "WAREHOUSE_LOCATION_MISMATCH", "Device warehouse/workstation does not match pairing challenge.", 422);
  }
  guard(
    device.approval_status === "approved",
    "DEVICE_NOT_APPROVED",
    `Device '${device.id}' must be formally approved before pairing (status=${device.approval_status}).`,
    409,
  );

  // Now lock row atomically to transition pending -> claimed
  const lockedRow = await one<{ status: string; failed_attempts: number; max_attempts: number; expired: boolean }>(
    db,
    `select status, failed_attempts, max_attempts, (expires_at <= now()) as expired
     from capture_pairing_challenges where id = $1 for update`,
    [candidate.id],
  );
  guard(
    lockedRow.status !== "locked" && lockedRow.failed_attempts < lockedRow.max_attempts,
    "PAIRING_CHALLENGE_LOCKED",
    "Pairing challenge locked after exceeding attempts.",
    429,
  );
  guard(!lockedRow.expired, "PAIRING_CHALLENGE_EXPIRED", "Pairing challenge has expired.", 410);
  guard(lockedRow.status === "pending", "PAIRING_CHALLENGE_REPLAYED", "Pairing challenge already claimed.", 409);

  const updated = await one(
    db,
    `update capture_pairing_challenges
     set claimed_device_id = $2, claimed_by = $3, claimed_at = now(), status = 'claimed'
     where id = $1
     returning id, warehouse_id, workstation_id, camera_role, claimed_device_id, status, expires_at, claimed_at`,
    [candidate.id, device.id, actor.id],
  );
  await audit(db, actor, "capture_pairing_challenge_claimed", "capture_pairing_challenges", candidate.id, {
    device_id: device.id,
    camera_role: candidate.camera_role,
  });
  return updated;
}

export async function getCapturePairingChallengeStatus(db: DB, actor: Actor, challengeId: string) {
  await requireStaffPermission(db, actor, "capture_channel.pair");
  const challenge = await one<{ warehouse_id: string; status: string; device_code: string | null }>(db,
    `select c.warehouse_id, case when c.status in ('pending', 'claimed') and c.expires_at <= now()
        then 'expired' else c.status end as status, d.device_code
     from capture_pairing_challenges c
     left join warehouse_devices d on d.id = c.claimed_device_id
     where c.id = $1 and (c.issued_by = $2 or c.claimed_by = $2)`,
    [challengeId, actor.id]);
  await assertWarehouseAccess(db, actor, challenge.warehouse_id);
  return { status: challenge.status, device_code: challenge.device_code };
}

export async function confirmCapturePairingChallenge(
  db: DB,
  actor: Actor,
  challengeId: string,
  rawInput: z.infer<typeof confirmPairingChallengeSchema>,
) {
  await requireStaffPermission(db, actor, "capture_channel.pair");
  await lockActiveDeviceOperator(db,actor);
  const input = confirmPairingChallengeSchema.parse(rawInput);

  const challenge = (
    await db.query<{
      id: string;
      warehouse_id: string;
      workstation_id: string;
      camera_role: string;
      claimed_device_id: string | null;
      status: string;
      expired: boolean;
    }>(
      `select id, warehouse_id, workstation_id, camera_role, claimed_device_id, status, (expires_at <= now()) as expired
       from capture_pairing_challenges where id = $1 for update`,
      [challengeId],
    )
  ).rows[0];
  guard(challenge, "NOT_FOUND", `Pairing challenge '${challengeId}' not found.`, 404);
  await assertWarehouseAccess(db, actor, challenge.warehouse_id);
  guard(!challenge.expired && challenge.status !== "expired", "PAIRING_CHALLENGE_EXPIRED", "Pairing challenge has expired.", 410);
  guard(
    challenge.status === "claimed" && challenge.claimed_device_id,
    "PAIRING_CHALLENGE_REPLAYED",
    `Pairing challenge must be in claimed status before confirmation (status=${challenge.status}).`,
    409,
  );

  const deviceId = challenge.claimed_device_id!;
  await lock(db, `device:${deviceId}`);
  const device = await one<{
    id: string;
    warehouse_id: string;
    approval_status: string;
    auth_generation: number;
  }>(db, `select id, warehouse_id, approval_status, auth_generation from warehouse_devices where id = $1 for update`, [deviceId]);
  await assertWarehouseAccess(db, actor, device.warehouse_id);
  guard(device.approval_status === "approved", "DEVICE_NOT_APPROVED", "Device is no longer approved.", 409);

  // Expire overdue leases before checking active lease conflict (P2-8)
  await db.query(
    `update device_control_leases set status = 'expired', ended_at = now(), end_reason = 'ttl_expired'
     where device_id = $1 and status = 'active' and expires_at <= now()`,
    [deviceId],
  );
  const existingLease = (
    await db.query<{ id: string; holder_user_id: string }>(
      `select id, holder_user_id from device_control_leases where device_id = $1 and status = 'active' and expires_at > now()`,
      [deviceId],
    )
  ).rows[0];
  if (existingLease) {
    if (existingLease.holder_user_id === actor.id || input.supervisor_takeover) {
      if (existingLease.holder_user_id !== actor.id) {
        guard(
          isSupervisor(actor),
          "DEVICE_LEASE_CONFLICT",
          "Device is currently leased by another staff operator; only a supervisor may authorize takeover.",
          409,
        );
        guard(Boolean(input.takeover_reason), "INVALID_REQUEST", "Provide takeover_reason for supervisor lease override.", 422);
      }
      await db.query(
        `update device_control_leases set status = 'released', ended_at = now(), end_reason = $2 where id = $1`,
        [existingLease.id, existingLease.holder_user_id === actor.id ? "pairing_reconfirmed" : `supervisor_takeover:${input.takeover_reason}`],
      );
    } else {
      guard(false, "DEVICE_LEASE_CONFLICT", "Device is currently leased by another staff member.", 409);
    }
  }

  await db.query(
    `update capture_control_sessions
     set session_status = 'closed', closed_at = now(), close_reason = 'superseded_by_new_pairing', updated_at = now()
     where device_id = $1 and session_status in ('active', 'reconnecting')`,
    [deviceId],
  );
  const prevPairing = await db.query<{ n: number }>(
    `select coalesce(max(pairing_version), 0)::int as n from capture_device_pairings where device_id = $1`,
    [deviceId],
  );
  await db.query(
    `update capture_device_pairings
     set status = 'unpaired', unpaired_by = $2, unpaired_at = now(), unpair_reason = 'superseded_by_new_pairing', updated_at = now()
     where device_id = $1 and status = 'active'`,
    [deviceId, actor.id],
  );

  const leaseRes = await claimDeviceLease(db, actor, deviceId, {
    workstation_id: challenge.workstation_id,
    duration_minutes: input.duration_minutes,
  });

  const pairingId = uuid();
  const pairingVersion = (prevPairing.rows[0]?.n ?? 0) + 1;
  const pairing = await one(
    db,
    `insert into capture_device_pairings (
       id, warehouse_id, workstation_id, device_id, camera_role, pairing_version,
       device_auth_generation, status, paired_by, last_connected_at
     ) values ($1,$2,$3,$4,$5,$6,$7,'active',$8,null) returning *`,
    [
      pairingId,
      challenge.warehouse_id,
      challenge.workstation_id,
      deviceId,
      challenge.camera_role,
      pairingVersion,
      device.auth_generation,
      actor.id,
    ],
  );

  const sessionId = uuid();
  const session = await one(
    db,
    `insert into capture_control_sessions (
       id, pairing_id, warehouse_id, workstation_id, device_id, camera_role,
       control_lease_id, operator_user_id, device_auth_generation, session_version,
       session_status, control_channel_state, preview_channel_state
     ) values ($1,$2,$3,$4,$5,$6,$7,$8,$9,1,'active','disconnected','idle') returning *`,
    [
      sessionId,
      pairingId,
      challenge.warehouse_id,
      challenge.workstation_id,
      deviceId,
      challenge.camera_role,
      leaseRes.lease.id,
      actor.id,
      device.auth_generation,
    ],
  );

  await db.query(
    `update capture_pairing_challenges
     set status = 'confirmed', confirmed_at = now(), confirmed_by = $2
     where id = $1`,
    [challenge.id, actor.id],
  );
  await audit(db, actor, "capture_pairing_confirmed", "capture_device_pairings", pairingId, {
    device_id: deviceId,
    workstation_id: challenge.workstation_id,
    camera_role: challenge.camera_role,
    pairing_version: pairingVersion,
  });

  return { pairing, session, control_lease: leaseRes.lease };
}

export async function reconnectCaptureSession(
  db: DB,
  actor: Actor,
  rawInput: z.infer<typeof reconnectCaptureSessionSchema>,
) {
  await requireStaffPermission(db, actor, "capture_channel.control");
  await lockActiveDeviceOperator(db,actor);
  const input = reconnectCaptureSessionSchema.parse(rawInput);

  const pairing = (
    await db.query<{
      id: string;
      warehouse_id: string;
      workstation_id: string;
      device_id: string;
      camera_role: string;
      device_auth_generation: number;
      status: string;
    }>(`select * from capture_device_pairings where id = $1`, [input.pairing_id])
  ).rows[0];
  guard(pairing, "NOT_FOUND", `Capture pairing '${input.pairing_id}' not found.`, 404);
  await assertWarehouseAccess(db, actor, pairing.warehouse_id);
  guard(
    pairing.status === "active",
    "DEVICE_REVOKED_OR_STALE_GENERATION",
    `Pairing is not active (status=${pairing.status}); re-pair required.`,
    403,
  );

  await lock(db, `device:${pairing.device_id}`);
  const device = await one<{
    id: string;
    approval_status: string;
    auth_generation: number;
  }>(db, `select id, approval_status, auth_generation from warehouse_devices where id = $1 for update`, [pairing.device_id]);
  guard(
    device.approval_status === "approved" && device.auth_generation === pairing.device_auth_generation,
    "DEVICE_REVOKED_OR_STALE_GENERATION",
    "Device authorization revoked or generation rotated; old pairing cannot auto-reconnect.",
    403,
  );

  // A different operator can have been waiting on this device while the
  // original holder rotated their password. Do not mint a lease from the
  // pre-lock pairing snapshot after revocation or replacement.
  const livePairing=await db.query(
    `select id from capture_device_pairings where id=$1 and device_id=$2 and warehouse_id=$3
       and device_auth_generation=$4 and status='active' for update`,
    [pairing.id,pairing.device_id,pairing.warehouse_id,device.auth_generation]);
  guard(livePairing.rowCount===1,"DEVICE_REVOKED_OR_STALE_GENERATION","Pairing changed. Pair again before reconnecting.",403);

  // Expire overdue commands on this device BEFORE returning active commands (§115.3 / CAP08)
  const expiredCommands = (
    await db.query<{ id: string }>(
      `update capture_commands
       set command_status = 'expired'
       where device_id = $1 and command_status in ('issued', 'acknowledged') and expires_at is not null and expires_at <= now()
       returning id`,
      [pairing.device_id],
    )
  ).rows;
  for (const exp of expiredCommands) {
    await db.query(
      `insert into capture_command_events (command_id, device_id, event_type, actor_user_id, details_json)
       values ($1, $2, 'expired', $3, '{"reason":"expired_on_reconnect"}'::jsonb)`,
      [exp.id, pairing.device_id, actor.id],
    );
  }

  // Expire overdue leases first so expired leases trigger a fresh claimDeviceLease
  await db.query(
    `update device_control_leases set status = 'expired', ended_at = now(), end_reason = 'ttl_expired'
     where device_id = $1 and status = 'active' and expires_at <= now()`,
    [pairing.device_id],
  );
  const currentLease = (
    await db.query<{ id: string; holder_user_id: string }>(
      `select id, holder_user_id from device_control_leases where device_id = $1 and status = 'active' and expires_at > now()`,
      [pairing.device_id],
    )
  ).rows[0];

  let leaseId: string;
  if (currentLease) {
    if (currentLease.holder_user_id !== actor.id) {
      guard(
        input.supervisor_takeover && isSupervisor(actor),
        "DEVICE_LEASE_CONFLICT",
        "Device is actively controlled by another operator; request handover or supervisor takeover.",
        409,
      );
      guard(Boolean(input.takeover_reason), "INVALID_REQUEST", "Provide takeover_reason when executing supervisor takeover.", 422);
      await db.query(
        `update device_control_leases set status = 'released', ended_at = now(), end_reason = $2 where id = $1`,
        [currentLease.id, `supervisor_takeover:${input.takeover_reason}`],
      );
      await db.query(
        `update capture_control_sessions set session_status = 'closed', closed_at = now(), close_reason = $2, updated_at = now()
         where device_id = $1 and session_status in ('active', 'reconnecting')`,
        [pairing.device_id, `supervisor_takeover:${input.takeover_reason}`],
      );
      const stoppedBursts = (
        await db.query<{ id: string; session_id: string; parent_command_id: string }>(
          `update capture_burst_batches
           set batch_status = 'stopped', stopped_by = $2, stopped_at = now(), updated_at = now()
           where device_id = $1 and batch_status = 'running'
           returning id, session_id, parent_command_id`,
          [pairing.device_id, actor.id],
        )
      ).rows;
      for (const b of stoppedBursts) {
        await db.query(
          `update capture_commands
           set command_status = 'cancelled', cancelled_at = now(), cancelled_by = $2, cancel_reason = 'session_superseded_on_reconnect'
           where id = $1 and command_status in ('issued', 'acknowledged')`,
          [b.parent_command_id, actor.id],
        );
        await db.query(
          `insert into capture_command_events (command_id, session_id, device_id, event_type, actor_user_id, details_json)
           values ($1, $2, $3, 'cancelled', $4, '{"reason":"session_superseded_on_reconnect"}'::jsonb)`,
          [b.parent_command_id, b.session_id, pairing.device_id, actor.id],
        );
      }
      const claimed = await claimDeviceLease(db, actor, pairing.device_id, {
        workstation_id: pairing.workstation_id,
        duration_minutes: input.duration_minutes,
      });
      leaseId = claimed.lease.id as string;
    } else {
      leaseId = currentLease.id;
      await db.query(`update device_control_leases set last_heartbeat_at = now() where id = $1`, [leaseId]);
    }
  } else {
    const claimed = await claimDeviceLease(db, actor, pairing.device_id, {
      workstation_id: pairing.workstation_id,
      duration_minutes: input.duration_minutes,
    });
    leaseId = claimed.lease.id as string;
  }

  // Always sync control_lease_id, operator_user_id, and device_auth_generation on reconnect (P1-4)
  let session = (
    await db.query(
      `select * from capture_control_sessions where device_id = $1 and session_status in ('active', 'reconnecting')`,
      [pairing.device_id],
    )
  ).rows[0];
  if (session) {
    session = await one(
      db,
      `update capture_control_sessions
       set control_lease_id = $2,
           operator_user_id = $3,
           device_auth_generation = $4,
           session_status = 'active',
           control_channel_state = 'connected',
           last_control_ack_at = now(),
           updated_at = now()
       where id = $1 returning *`,
      [session.id, leaseId, actor.id, device.auth_generation],
    );
  } else {
    const nextVer = (
      await one<{ n: number }>(
        db,
        `select coalesce(max(session_version), 0)::int + 1 as n from capture_control_sessions where pairing_id = $1`,
        [pairing.id],
      )
    ).n;
    session = await one(
      db,
      `insert into capture_control_sessions (
         id, pairing_id, warehouse_id, workstation_id, device_id, camera_role,
         control_lease_id, operator_user_id, device_auth_generation, session_version,
         session_status, control_channel_state
       ) values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,'active','connected') returning *`,
      [
        uuid(),
        pairing.id,
        pairing.warehouse_id,
        pairing.workstation_id,
        pairing.device_id,
        pairing.camera_role,
        leaseId,
        actor.id,
        device.auth_generation,
        nextVer,
      ],
    );
  }

  await db.query(`update capture_device_pairings set last_connected_at = now(), updated_at = now() where id = $1`, [
    pairing.id,
  ]);
  const activeCommands = (
    await db.query(
      `select * from capture_commands
       where device_id = $1 and command_status in ('issued', 'acknowledged') and (expires_at is null or expires_at > now())
       order by server_issued_at asc`,
      [pairing.device_id],
    )
  ).rows;
  const localQueue = (
    await db.query(
      `select * from capture_local_upload_queue_items
       where device_id = $1 and queue_state not in ('cleaned_on_device')
       order by created_at asc`,
      [pairing.device_id],
    )
  ).rows;

  await audit(db, actor, "capture_session_reconnected", "capture_control_sessions", session.id as string, {
    pairing_id: pairing.id,
    expired_commands_count: expiredCommands.length,
    active_commands_count: activeCommands.length,
    pending_queue_count: localQueue.length,
  });

  return {
    pairing,
    session,
    expired_command_ids: expiredCommands.map((e) => e.id),
    active_commands: activeCommands,
    local_upload_queue: localQueue,
  };
}

export async function unpairCaptureDevice(db: DB, actor: Actor, pairingId: string, reason: string) {
  await requireStaffPermission(db, actor, "capture_channel.pair");
  // Like reconnect/stop, never wait for the device while holding a pairing
  // or batch. An old console row must not unpair a same-device replacement.
  const pairing = (
    await db.query<{ id: string; warehouse_id: string; device_id: string; device_auth_generation: number }>(
      `select id, warehouse_id, device_id, device_auth_generation from capture_device_pairings where id = $1`,
      [pairingId],
    )
  ).rows[0];
  guard(pairing, "NOT_FOUND", `Pairing '${pairingId}' not found.`, 404);
  await assertWarehouseAccess(db, actor, pairing.warehouse_id);
  await lock(db, `device:${pairing.device_id}`);
  const current = await db.query(
    `select p.id from capture_device_pairings p join warehouse_devices d on d.id=p.device_id
       where p.id=$1 and p.device_id=$2 and p.warehouse_id=$3 and p.status='active'
         and p.device_auth_generation=$4 and d.auth_generation=p.device_auth_generation
       for update of p`,
    [pairingId, pairing.device_id, pairing.warehouse_id, pairing.device_auth_generation],
  );
  guard(current.rowCount===1,"DEVICE_REVOKED_OR_STALE_GENERATION","Pairing changed. Reload before unpairing.",409);

  // Check active lease ownership before unpairing so non-supervisors cannot eject another operator (P0-2)
  const activeLease = (
    await db.query<{ id: string; holder_user_id: string; live: boolean }>(
      `select id, holder_user_id, expires_at > clock_timestamp() live from device_control_leases
       where device_id = $1 and status = 'active' for update`,
      [pairing.device_id],
    )
  ).rows[0];
  if (activeLease?.live && activeLease.holder_user_id !== actor.id) {
    guard(
      isSupervisor(actor),
      "DEVICE_LEASE_CONFLICT",
      "Only the active lease holder or a warehouse supervisor may unpair a leased camera.",
      409,
    );
  }

  await db.query(
    `update capture_device_pairings
     set status = 'unpaired', unpaired_by = $2, unpaired_at = now(), unpair_reason = $3, updated_at = now()
     where id = $1`,
    [pairingId, actor.id, reason],
  );
  const closed = await db.query<{control_lease_id:string}>(
    `update capture_control_sessions
     set session_status = 'closed', control_channel_state = 'disconnected', preview_channel_state = 'disconnected',
         closed_at = now(), close_reason = $2, updated_at = now()
     where pairing_id = $1 and session_status in ('active', 'reconnecting') returning control_lease_id`,
    [pairingId, reason],
  );
  if (activeLease && closed.rows.some(row=>row.control_lease_id===activeLease.id)) {
    await db.query(
      `update device_control_leases set status = 'released', ended_at = now(), end_reason = $2
       where id = $1 and status = 'active'`,
      [activeLease.id, `unpaired:${reason}`],
    );
  }
  // Only this pairing's running batch. Lock its command before the batch,
  // consistent with a direct cancel and the other operator's stop action.
  const running = (await db.query<{id:string;session_id:string;parent_command_id:string}>(
    `select b.id,b.session_id,b.parent_command_id from capture_burst_batches b
       join capture_commands c on c.id=b.parent_command_id and c.device_id=b.device_id
       join capture_control_sessions s on s.id=b.session_id and s.device_id=b.device_id
       where b.device_id=$1 and b.batch_status='running' and s.pairing_id=$2 for update of c`,
    [pairing.device_id,pairingId],
  )).rows[0];
  if (running) {
    const stopped=await db.query(
      `update capture_burst_batches
       set batch_status = 'stopped', stopped_by = $2, stopped_at = now(), updated_at = now()
       where id = $1 and batch_status = 'running'`,
      [running.id, actor.id],
    );
    if (stopped.rowCount) {
      const cancelled=await db.query(
        `update capture_commands
         set command_status = 'cancelled', cancelled_at = now(), cancelled_by = $2, cancel_reason = 'device_unpaired'
         where id = $1 and command_status in ('issued', 'acknowledged')`,
        [running.parent_command_id, actor.id],
      );
      if (cancelled.rowCount) await db.query(
        `insert into capture_command_events (command_id, session_id, device_id, event_type, actor_user_id, details_json)
         values ($1, $2, $3, 'cancelled', $4, '{"reason":"device_unpaired"}'::jsonb)`,
        [running.parent_command_id, running.session_id, pairing.device_id, actor.id],
      );
    }
  }
  const pendingCount = (
    await one<{ n: number }>(
      db,
      `select count(*)::int as n from capture_local_upload_queue_items
       where device_id = $1 and queue_state in ('local_persisted', 'upload_authorized', 'uploading', 'upload_paused', 'upload_failed')`,
      [pairing.device_id],
    )
  ).n;

  await audit(db, actor, "capture_device_unpaired", "capture_device_pairings", pairingId, {
    device_id: pairing.device_id,
    pending_upload_count: pendingCount,
    reason,
  });
  return { pairing_id: pairingId, status: "unpaired", pending_upload_count: pendingCount };
}

export async function updateCaptureSessionTelemetry(
  db: DB,
  actor: Actor,
  sessionId: string,
  rawInput: z.infer<typeof updateTelemetrySchema>,
) {
  await requireStaffPermission(db, actor, "capture_channel.control");
  const input = updateTelemetrySchema.parse(rawInput);
  await assertSessionLiveAndAuthorized(db, actor, sessionId, { requireControlLeaseOwner: true });

  return one(
    db,
    `update capture_control_sessions
     set control_channel_state = coalesce($2, control_channel_state),
         preview_channel_state = coalesce($3, preview_channel_state),
         camera_permission_state = coalesce($4, camera_permission_state),
         upload_channel_state = coalesce($5, upload_channel_state),
         preview_width = coalesce($6, preview_width),
         preview_height = coalesce($7, preview_height),
         preview_fps = coalesce($8, preview_fps),
         device_storage_free_bytes = coalesce($9, device_storage_free_bytes),
         device_storage_quota_bytes = coalesce($10, device_storage_quota_bytes),
         battery_pct = coalesce($11, battery_pct),
         thermal_state = coalesce($12, thermal_state),
         clock_offset_ms = coalesce($13, clock_offset_ms),
         last_control_ack_at = now(),
         updated_at = now()
     where id = $1 returning *`,
    [
      sessionId,
      input.control_channel_state ?? null,
      input.preview_channel_state ?? null,
      input.camera_permission_state ?? null,
      input.upload_channel_state ?? null,
      input.preview_width ?? null,
      input.preview_height ?? null,
      input.preview_fps ?? null,
      input.device_storage_free_bytes ?? null,
      input.device_storage_quota_bytes ?? null,
      input.battery_pct ?? null,
      input.thermal_state ?? null,
      input.clock_offset_ms ?? null,
    ],
  );
}

export async function recordCaptureCommandEvent(
  db: DB,
  actor: Actor,
  commandId: string,
  rawInput: z.infer<typeof recordCommandEventSchema>,
) {
  await requireStaffPermission(db, actor, "capture_channel.control");
  const input = recordCommandEventSchema.parse(rawInput);

  if (input.still_capture_mode) {
    const modeLower = input.still_capture_mode.toLowerCase();
    if (modeLower.includes("canvas") || modeLower === "unsupported") {
      guard(false, "CAPTURE_CANVAS_FALLBACK_FORBIDDEN", "Canvas preview screenshots cannot fulfill capture commands.", 422);
    }
    guard(
      (VALID_STILL_CAPTURE_MODES as readonly string[]).includes(input.still_capture_mode),
      "CAPTURE_CANVAS_FALLBACK_FORBIDDEN",
      `Unsupported still_capture_mode '${input.still_capture_mode}'.`,
      422,
    );
  }
  if (input.local_storage_backend) {
    const backLower = input.local_storage_backend.toLowerCase();
    if (backLower.includes("localstorage") || backLower === "none") {
      guard(false, "CAPTURE_LOCALSTORAGE_FORBIDDEN", "localStorage cannot persist raw photo/video originals.", 422);
    }
    guard(
      (VALID_PERSISTENCE_BACKENDS as readonly string[]).includes(input.local_storage_backend),
      "CAPTURE_LOCALSTORAGE_FORBIDDEN",
      `Unsupported local_storage_backend '${input.local_storage_backend}'.`,
      422,
    );
  }

  // Enforce active session & control lease ownership BEFORE locking command row
  const sess = await assertSessionLiveAndAuthorized(db, actor, input.session_id, { requireControlLeaseOwner: true });

  // Read command WITHOUT FOR UPDATE first so expired persistence on autocommit pool never deadlocks
  const cmdSnap = (
    await db.query<{
      id: string;
      warehouse_id: string | null;
      device_id: string | null;
      device_auth_generation: number | null;
      command_status: string;
      expired: boolean;
    }>(
      `select id, warehouse_id, device_id, device_auth_generation, command_status, (expires_at is not null and expires_at <= now()) as expired
       from capture_commands where id = $1`,
      [commandId],
    )
  ).rows[0];
  guard(cmdSnap, "NOT_FOUND", `Capture command '${commandId}' not found.`, 404);
  if (cmdSnap.warehouse_id) {
    await assertWarehouseAccess(db, actor, cmdSnap.warehouse_id);
  }
  if (cmdSnap.device_id) {
    guard(sess.device_id === cmdSnap.device_id, "WAREHOUSE_LOCATION_MISMATCH", "Command targets a different device.", 422);
  }
  if (cmdSnap.device_auth_generation !== null) {
    guard(
      sess.device_auth_generation === cmdSnap.device_auth_generation,
      "DEVICE_REVOKED_OR_STALE_GENERATION",
      "Command was issued under a superseded device auth generation.",
      403,
    );
  }

  if (
    ["delivered", "countdown_started", "capturing", "recording_started", "recording_stopped", "cancelled"].includes(
      input.event_type,
    ) &&
    (cmdSnap.command_status === "cancelled" || cmdSnap.command_status === "expired" || cmdSnap.command_status === "failed" || cmdSnap.expired)
  ) {
    if (cmdSnap.expired && ["issued", "acknowledged"].includes(cmdSnap.command_status)) {
      await pool.query(
        `update capture_commands set command_status = 'expired' where id = $1 and command_status in ('issued', 'acknowledged')`,
        [cmdSnap.id],
      );
    }
    guard(false, "DEVICE_REVOKED_OR_STALE_GENERATION", "Cancelled, expired, or failed capture commands cannot proceed.", 409);
  }

  // Lock command row now that autocommit expiry step is done
  const cmd = await one<{ id: string; device_id: string | null; command_status: string }>(
    db,
    `select id, device_id, command_status from capture_commands where id = $1 for update`,
    [commandId],
  );
  const terminalOrCancelled = ["cancelled", "expired", "failed"].includes(cmd.command_status);
  guard(!terminalOrCancelled, "DEVICE_REVOKED_OR_STALE_GENERATION", `Command is already terminal (${cmd.command_status}).`, 409);

  if (cmd.command_status === "captured") {
    if (input.event_type === "cancelled") {
      guard(
        false,
        "COMMAND_ALREADY_CAPTURED",
        "Shutter or recording has already completed; handle through evidence selection/retake instead of silent cancellation.",
        409,
      );
    }
    guard(
      (POST_CAPTURE_EVENT_TYPES as readonly string[]).includes(input.event_type),
      "RECORD_CONFLICT",
      `Monotonic command state forbids '${input.event_type}' after command is already captured.`,
      409,
    );
    const latestEv = (
      await db.query<{ event_type: string }>(
        `select event_type from capture_command_events where command_id = $1 order by seq desc limit 1`,
        [cmd.id],
      )
    ).rows[0]?.event_type;
    if (latestEv === "ready" || latestEv === "quarantined") {
      guard(false, "RECORD_CONFLICT", `Command already reached final event '${latestEv}'.`, 409);
    }
  }

  const eventRow = await one(
    db,
    `insert into capture_command_events (
       id, command_id, session_id, device_id, event_type, countdown_remaining_ms,
       device_event_at, actor_user_id, details_json
     ) values ($1,$2,$3,$4,$5,$6,$7,$8,$9::jsonb) returning *`,
    [
      uuid(),
      cmd.id,
      sess.id,
      cmd.device_id,
      input.event_type,
      input.countdown_remaining_ms ?? null,
      input.device_event_at ?? null,
      actor.id,
      JSON.stringify(input.details ?? {}),
    ],
  );

  // Monotonic command status persistence (P1-5)
  let nextStatus = cmd.command_status;
  if (input.event_type === "cancelled") {
    nextStatus = "cancelled";
    await db.query(
      `update capture_commands
       set command_status = 'cancelled', cancelled_at = now(), cancelled_by = $2, cancel_reason = $3
       where id = $1`,
      [cmd.id, actor.id, input.cancel_reason ?? "Cancelled via wireless capture channel"],
    );
  } else if (["delivered", "countdown_started", "capturing", "recording_started", "recording_stopped"].includes(input.event_type)) {
    if (cmd.command_status === "issued") nextStatus = "acknowledged";
    if (nextStatus !== cmd.command_status) {
      await db.query(`update capture_commands set command_status = $2 where id = $1`, [cmd.id, nextStatus]);
    }
  } else if (["file_generated", "local_persisted", "upload_verified", "ready"].includes(input.event_type)) {
    if (["issued", "acknowledged"].includes(cmd.command_status)) nextStatus = "captured";
    if (nextStatus !== cmd.command_status) {
      await db.query(`update capture_commands set command_status = $2 where id = $1`, [cmd.id, nextStatus]);
    }
  } else if (input.event_type === "failed") {
    if (["issued", "acknowledged"].includes(cmd.command_status)) nextStatus = "failed";
    if (nextStatus !== cmd.command_status) {
      await db.query(`update capture_commands set command_status = $2 where id = $1`, [cmd.id, nextStatus]);
    }
  } else if (input.event_type === "expired") {
    if (["issued", "acknowledged"].includes(cmd.command_status)) nextStatus = "expired";
    if (nextStatus !== cmd.command_status) {
      await db.query(`update capture_commands set command_status = $2 where id = $1`, [cmd.id, nextStatus]);
    }
  }

  return { command_id: cmd.id, command_status: nextStatus, event: eventRow };
}

export async function checkContextSwitchGuard(db: DB, actor: Actor, sessionId: string) {
  await requireStaffPermission(db, actor, "capture_channel.read");
  const session = (
    await db.query<{ id: string; device_id: string; warehouse_id: string }>(
      `select id, device_id, warehouse_id from capture_control_sessions where id = $1`,
      [sessionId],
    )
  ).rows[0];
  guard(session, "NOT_FOUND", `Capture session '${sessionId}' not found.`, 404);
  await assertWarehouseAccess(db, actor, session.warehouse_id);

  const blockingCommands = (
    await db.query(
      `select c.id, c.command_key, c.capture_mode, c.command_status,
              (select e.event_type from capture_command_events e where e.command_id = c.id order by e.seq desc limit 1) as latest_event
       from capture_commands c
       where c.device_id = $1
         and c.command_status in ('issued', 'acknowledged')
         and (c.expires_at is null or c.expires_at > now())
         and not exists (
           select 1 from capture_command_events e2
           where e2.command_id = c.id and e2.event_type in ('file_generated', 'local_persisted', 'ready', 'cancelled', 'expired', 'failed')
         )`,
      [session.device_id],
    )
  ).rows;

  const backgroundUploadingCount = (
    await one<{ n: number }>(
      db,
      `select count(*)::int as n from capture_local_upload_queue_items
       where device_id = $1 and queue_state in ('local_persisted', 'upload_authorized', 'uploading', 'upload_paused', 'server_verifying')`,
      [session.device_id],
    )
  ).n;

  return {
    session_id: session.id,
    safe_to_switch_context: blockingCommands.length === 0,
    blocking_commands: blockingCommands,
    background_uploading_count: backgroundUploadingCount,
  };
}

export async function pollCaptureSessionEvents(
  db: DB,
  actor: Actor,
  sessionId: string,
  afterSeq = 0,
  afterControlSeq = 0,
  afterSignalSeq = 0,
) {
  await requireStaffPermission(db, actor, "capture_channel.read");
  const session = (await db.query<any>(`select * from capture_control_sessions where id = $1`, [sessionId])).rows[0];
  guard(session, "NOT_FOUND", `Capture session '${sessionId}' not found.`, 404);
  await assertWarehouseAccess(db, actor, session.warehouse_id);

  const commandEvents = (
    await db.query(
      `select * from capture_command_events where session_id = $1 and seq > $2 order by seq asc limit 200`,
      [sessionId, afterSeq],
    )
  ).rows;
  const webrtcSignals = (
    await db.query(
      `select * from capture_webrtc_signals where session_id = $1 and seq > $2 and expires_at > now() order by seq asc limit 100`,
      [sessionId, afterSignalSeq],
    )
  ).rows;
  const cameraControlEvents = (
    await db.query(
      `select * from capture_camera_control_events where session_id = $1 and seq > $2 order by seq asc limit 100`,
      [sessionId, afterControlSeq],
    )
  ).rows;
  const activeCommands = (
    await db.query(
      `select * from capture_commands
       where device_id = $1 and command_status in ('issued', 'acknowledged') and (expires_at is null or expires_at > now())
         and control_lease_id = $2 and device_auth_generation = $3
       order by server_issued_at asc`,
      [session.device_id, session.control_lease_id, session.device_auth_generation],
    )
  ).rows;

  const pendingGalleryImports = (
    await db.query(
      `select g.*, c.checkpoint_code, c.evidence_purpose, c.inspection_task_id
       from capture_gallery_import_requests g
       left join capture_commands c on c.id = g.command_id
       where g.device_id = $1
         and g.request_status in ('requested', 'picker_opened', 'selected')
         and g.expires_at > now()
       order by g.created_at asc`,
      [session.device_id],
    )
  ).rows;

  return {
    session,
    command_events: commandEvents,
    webrtc_signals: webrtcSignals,
    camera_control_events: cameraControlEvents,
    active_commands: activeCommands,
    pending_gallery_imports: pendingGalleryImports,
    max_seq: Math.max(afterSeq, ...commandEvents.map((e: any) => Number(e.seq))),
    max_signal_seq: Math.max(afterSignalSeq, ...webrtcSignals.map((s: any) => Number(s.seq))),
    max_control_seq: Math.max(
      afterControlSeq,
      ...cameraControlEvents.map((c: any) => Number(c.seq)),
    ),
  };
}

export async function upsertTurnRelayConfig(
  db: DB,
  actor: Actor,
  rawInput: z.infer<typeof upsertTurnConfigSchema>,
  sessionHash: string,
) {
  await requireStaffPermission(db, actor, "capture_channel.configure");
  await requireStaffMfa(db, actor, sessionHash, 15);
  const input = upsertTurnConfigSchema.parse(rawInput);

  if (input.warehouse_id === "*") {
    const scoped = await resolveScopedWarehouses(db, actor);
    guard(
      actor.roles.includes("super_admin") && scoped === null,
      "WAREHOUSE_SCOPE_DENIED",
      "Global ('*') TURN relay configuration requires unrestricted super_admin scope.",
      403,
    );
  } else {
    await assertWarehouseAccess(db, actor, input.warehouse_id);
    const wh = (await db.query<{ id: string }>(`select id from warehouses where id = $1`, [input.warehouse_id])).rows[0];
    guard(wh, "NOT_FOUND", `Warehouse '${input.warehouse_id}' not found.`, 404);
  }

  const encrypted = encryptSecret(input.shared_secret);
  const row = await one(
    db,
    `insert into capture_turn_relay_configs (
       id, warehouse_id, turn_urls, stun_urls, realm, shared_secret_enc,
       credential_ttl_seconds, max_concurrent_relays, enabled, updated_by, updated_at
     ) values ($1,$2,$3::text[],$4::text[],$5,$6,$7,$8,$9,$10,now())
     on conflict (warehouse_id) do update set
       turn_urls = excluded.turn_urls,
       stun_urls = excluded.stun_urls,
       realm = excluded.realm,
       shared_secret_enc = excluded.shared_secret_enc,
       credential_ttl_seconds = excluded.credential_ttl_seconds,
       max_concurrent_relays = excluded.max_concurrent_relays,
       enabled = excluded.enabled,
       updated_by = excluded.updated_by,
       updated_at = now()
     returning id, warehouse_id, turn_urls, stun_urls, realm, credential_ttl_seconds, max_concurrent_relays, enabled, updated_at`,
    [
      uuid(),
      input.warehouse_id,
      input.turn_urls,
      input.stun_urls,
      input.realm,
      encrypted,
      input.credential_ttl_seconds,
      input.max_concurrent_relays,
      input.enabled,
      actor.id,
    ],
  );
  await audit(db, actor, "capture_turn_config_updated", "capture_turn_relay_configs", row.id as string, {
    warehouse_id: input.warehouse_id,
    enabled: input.enabled,
    credential_ttl_seconds: input.credential_ttl_seconds,
  });
  return { ...row, has_secret: true };
}

export async function getTurnRelayConfigSummary(db: DB, actor: Actor, warehouseId?: string) {
  await requireStaffPermission(db, actor, "capture_channel.read");
  if (warehouseId && warehouseId !== "*") {
    await assertWarehouseAccess(db, actor, warehouseId);
  }
  const scoped = await resolveScopedWarehouses(db, actor);
  const rows = (
    await db.query(
      `select id, warehouse_id, turn_urls, stun_urls, realm, credential_ttl_seconds, max_concurrent_relays, enabled, updated_at,
              (shared_secret_enc is not null) as has_secret
       from capture_turn_relay_configs
       where ($1::text is null or warehouse_id in ($1, '*'))
         and ($2::text[] is null or warehouse_id = '*' or warehouse_id = any($2::text[]))
       order by (warehouse_id = '*') asc, updated_at desc`,
      [warehouseId ?? null, scoped],
    )
  ).rows;
  return { configs: rows };
}

export async function issueEphemeralRtcCredentials(db: DB, actor: Actor, sessionId: string) {
  await requireStaffPermission(db, actor, "capture_channel.control");
  const session = await assertSessionLiveAndAuthorized(db, actor, sessionId, { requireControlLeaseOwner: true });

  const cfg = (
    await db.query<{
      turn_urls: string[];
      stun_urls: string[];
      realm: string;
      shared_secret_enc: Buffer;
      credential_ttl_seconds: number;
      max_concurrent_relays: number;
    }>(
      `select turn_urls, stun_urls, realm, shared_secret_enc, credential_ttl_seconds, max_concurrent_relays
       from capture_turn_relay_configs
       where enabled = true and warehouse_id in ($1, '*')
       order by (warehouse_id = '*') asc
       limit 1`,
      [session.warehouse_id],
    )
  ).rows[0];

  if (!cfg) {
    return {
      session_id: session.id,
      relay_configured: false,
      warning: "TURN_RELAY_NOT_CONFIGURED_LAN_ONLY",
      ice_servers: [],
      ttl_seconds: 0,
    };
  }

  const ttl = Math.min(cfg.credential_ttl_seconds, 300);
  const expiryUnix = Math.floor(Date.now() / 1000) + ttl;
  const username = `${expiryUnix}:${session.id}`;
  const secret = decryptSecret(cfg.shared_secret_enc);
  const credential = createHmac("sha1", secret).update(username).digest("base64");

  const iceServers: Array<{ urls: string[]; username?: string; credential?: string }> = [];
  if (cfg.stun_urls.length > 0) {
    iceServers.push({ urls: cfg.stun_urls });
  }
  iceServers.push({
    urls: cfg.turn_urls,
    username,
    credential,
  });

  return {
    session_id: session.id,
    relay_configured: true,
    warning: null,
    realm: cfg.realm,
    ttl_seconds: ttl,
    expires_at: new Date(expiryUnix * 1000).toISOString(),
    ice_servers: iceServers,
  };
}

export async function postWebRtcSignal(
  db: DB,
  actor: Actor,
  sessionId: string,
  rawInput: z.infer<typeof postWebRtcSignalSchema>,
) {
  await requireStaffPermission(db, actor, "capture_channel.control");
  const input = postWebRtcSignalSchema.parse(rawInput);
  await assertSessionLiveAndAuthorized(db, actor, sessionId, { requireControlLeaseOwner: true });

  return one(
    db,
    `insert into capture_webrtc_signals (id, session_id, sender_side, sender_user_id, signal_type, payload_json)
     values ($1,$2,$3,$4,$5,$6::jsonb)
     returning *`,
    [uuid(), sessionId, input.sender_side, actor.id, input.signal_type, JSON.stringify(input.payload)],
  );
}

export async function getBrowserCaptureSession(db: DB, actor: Actor, deviceId: string, challengeId?: string, includeMeta = false) {
  await requireStaffPermission(db, actor, "capture_channel.control");
  const result = await db.query<{
    id: string;
    camera_role: string;
    workstation_id: string;
    warehouse_id: string;
    device_code: string;
    station_code: string;
    warehouse_code: string;
  }>(
    `select s.id, s.camera_role, s.workstation_id, s.warehouse_id,
            d.device_code, w.station_code, wh.warehouse_code
     from capture_control_sessions s
     join device_control_leases l on l.id = s.control_lease_id
     join warehouse_devices d on d.id = s.device_id
     join workstations w on w.id = s.workstation_id
     join warehouses wh on wh.id = s.warehouse_id
     where s.device_id = $1 and s.operator_user_id = $2 and s.session_status in ('active', 'reconnecting')
       and l.status = 'active' and l.holder_user_id = $2 and l.expires_at > now()
       and ($3::uuid is null or exists (
         select 1 from capture_pairing_challenges c
         where c.id = $3 and c.status = 'confirmed' and c.claimed_by = $2 and c.claimed_device_id = $1
           and c.workstation_id = s.workstation_id and c.camera_role = s.camera_role and s.created_at >= c.claimed_at
       ))
     order by s.created_at desc limit 1`, [deviceId, actor.id, challengeId ?? null]);
  const current = result.rows[0];
  if (!current) return { session_id: null };
  await assertSessionLiveAndAuthorized(db, actor, current.id);
  if (!includeMeta) return { session_id: current.id };
  return {
    session_id: current.id,
    camera_role: current.camera_role,
    device_code: current.device_code,
    workstation_id: current.workstation_id,
    workstation_code: current.station_code,
    warehouse_id: current.warehouse_id,
    warehouse_code: current.warehouse_code,
  };
}

export async function listBrowserCaptureDevices(db: DB, actor: Actor) {
  await requireStaffPermission(db, actor, "capture_channel.control");
  const scoped = await resolveScopedWarehouses(db, actor);
  const result = await db.query(
    `select d.id, d.device_code, w.warehouse_code,
            ap.id as pairing_id, ap.camera_role as paired_camera_role, ws.station_code as paired_station_code
     from warehouse_devices d
     join warehouses w on w.id = d.warehouse_id
     left join lateral (
       select p.id, p.camera_role, p.workstation_id
       from capture_device_pairings p
       where p.device_id = d.id
         and p.status = 'active'
         and p.device_auth_generation = d.auth_generation
       order by p.last_connected_at desc nulls last, p.created_at desc
       limit 1
     ) ap on true
     left join workstations ws on ws.id = ap.workstation_id
     where d.approval_status = 'approved' and d.device_role = 'camera' and w.status = 'active'
       and ($1::uuid[] is null or d.warehouse_id = any($1::uuid[]))
     order by d.device_code limit 100`, [scoped]);
  return { devices: result.rows };
}

export async function listBrowserRtcSignals(db: DB, actor: Actor, sessionId: string, after: number,
  sender: z.infer<typeof postWebRtcSignalSchema>["sender_side"]) {
  await requireStaffPermission(db, actor, "capture_channel.control");
  await assertSessionLiveAndAuthorized(db, actor, sessionId);
  const result = await db.query(
    `select seq, signal_type, payload_json from capture_webrtc_signals
     where session_id = $1 and sender_side = $2 and seq > $3 and expires_at > now()
     order by seq limit 100`, [sessionId, sender, after]);
  return { signals: result.rows };
}

type BrowserCaptureKind = "photo" | "video" | "both";

export async function nextBrowserPhoto(db: DB, actor: Actor, sessionId: string, kind: BrowserCaptureKind = "photo") {
  await requireStaffPermission(db, actor, "capture_channel.control");
  const session = await assertSessionLiveAndAuthorized(db, actor, sessionId);
  const rows = (await db.query<{ id: string }>(
    `select id from capture_commands where device_id = $1 and control_lease_id = $2
      and device_auth_generation = $3 and command_status = 'issued'
      and ((capture_mode='photo' and $4 in ('photo','both')) or
        (capture_mode='video' and $4 in ('video','both') and capture_params @> '{"browser_video":true}'::jsonb))
      and (expires_at is null or expires_at > now()) order by server_issued_at, id limit 1`,
    [session.device_id, session.control_lease_id, session.device_auth_generation,kind])).rows;
  return { command_id: rows[0]?.id ?? null };
}

export async function claimBrowserPhoto(db: DB, actor: Actor, sessionId: string, commandId: string, kind: BrowserCaptureKind = "photo") {
  await requireStaffPermission(db, actor, "capture_channel.control");
  const session = await assertSessionLiveAndAuthorized(db, actor, sessionId);
  const result = await db.query<{ id: string; source_type: string; evidence_purpose: string; capture_params: unknown }>(
    `select id, source_type, evidence_purpose, capture_mode, capture_params,
        frozen_business_snapshot->'commercial_video' commercial_video
      from capture_commands where id = $1 and device_id = $2 and control_lease_id = $3 and device_auth_generation = $4
        and ((capture_mode='photo' and $5 in ('photo','both')) or
          (capture_mode='video' and $5 in ('video','both') and capture_params @> '{"browser_video":true}'::jsonb))
        and command_status = 'issued' and (expires_at is null or expires_at > now())
      for update`, [commandId, session.device_id, session.control_lease_id, session.device_auth_generation,kind]);
  const command = result.rows[0];
  guard(command, "RECORD_CONFLICT", "This capture command is no longer available.", 409);
  await recordCaptureCommandEvent(db, actor, commandId, { session_id: sessionId, event_type: "delivered", details: {} });
  return { ...command, device_id: session.device_id };
}

export async function browserRecordingStatus(db: DB, actor: Actor, sessionId: string, commandId: string) {
  await requireStaffPermission(db,actor,"capture_channel.control");
  const session = await assertSessionLiveAndAuthorized(db,actor,sessionId);
  return one<{ stop_requested: boolean; cancelled: boolean }>(db,`select
      exists(select 1 from capture_command_events e where e.command_id=c.id and e.event_type='recording_stop_requested') stop_requested,
      (c.command_status in ('cancelled','failed','expired') or c.expires_at<=now()) cancelled
    from capture_commands c where c.id=$1 and c.device_id=$2 and c.control_lease_id=$3 and c.device_auth_generation=$4
      and c.capture_mode='video' and c.capture_params @> '{"browser_video":true}'::jsonb`,
  [commandId,session.device_id,session.control_lease_id,session.device_auth_generation]);
}

export async function registerLocalPersistedCapture(
  db: DB,
  actor: Actor,
  rawInput: z.infer<typeof registerLocalQueueItemSchema>,
) {
  await requireStaffPermission(db, actor, "capture_channel.control");
  await lockActiveDeviceOperator(db,actor);
  const input = registerLocalQueueItemSchema.parse(rawInput);

  if (input.local_storage_backend.toLowerCase().includes("localstorage") || input.local_storage_backend.toLowerCase() === "none") {
    guard(false, "CAPTURE_LOCALSTORAGE_FORBIDDEN", "localStorage cannot hold captured originals; require OPFS, IndexedDB, or native sandbox.", 422);
  }
  guard(
    (VALID_PERSISTENCE_BACKENDS as readonly string[]).includes(input.local_storage_backend),
    "CAPTURE_LOCALSTORAGE_FORBIDDEN",
    `Unsupported persistence backend '${input.local_storage_backend}'.`,
    422,
  );
  if (input.capture_source_kind.toLowerCase().includes("canvas")) {
    guard(false, "CAPTURE_CANVAS_FALLBACK_FORBIDDEN", "Canvas preview screenshots cannot enter the original evidence upload queue.", 422);
  }
  guard(
    ["sensor_still_image_capture", "sensor_still_native", "sensor_video_recording", "authorized_gallery_import"].includes(
      input.capture_source_kind,
    ),
    "CAPTURE_CANVAS_FALLBACK_FORBIDDEN",
    `Unsupported capture source kind '${input.capture_source_kind}'.`,
    422,
  );

  const sess = await assertSessionLiveAndAuthorized(db, actor, input.session_id, { requireControlLeaseOwner: true });
  const lowStorage = input.storage_free_bytes !== null && input.storage_free_bytes !== undefined && input.storage_free_bytes < MIN_DEVICE_FREE_BYTES;
  if (lowStorage) {
    // Persist storage_low warning cleanly via autocommit pool before 422 rollback (P1-6)
    await pool.query(
      `update capture_control_sessions set upload_channel_state = 'storage_low', device_storage_free_bytes = $2, updated_at = now() where id = $1`,
      [sess.id, input.storage_free_bytes],
    );
    guard(
      false,
      "DEVICE_STORAGE_LOW",
      `Device free storage (${input.storage_free_bytes} bytes) is below safe threshold (${MIN_DEVICE_FREE_BYTES} bytes); upload/free space before new capture.`,
      422,
    );
  }

  if (input.command_id) {
    const cmd = (
      await db.query<{ id: string; device_id: string | null }>(
        `select id, device_id from capture_commands where id = $1`,
        [input.command_id],
      )
    ).rows[0];
    guard(cmd, "NOT_FOUND", `Capture command '${input.command_id}' not found.`, 404);
    if (cmd.device_id) {
      guard(cmd.device_id === sess.device_id, "WAREHOUSE_LOCATION_MISMATCH", "Command targets a different device.", 422);
    }
  }

  // Idempotent registration on capture_key WITH conflict guard (P1-6)
  const existing = (
    await db.query<{
      id: string;
      device_id: string;
      expected_sha256: string;
      file_size_bytes: string;
      local_storage_backend: string;
    }>(`select * from capture_local_upload_queue_items where capture_key = $1`, [input.capture_key])
  ).rows[0];
  if (existing) {
    guard(
      existing.device_id === sess.device_id &&
        existing.expected_sha256 === input.expected_sha256 &&
        Number(existing.file_size_bytes) === input.file_size_bytes &&
        existing.local_storage_backend === input.local_storage_backend,
      "RECORD_CONFLICT",
      "Capture key already exists in queue with a different device, checksum, size, or persistence backend.",
      409,
    );
    return { replayed: true, item: existing };
  }

  const itemId = uuid();
  const item = await one(
    db,
    `insert into capture_local_upload_queue_items (
       id, capture_key, command_id, session_id, device_id, warehouse_id, device_auth_generation,
       local_storage_backend, capture_source_kind, file_kind, mime_type, file_size_bytes, expected_sha256,
       pixel_width, pixel_height, duration_ms, chunk_count, storage_free_bytes, low_storage_warning, created_by
     ) values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20) returning *`,
    [
      itemId,
      input.capture_key,
      input.command_id ?? null,
      sess.id,
      sess.device_id,
      sess.warehouse_id,
      sess.device_auth_generation,
      input.local_storage_backend,
      input.capture_source_kind,
      input.file_kind,
      input.mime_type,
      input.file_size_bytes,
      input.expected_sha256,
      input.pixel_width ?? null,
      input.pixel_height ?? null,
      input.duration_ms ?? null,
      input.chunk_count,
      input.storage_free_bytes ?? null,
      false,
      actor.id,
    ],
  );

  if (input.command_id) {
    await db.query(
      `insert into capture_command_events (command_id, session_id, device_id, event_type, device_event_at, actor_user_id, details_json)
       values ($1,$2,$3,'local_persisted',$4,$5,$6::jsonb)`,
      [
        input.command_id,
        sess.id,
        sess.device_id,
        input.device_event_at ?? null,
        actor.id,
        JSON.stringify({ queue_item_id: itemId, backend: input.local_storage_backend }),
      ],
    );
    await db.query(
      `update capture_commands set command_status = 'captured' where id = $1 and command_status in ('issued', 'acknowledged')`,
      [input.command_id],
    );
  }

  return { replayed: false, item };
}

export async function updateLocalUploadProgress(
  db: DB,
  actor: Actor,
  queueItemId: string,
  rawInput: z.infer<typeof updateLocalUploadProgressSchema>,
) {
  await requireStaffPermission(db, actor, "capture_channel.control");
  const input = updateLocalUploadProgressSchema.parse(rawInput);

  const cur = (
    await db.query<{
      id: string;
      device_id: string;
      warehouse_id: string;
      created_by: string;
      chunk_count: number;
      file_size_bytes: string;
      queue_state: string;
    }>(
      `select id, device_id, warehouse_id, created_by, chunk_count, file_size_bytes, queue_state
       from capture_local_upload_queue_items where id = $1 for update`,
      [queueItemId],
    )
  ).rows[0];
  guard(cur, "NOT_FOUND", `Queue item '${queueItemId}' not found.`, 404);
  await assertQueueItemAccess(db, actor, cur);
  guard(
    input.uploaded_chunks <= cur.chunk_count && BigInt(input.bytes_uploaded) <= BigInt(cur.file_size_bytes),
    "INVALID_REQUEST",
    "Uploaded progress exceeds declared chunk_count or file_size_bytes.",
    422,
  );
  guard(
    !["ready_verified", "cleanup_eligible", "cleaned_on_device"].includes(cur.queue_state),
    "RECORD_CONFLICT",
    `Queue item is already verified/cleaned (${cur.queue_state}).`,
    409,
  );

  return one(
    db,
    `update capture_local_upload_queue_items
     set uploaded_chunks = $2,
         bytes_uploaded = $3,
         queue_state = $4,
         retry_count = retry_count + case when $4 = 'upload_failed' then 1 else 0 end,
         last_error_code = $5,
         last_error_message = $6,
         updated_at = now()
     where id = $1 returning *`,
    [
      queueItemId,
      input.uploaded_chunks,
      input.bytes_uploaded,
      input.queue_state,
      input.last_error_code ?? null,
      input.last_error_message ?? null,
    ],
  );
}

export async function linkAndVerifyQueueItemEvidence(
  db: DB,
  actor: Actor,
  queueItemId: string,
  rawInput: z.infer<typeof verifyQueueEvidenceSchema>,
) {
  await requireStaffPermission(db, actor, "capture_channel.control");
  const input = verifyQueueEvidenceSchema.parse(rawInput);

  const item = (
    await db.query<{
      id: string;
      capture_key: string;
      command_id: string | null;
      session_id: string | null;
      device_id: string;
      warehouse_id: string;
      created_by: string;
      expected_sha256: string;
      queue_state: string;
    }>(`select * from capture_local_upload_queue_items where id = $1 for update`, [queueItemId])
  ).rows[0];
  guard(item, "NOT_FOUND", `Queue item '${queueItemId}' not found.`, 404);
  await assertQueueItemAccess(db, actor, item);
  guard(
    !["ready_verified", "cleanup_eligible", "cleaned_on_device", "quarantined"].includes(item.queue_state),
    "RECORD_CONFLICT",
    `Queue item cannot be re-verified after reaching '${item.queue_state}'.`,
    409,
  );

  const ev = (
    await db.query<{
      id: string;
      capture_key: string;
      command_id: string | null;
      device_id: string | null;
      warehouse_id: string | null;
      processing_state: string;
      original_ready: boolean;
      original_sha256: string;
      storage_status: string | null;
      verified_sha256: string | null;
    }>(
      `select m.id, m.capture_key, m.command_id, m.device_id, m.warehouse_id, m.processing_state, m.original_ready, m.original_sha256,
              s.status as storage_status, s.verified_sha256
       from media_evidence_records m
       left join storage_objects s on s.id = m.original_object_id
       where m.id = $1`,
      [input.evidence_id],
    )
  ).rows[0];
  guard(ev, "NOT_FOUND", `Media evidence '${input.evidence_id}' not found.`, 404);
  if (item.command_id && ev.command_id) {
    guard(ev.command_id === item.command_id, "CAPTURE_PROBE_ISOLATION_VIOLATION", "Evidence belongs to a different capture command.", 422);
  }
  guard(
    ev.capture_key === item.capture_key &&
      (!ev.device_id || ev.device_id === item.device_id) &&
      (!ev.warehouse_id || ev.warehouse_id === item.warehouse_id),
    "CAPTURE_PROBE_ISOLATION_VIOLATION",
    "Evidence capture_key, device_id, or warehouse_id does not match the queued local capture.",
    422,
  );
  guard(
    ev.original_sha256.toLowerCase() === item.expected_sha256.toLowerCase(),
    "CHECKSUM_MISMATCH",
    "Evidence original SHA-256 does not match queued capture SHA-256.",
    422,
  );

  const nextState =
    ev.processing_state === "quarantined"
      ? "quarantined"
      : ev.processing_state === "ready" &&
          ev.original_ready &&
          ev.storage_status === "ready" &&
          ev.verified_sha256?.toLowerCase() === item.expected_sha256.toLowerCase()
        ? "ready_verified"
        : "server_verifying";

  const updated = await one(
    db,
    `update capture_local_upload_queue_items
     set evidence_id = $2, queue_state = $3, updated_at = now()
     where id = $1 returning *`,
    [item.id, ev.id, nextState],
  );
  if (item.command_id && (nextState === "ready_verified" || nextState === "quarantined")) {
    await db.query(
      `insert into capture_command_events (command_id, session_id, device_id, event_type, actor_user_id, details_json)
       values ($1,$2,$3,$4,$5,$6::jsonb)`,
      [
        item.command_id,
        item.session_id,
        item.device_id,
        nextState === "ready_verified" ? "ready" : "quarantined",
        actor.id,
        JSON.stringify({ evidence_id: ev.id }),
      ],
    );
  }
  return updated;
}

export async function authorizeLocalDeviceCleanup(db: DB, actor: Actor, queueItemId: string) {
  await requireStaffPermission(db, actor, "capture_channel.control");
  const item = (
    await db.query<{
      id: string;
      device_id: string;
      warehouse_id: string;
      created_by: string;
      expected_sha256: string;
      evidence_id: string | null;
      queue_state: string;
    }>(
      `select id, device_id, warehouse_id, created_by, expected_sha256, evidence_id, queue_state
       from capture_local_upload_queue_items where id = $1 for update`,
      [queueItemId],
    )
  ).rows[0];
  guard(item, "NOT_FOUND", `Queue item '${queueItemId}' not found.`, 404);
  await assertQueueItemAccess(db, actor, item);
  guard(item.queue_state !== "cleaned_on_device", "RECORD_CONFLICT", "Queue item is already cleaned on device.", 409);
  guard(item.evidence_id, "CLEANUP_NOT_VERIFIED", "Device local copy cannot be cleaned before server evidence verification.", 409);

  const ev = (
    await db.query<{
      processing_state: string;
      original_ready: boolean;
      storage_status: string | null;
      verified_sha256: string | null;
    }>(
      `select m.processing_state, m.original_ready, s.status as storage_status, s.verified_sha256
       from media_evidence_records m
       left join storage_objects s on s.id = m.original_object_id
       where m.id = $1`,
      [item.evidence_id],
    )
  ).rows[0];

  guard(
    ev &&
      ev.processing_state === "ready" &&
      ev.original_ready &&
      ev.storage_status === "ready" &&
      ev.verified_sha256?.toLowerCase() === item.expected_sha256.toLowerCase(),
    "CLEANUP_NOT_VERIFIED",
    "Server storage object and SHA-256 verification are incomplete; local device original must remain preserved.",
    409,
  );

  return one(
    db,
    `update capture_local_upload_queue_items
     set queue_state = 'cleanup_eligible', cleanup_authorized_at = coalesce(cleanup_authorized_at, now()), updated_at = now()
     where id = $1 returning *`,
    [item.id],
  );
}

export async function markLocalDeviceCleaned(db: DB, actor: Actor, queueItemId: string) {
  await requireStaffPermission(db, actor, "capture_channel.control");
  const item = (
    await db.query<{
      id: string;
      device_id: string;
      warehouse_id: string;
      created_by: string;
      queue_state: string;
      cleanup_authorized_at: Date | null;
    }>(
      `select id, device_id, warehouse_id, created_by, queue_state, cleanup_authorized_at
       from capture_local_upload_queue_items where id = $1 for update`,
      [queueItemId],
    )
  ).rows[0];
  guard(item, "NOT_FOUND", `Queue item '${queueItemId}' not found.`, 404);
  await assertQueueItemAccess(db, actor, item);
  guard(
    item.queue_state === "cleanup_eligible" && item.cleanup_authorized_at,
    "CLEANUP_NOT_VERIFIED",
    "Local copy cleanup requires prior CLEANUP_ELIGIBLE server authorization.",
    409,
  );
  return one(
    db,
    `update capture_local_upload_queue_items
     set queue_state = 'cleaned_on_device', cleaned_at = now(), updated_at = now()
     where id = $1 returning *`,
    [item.id],
  );
}

export async function createNativeCaptureRelease(
  db: DB,
  actor: Actor,
  rawInput: z.infer<typeof createNativeReleaseSchema>,
  sessionHash: string,
) {
  await requireStaffPermission(db, actor, "capture_channel.configure");
  await requireStaffMfa(db, actor, sessionHash, 15);
  const input = createNativeReleaseSchema.parse(rawInput);

  guard(
    input.privacy_permissions.camera_only &&
      input.privacy_permissions.no_full_photo_library &&
      input.privacy_permissions.no_location_contacts,
    "NATIVE_PRIVACY_SCOPE_VIOLATION",
    "Lightweight native Capture must restrict permissions to camera (and opt-in mic only), barring full photo library, contacts, or location access.",
    422,
  );

  if (input.package_object_id) {
    const pkgObj = (
      await db.query<{ id: string; status: string }>(`select id, status from storage_objects where id = $1`, [
        input.package_object_id,
      ])
    ).rows[0];
    guard(pkgObj, "NOT_FOUND", `Native package object '${input.package_object_id}' not found.`, 404);
    guard(pkgObj.status === "ready", "INVALID_REQUEST", `Native package object must be ready (status=${pkgObj.status}).`, 422);
  }

  const hasSignature = Boolean(input.signature_fingerprint && input.signature_fingerprint.trim().length >= 16 && input.signing_cert_subject);
  const row = await one(
    db,
    `insert into capture_native_releases (
       id, platform, version_semver, build_number, min_os_version, bundle_sha256,
       signature_fingerprint, signing_cert_subject, distribution_channel, package_object_id,
       privacy_permissions_json, release_status, release_notes, created_by
     ) values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11::jsonb,$12,$13,$14) returning *`,
    [
      uuid(),
      input.platform,
      input.version_semver,
      input.build_number,
      input.min_os_version,
      input.bundle_sha256,
      input.signature_fingerprint ?? null,
      input.signing_cert_subject ?? null,
      input.distribution_channel,
      input.package_object_id ?? null,
      JSON.stringify(input.privacy_permissions),
      hasSignature ? "verified_signed" : "draft",
      input.release_notes,
      actor.id,
    ],
  );
  await audit(db, actor, "capture_native_release_created", "capture_native_releases", row.id as string, {
    platform: input.platform,
    version_semver: input.version_semver,
    build_number: input.build_number,
    signed: hasSignature,
  });
  return row;
}

export async function activateNativeCaptureRelease(db: DB, actor: Actor, releaseId: string, sessionHash: string) {
  await requireStaffPermission(db, actor, "capture_channel.release_approve");
  await requireStaffMfa(db, actor, sessionHash, 15);
  await lock(db, "capture:native:release");

  const rel = (await db.query<any>(`select * from capture_native_releases where id = $1 for update`, [releaseId])).rows[0];
  guard(rel, "NOT_FOUND", `Native Capture release '${releaseId}' not found.`, 404);
  guard(rel.release_status !== "revoked", "RECORD_CONFLICT", "Revoked native release cannot be reactivated.", 409);
  guard(
    rel.signature_fingerprint && rel.signature_fingerprint.trim().length >= 16 && rel.signing_cert_subject,
    "NATIVE_RELEASE_UNSIGNED",
    "Unsigned native builds cannot be activated for warehouse distribution.",
    422,
  );
  guard(rel.created_by !== actor.id, "SOD_VIOLATION", "Native Capture release approval requires dual-control SoD distinct from creator.", 403);

  await db.query(
    `update capture_native_releases
     set release_status = 'verified_signed', updated_at = now()
     where platform = $1 and release_status = 'active' and id <> $2`,
    [rel.platform, rel.id],
  );
  const activated = await one(
    db,
    `update capture_native_releases
     set release_status = 'active', approved_by = $2, activated_at = coalesce(activated_at, now()), updated_at = now()
     where id = $1 returning *`,
    [rel.id, actor.id],
  );
  await audit(db, actor, "capture_native_release_activated", "capture_native_releases", rel.id, {
    platform: rel.platform,
    version_semver: rel.version_semver,
  });
  return activated;
}

export async function rollbackNativeCaptureRelease(
  db: DB,
  actor: Actor,
  releaseId: string,
  rawInput: z.infer<typeof rollbackNativeReleaseSchema>,
  sessionHash: string,
) {
  await requireStaffPermission(db, actor, "capture_channel.release_approve");
  await requireStaffMfa(db, actor, sessionHash, 15);
  await lock(db, "capture:native:release");
  const input = rollbackNativeReleaseSchema.parse(rawInput);

  const cur = (await db.query<any>(`select * from capture_native_releases where id = $1 for update`, [releaseId])).rows[0];
  guard(cur, "NOT_FOUND", `Active native release '${releaseId}' not found.`, 404);
  guard(cur.release_status === "active", "RECORD_CONFLICT", `Only active releases can be rolled back (status=${cur.release_status}).`, 409);

  const target = (await db.query<any>(`select * from capture_native_releases where id = $1 for update`, [input.target_release_id])).rows[0];
  guard(target, "NOT_FOUND", `Rollback target '${input.target_release_id}' not found.`, 404);
  guard(cur.id !== target.id, "INVALID_REQUEST", "Rollback target must differ from the active release.", 422);
  guard(target.platform === cur.platform, "CAPTURE_TRACK_RUN_MISMATCH", "Rollback target belongs to a different mobile platform.", 422);
  guard(
    target.signature_fingerprint &&
      target.signature_fingerprint.trim().length >= 16 &&
      target.signing_cert_subject &&
      target.release_status !== "revoked",
    "NATIVE_RELEASE_UNSIGNED",
    "Rollback target must remain cleanly signed and unrevoked.",
    422,
  );
  guard(target.created_by !== actor.id, "SOD_VIOLATION", "Rollback activation requires SoD distinct from target release creator.", 403);

  await db.query(
    `update capture_native_releases
     set release_status = 'verified_signed', updated_at = now()
     where platform = $1 and release_status = 'active' and id not in ($2, $3)`,
    [cur.platform, cur.id, target.id],
  );
  await db.query(
    `update capture_native_releases
     set release_status = 'rolled_back', rollback_to_release_id = $2, rolled_back_at = now(), updated_at = now()
     where id = $1`,
    [cur.id, target.id],
  );
  const restored = await one(
    db,
    `update capture_native_releases
     set release_status = 'active', approved_by = $2, activated_at = now(), updated_at = now()
     where id = $1 returning *`,
    [target.id, actor.id],
  );
  await audit(db, actor, "capture_native_release_rolled_back", "capture_native_releases", cur.id, {
    platform: cur.platform,
    restored_release_id: target.id,
    reason: input.reason,
  });
  return { rolled_back_release_id: cur.id, active_release: restored };
}

export async function getWirelessCaptureChannelOverview(db: DB, actor: Actor, warehouseId?: string) {
  await requireStaffPermission(db, actor, "capture_channel.read");
  if (warehouseId) {
    await assertWarehouseAccess(db, actor, warehouseId);
  }
  const scoped = await resolveScopedWarehouses(db, actor);

  const pairings = (
    await db.query(
      `select p.*, d.device_code, d.approval_status, d.online_status, w.station_code
       from capture_device_pairings p
       join warehouse_devices d on d.id = p.device_id
       join workstations w on w.id = p.workstation_id
       where ($1::uuid is null or p.warehouse_id = $1)
         and ($2::uuid[] is null or p.warehouse_id = any($2::uuid[]))
       order by p.created_at desc limit 50`,
      [warehouseId ?? null, scoped],
    )
  ).rows;
  const sessions = (
    await db.query(
      `select s.*, d.device_code, u.display_name as operator_name
       from capture_control_sessions s
       join warehouse_devices d on d.id = s.device_id
       join users u on u.id = s.operator_user_id
       where ($1::uuid is null or s.warehouse_id = $1)
         and ($2::uuid[] is null or s.warehouse_id = any($2::uuid[]))
       order by s.updated_at desc limit 50`,
      [warehouseId ?? null, scoped],
    )
  ).rows;
  const queueItems = (
    await db.query(
      `select q.*, d.device_code
       from capture_local_upload_queue_items q
       join warehouse_devices d on d.id = q.device_id
       where ($1::uuid is null or q.warehouse_id = $1)
         and ($2::uuid[] is null or q.warehouse_id = any($2::uuid[]))
       order by q.created_at desc limit 100`,
      [warehouseId ?? null, scoped],
    )
  ).rows;
  const turnConfigs = (await getTurnRelayConfigSummary(db, actor, warehouseId)).configs;
  const nativeReleases = (
    await db.query(`select * from capture_native_releases order by platform asc, build_number desc limit 30`)
  ).rows;

  return {
    pairings,
    sessions,
    local_upload_queue: queueItems,
    turn_configs: turnConfigs,
    native_releases: nativeReleases,
  };
}
