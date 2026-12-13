import { createHmac, randomBytes } from "node:crypto";
import { z } from "zod";
import type { DB } from "../db";
import { audit, event, guard, hash, lock, numericCode, one, role, shanghaiYYMMDD, uuid, type Actor } from "./common";
import { passwordHash, requireStaffMfa } from "./auth";
import { assertLastOwnerPreserved, STAFF_ROLES, type StaffRole } from "./authz-contract";
import { seal, unseal } from "./crypto";
import { computeEffectiveStaffPermissions } from "./rbac-admin";
import { batchAssignStaffTickets } from "./support-center";
import { inspectionWarehouseJoin } from "./inspection-queue";
import { initiateTaskHandover } from "./scheduling-dispatch";
import { getStaffCustodyHolds } from "./staff-custody-holds";
import { qaReturnHold } from "./qa-return-status";
import { staffInvitationToken } from "./staff-invitation-link";
import { emitActiveSuperAdminEvent, emitCommunicationEvent } from "./communications";

export const staffInviteSchema = z.object({
  display_name: z.string().trim().min(2).max(120),
  work_email: z.email().max(254).transform((v) => v.toLowerCase()),
  roles: z.array(z.enum(STAFF_ROLES)).min(1).max(8),
  allowed_warehouse_ids: z.array(z.string().trim().min(1).max(80)).max(20).default([]),
  default_warehouse_id: z.string().trim().min(1).max(80).nullable().optional(),
  locale: z.enum(["en-US", "zh-CN"]).default("zh-CN"),
  expiry_hours: z.number().int().min(1).max(168).default(72),
});

export const staffAcceptInviteSchema = z.object({
  token: z.string().trim().min(16).max(256),
  password: z.string().min(12).max(128).refine((v) => /[a-z]/.test(v) && /[A-Z]/.test(v) && /\d/.test(v), {
    message: "Password must be at least 12 characters with uppercase, lowercase, and numeric characters.",
  }),
  totp_code: z.string().regex(/^\d{6}$/),
});

export const staffOffboardSchema = z.object({
  reason: z.string().trim().min(4).max(500),
  handover_to_user_id: z.uuid().toLowerCase().optional(),
  handover_items: z
    .array(
      z.object({
        entity_type: z.string().trim().min(1).max(60),
        entity_id: z.string().trim().min(1).max(120),
        to_user_id: z.uuid().toLowerCase().optional(),
        revision: z.number().int().positive().optional(),
        expected_generation: z.number().int().positive().optional(),
      }),
    )
    .max(100)
    .default([]),
});

const canReturnActivationTokenInTest = () => process.env.NODE_ENV === "test" && process.env.QCW_DEMO === "1";

async function issueInviteRecord(
  db: DB,
  params: {
    userId: string;
    workEmail: string;
    roles: readonly StaffRole[];
    allowedWarehouses: readonly string[];
    locale: "en-US" | "zh-CN";
    expiryHours: number;
    actorId: string;
  },
) {
  const inviteId = uuid();
  const { auth_version } = await one<{ auth_version: number }>(
    db, "select auth_version from users where id = $1 for update", [params.userId],
  );
  const rawToken = staffInvitationToken(inviteId, params.userId, params.workEmail, auth_version);
  const tokenHash = hash(rawToken);
  await db.query(
    `insert into staff_invitations(
       id, user_id, target_email, token_hash, auth_version_snapshot, preassigned_roles,
       allowed_warehouse_ids, locale, status, expires_at, created_by
     )
     select $1, $2, $3, $4, u.auth_version, $5::text[], $6::text[], $7, 'pending', now() + make_interval(hours => $8), $9
     from users u where u.id = $2`,
    [
      inviteId,
      params.userId,
      params.workEmail,
      tokenHash,
      [...new Set(params.roles)],
      params.allowedWarehouses,
      params.locale,
      params.expiryHours,
      params.actorId,
    ],
  );
  await emitCommunicationEvent(db, {
    sourceKind: "security_alert",
    eventType: "staff.invited",
    entityType: "staff_invitations",
    entityId: inviteId,
    dedupeKey: `staff.invited:${inviteId}`,
    metadata: { invitation_id: inviteId },
    createdBy: params.actorId,
    channels: ["in_app", "email"],
    recipients: [
      {
        userId: params.userId,
        kind: "staff",
        locale: params.locale,
        emailOverride: params.workEmail,
      },
    ],
  });
  await event(db, "staff.invited", { user_id: params.userId, invitation_id: inviteId, locale: params.locale });
  return { inviteId, rawToken };
}

export async function createAndInviteStaff(
  db: DB,
  actor: Actor,
  input: z.infer<typeof staffInviteSchema>,
  sessionHash: string,
) {
  role(actor, "super_admin");
  await requireStaffMfa(db, actor, sessionHash, 15);
  await lock(db, `staff-invite:${input.work_email}`);
  guard(!input.default_warehouse_id || input.allowed_warehouse_ids.includes(input.default_warehouse_id),
    "WAREHOUSE_SCOPE_INVALID", "Default warehouse must be within the employee’s authorized scope.", 422);

  const emailTaken = (
    await db.query(
      `select 1 from user_emails where normalized_email = ($1::text)::citext
       union all
       select 1 from staff_profiles where lower(work_email) = $1
       limit 1`,
      [input.work_email],
    )
  ).rowCount;
  guard(!emailTaken, "EMAIL_CONFLICT", "An employee or customer account already uses this email address.", 409);

  const userId = uuid();
  const employeeNo = numericCode(`EMP-${shanghaiYYMMDD()}-`, 4);
  const uniqueRoles = [...new Set(input.roles)];

  await db.query(
    `insert into users(id, display_name, status, locale) values($1, $2, 'disabled', $3)`,
    [userId, input.display_name, input.locale === "zh-CN" ? "zh-CN" : "en"],
  );
  await db.query(
    `insert into staff_profiles(
       user_id, employee_no, work_email, employment_status, account_security_status,
       preferred_locale, default_warehouse_id, allowed_warehouse_ids, created_by
     ) values($1, $2, $3, 'pending_onboarding', 'pending_activation', $4, $5, $6::text[], $7)`,
    [
      userId,
      employeeNo,
      input.work_email,
      input.locale,
      input.default_warehouse_id ?? null,
      input.allowed_warehouse_ids,
      actor.id,
    ],
  );
  const { inviteId, rawToken } = await issueInviteRecord(db, {
    userId,
    workEmail: input.work_email,
    roles: uniqueRoles,
    allowedWarehouses: input.allowed_warehouse_ids,
    locale: input.locale,
    expiryHours: input.expiry_hours,
    actorId: actor.id,
  });

  await audit(db, actor, "invite_staff", "staff_profiles", userId, {
    employee_no: employeeNo,
    roles: uniqueRoles,
    invitation_id: inviteId,
  });

  return {
    user_id: userId,
    employee_no: employeeNo,
    invitation_id: inviteId,
    employment_status: "pending_onboarding" as const,
    account_security_status: "pending_activation" as const,
    ...(canReturnActivationTokenInTest() ? { activation_token: rawToken } : {}),
  };
}

export async function resendStaffInvitation(db: DB, actor: Actor, targetUserId: string, sessionHash: string) {
  role(actor, "super_admin");
  await requireStaffMfa(db, actor, sessionHash, 15);
  const prof = await one<{
    user_id: string;
    work_email: string;
    employment_status: string;
    account_security_status: string;
    preferred_locale: "en-US" | "zh-CN";
    allowed_warehouse_ids: string[];
  }>(
    db,
    `select user_id, work_email, employment_status, account_security_status, preferred_locale, allowed_warehouse_ids
     from staff_profiles where user_id = $1 for update`,
    [targetUserId],
  );
  guard(prof.account_security_status === "pending_activation", "ALREADY_ACTIVATED", "Staff account is already activated.", 409);

  const lastInvite = (
    await db.query<{ preassigned_roles: StaffRole[]; expiry_hours: number }>(
      `select preassigned_roles, greatest(1, least(168, round(extract(epoch from (expires_at - created_at)) / 3600)::int)) as expiry_hours
       from staff_invitations where user_id = $1 order by created_at desc limit 1`,
      [targetUserId],
    )
  ).rows[0];
  guard(lastInvite?.preassigned_roles.length, "INVITATION_NOT_FOUND", "No pre-authorized staff invitation exists.", 409);
  await db.query("update staff_profiles set mfa_secret_ciphertext = null, updated_at = now() where user_id = $1", [targetUserId]);
  await db.query(
    "update staff_invitations set status = 'superseded', revoked_at = now() where user_id = $1 and status = 'pending'",
    [targetUserId],
  );
  const { inviteId, rawToken } = await issueInviteRecord(db, {
    userId: targetUserId,
    workEmail: prof.work_email,
    roles: lastInvite.preassigned_roles,
    allowedWarehouses: prof.allowed_warehouse_ids,
    locale: prof.preferred_locale,
    expiryHours: lastInvite.expiry_hours,
    actorId: actor.id,
  });
  await audit(db, actor, "resend_staff_invitation", "staff_invitations", inviteId, { user_id: targetUserId });
  return {
    invitation_id: inviteId,
    user_id: targetUserId,
    ...(canReturnActivationTokenInTest() ? { activation_token: rawToken } : {}),
  };
}

export async function revokeStaffInvitation(db: DB, actor: Actor, targetUserId: string, sessionHash: string) {
  role(actor, "super_admin");
  await requireStaffMfa(db, actor, sessionHash, 15);
  const res = await db.query(
    `update staff_invitations set status = 'revoked', revoked_at = now()
     where user_id = $1 and status = 'pending' returning id`,
    [targetUserId],
  );
  guard(res.rowCount && res.rowCount > 0, "INVITATION_NOT_PENDING", "No active pending invitation to revoke.", 409);
  await db.query(
    "update staff_profiles set mfa_secret_ciphertext = null, updated_at = now() where user_id = $1 and account_security_status = 'pending_activation'",
    [targetUserId],
  );
  await audit(db, actor, "revoke_staff_invitation", "staff_profiles", targetUserId, { revoked_count: res.rowCount });
  return { revoked: true };
}

/**
 * Strictly read-only GET preview: email link scanners fetching this URL NEVER consume or mutate state (§86.2).
 */
export async function previewStaffInvitation(db: Pick<DB, "query">, token: string) {
  guard(token && token.trim().length >= 16, "INVITATION_INVALID", "Invitation token is missing or invalid.", 400);
  const row = (
    await db.query<{
      id: string;
      employee_no: string;
      target_email: string;
      status: string;
      expires_at: Date;
      preassigned_roles: string[];
      locale: "en-US" | "zh-CN";
      auth_version_snapshot: number;
      current_auth_version: number;
      employment_status: string;
      account_security_status: string;
    }>(
      `select i.id, p.employee_no, i.target_email, i.status, i.expires_at, i.preassigned_roles, i.locale,
              i.auth_version_snapshot, u.auth_version as current_auth_version, p.employment_status, p.account_security_status
       from staff_invitations i
       join staff_profiles p on p.user_id = i.user_id
       join users u on u.id = i.user_id
       where i.token_hash = $1 and lower(i.target_email) = lower(p.work_email)`,
      [hash(token.trim())],
    )
  ).rows[0];
  guard(row, "INVITATION_NOT_FOUND", "Invitation link not found.", 404);
  let effectiveStatus = row.status;
  if (row.status === "pending") {
    if (
      row.auth_version_snapshot !== row.current_auth_version ||
      row.employment_status === "offboarded" ||
      row.account_security_status !== "pending_activation"
    ) {
      effectiveStatus = "revoked";
    } else if (row.expires_at.getTime() <= Date.now()) {
      effectiveStatus = "expired";
    }
  }
  return {
    invitation_id: row.id,
    employee_no: row.employee_no,
    masked_email: row.target_email.replace(/(^.).*(@.*$)/, "$1***$2"),
    preassigned_roles: row.preassigned_roles,
    locale: row.locale,
    status: effectiveStatus,
  };
}

export async function startStaffInvitationMfa(db: DB, token: string) {
  guard(token && token.trim().length >= 16, "INVITATION_INVALID", "Invitation token is invalid.", 400);
  const inv = await one<{
    id: string;
    user_id: string;
    target_email: string;
    status: string;
    expires_at: Date;
    employee_no: string;
    auth_version_snapshot: number;
    current_auth_version: number;
    employment_status: string;
    account_security_status: string;
  }>(
    db,
    `select i.id, i.user_id, i.target_email, i.status, i.expires_at, p.employee_no,
            i.auth_version_snapshot, u.auth_version as current_auth_version,
            p.employment_status, p.account_security_status
     from staff_invitations i
     join staff_profiles p on p.user_id = i.user_id
     join users u on u.id = i.user_id
     where i.token_hash = $1 and lower(i.target_email) = lower(p.work_email) for update of i, p, u`,
    [hash(token.trim())],
  );
  guard(inv.status === "pending", "INVITATION_UNAVAILABLE", `Invitation is '${inv.status}'.`, 409);
  guard(inv.auth_version_snapshot === inv.current_auth_version, "INVITATION_REVOKED", "Invitation was invalidated by a session or security reset.", 409);
  guard(
    inv.employment_status !== "offboarded" && inv.account_security_status === "pending_activation",
    "INVITATION_UNAVAILABLE",
    "Staff account is not eligible for invitation activation.",
    409,
  );
  guard(inv.expires_at.getTime() > Date.now(), "INVITATION_EXPIRED", "This invitation has expired.", 409);

  const secretHex = randomBytes(20).toString("hex");
  const sealed = seal(secretHex);
  await db.query(
    `update staff_profiles set mfa_secret_ciphertext = $2, updated_at = now() where user_id = $1`,
    [inv.user_id, sealed],
  );
  return {
    invitation_id: inv.id,
    employee_no: inv.employee_no,
    masked_email: inv.target_email.replace(/(^.).*(@.*$)/, "$1***$2"),
    expires_at: inv.expires_at,
    totp_secret_hex: secretHex,
  };
}

export function verifyTotpHex(secretHex: string, otp: string): number | null {
  const counter = Math.floor(Date.now() / 30000);
  for (const offset of [-1, 0, 1]) {
    const bytes = Buffer.alloc(8);
    bytes.writeBigUInt64BE(BigInt(counter + offset));
    const h = createHmac("sha1", Buffer.from(secretHex, "hex")).update(bytes).digest();
    const num = (h.readUInt32BE(h[19]! & 15) & 0x7fffffff) % 1000000;
    if (String(num).padStart(6, "0") === otp) {
      return counter + offset;
    }
  }
  return null;
}

export async function acceptStaffInvitation(db: DB, input: z.infer<typeof staffAcceptInviteSchema>) {
  const inv = await one<{
    id: string;
    user_id: string;
    target_email: string;
    status: string;
    expires_at: Date;
    auth_version_snapshot: number;
    current_auth_version: number;
    preassigned_roles: string[];
    allowed_warehouse_ids: string[];
    mfa_secret_ciphertext: Buffer | null;
    employee_no: string;
    employment_status: string;
    account_security_status: string;
  }>(
    db,
    `select i.id, i.user_id, i.target_email, i.status, i.expires_at, i.auth_version_snapshot,
            u.auth_version as current_auth_version, i.preassigned_roles, i.allowed_warehouse_ids,
            p.mfa_secret_ciphertext, p.employee_no, p.employment_status, p.account_security_status
     from staff_invitations i
     join staff_profiles p on p.user_id = i.user_id
     join users u on u.id = i.user_id
     where i.token_hash = $1 and lower(i.target_email) = lower(p.work_email) for update of i, p, u`,
    [hash(input.token.trim())],
  );
  guard(inv.status === "pending", "INVITATION_UNAVAILABLE", `Invitation is '${inv.status}'.`, 409);
  guard(inv.auth_version_snapshot === inv.current_auth_version, "INVITATION_REVOKED", "Invitation was invalidated by a session or security reset.", 409);
  guard(
    inv.employment_status !== "offboarded" && inv.account_security_status === "pending_activation",
    "INVITATION_UNAVAILABLE",
    "Staff account is not eligible for invitation activation.",
    409,
  );
  guard(inv.expires_at.getTime() > Date.now(), "INVITATION_EXPIRED", "This invitation has expired.", 409);
  guard(inv.mfa_secret_ciphertext, "MFA_SETUP_REQUIRED", "Complete TOTP enrollment setup before activating.", 409);
  const secretHex = unseal(inv.mfa_secret_ciphertext);
  const matchedCounter = verifyTotpHex(secretHex, input.totp_code);
  guard(matchedCounter !== null, "INVALID_TOTP_CODE", "Verification code is invalid.", 422);

  const replayCheck = await db.query(
    "insert into idempotency_keys(scope, key, request_hash) values($1, $2, 'totp') on conflict do nothing",
    [`mfa:${inv.user_id}`, String(matchedCounter)],
  );
  guard(replayCheck.rowCount && replayCheck.rowCount > 0, "INVALID_TOTP_CODE", "Verification code was already consumed.", 409);

  await lock(db, `staff-invite:${inv.target_email.toLowerCase()}`);
  await lock(db, `email:${inv.target_email.toLowerCase()}`);

  const recoveryCodes = Array.from({ length: 8 }, () => randomBytes(6).toString("hex").toUpperCase());
  const recoveryHashes = recoveryCodes.map((c) => hash(c));

  const mfaEnc = Buffer.from(seal(secretHex)).toString("base64url");
  await db.query(
    `update users
     set status = 'active', password_hash = $2, mfa_secret_enc = $3, auth_version = auth_version + 1, updated_at = now()
     where id = $1`,
    [inv.user_id, passwordHash(input.password), mfaEnc],
  );
  const existingPrimaryEmail = await db.query(
    "select id from user_emails where user_id = $1 and is_primary = true limit 1",
    [inv.user_id],
  );
  if (!existingPrimaryEmail.rowCount) {
    const insertedEmail = await db.query(
      `insert into user_emails(user_id, original_email, normalized_email, verified_at, is_primary, login_enabled)
       values($1, $2::text, ($2::text)::citext, now(), true, true)
       on conflict (normalized_email) where login_enabled do nothing`,
      [inv.user_id, inv.target_email],
    );
    guard(
      Boolean(insertedEmail.rowCount && insertedEmail.rowCount > 0),
      "EMAIL_CONFLICT",
      "This work email is already registered to another active account.",
      409,
    );
  }
  await db.query("delete from staff_roles where user_id = $1", [inv.user_id]);
  for (const r of inv.preassigned_roles) {
    if (STAFF_ROLES.includes(r as StaffRole)) {
      await db.query("insert into staff_roles(user_id, role) values($1, $2) on conflict do nothing", [inv.user_id, r]);
    }
  }
  await db.query(
    `update staff_profiles
     set employment_status = 'active', account_security_status = 'active',
         mfa_enrolled_at = now(), recovery_code_hashes = $2::text[], updated_at = now()
     where user_id = $1`,
    [inv.user_id, recoveryHashes],
  );
  await db.query("update staff_invitations set status = 'accepted', accepted_at = now() where id = $1", [inv.id]);
  await db.query(
    "insert into account_security_events(user_id, actor_id, kind, outcome, request_id) values($1, $1, 'staff_activated', 'succeeded', $2)",
    [inv.user_id, uuid()],
  );
  await audit(db, { id: inv.user_id, org: null, kind: "staff", roles: inv.preassigned_roles }, "accept_staff_invitation", "staff_profiles", inv.user_id, {
    employee_no: inv.employee_no,
    roles: inv.preassigned_roles,
  });
  await emitCommunicationEvent(db, {
    sourceKind: "security_alert",
    eventType: "staff.activated",
    entityType: "staff_profiles",
    entityId: inv.user_id,
    dedupeKey: `staff.activated:${inv.id}`,
    metadata: { employee_no: inv.employee_no, invitation_id: inv.id },
    createdBy: inv.user_id,
    channels: ["in_app"],
    recipients: [{ userId: inv.user_id, kind: "staff" }],
  });
  await emitActiveSuperAdminEvent(db, {
    sourceKind: "security_alert",
    eventType: "staff.activated",
    entityType: "staff_profiles",
    entityId: inv.user_id,
    dedupeKey: `staff.activated:admin:${inv.id}`,
    metadata: { employee_no: inv.employee_no, invitation_id: inv.id },
    createdBy: inv.user_id,
    channels: ["in_app"],
  });

  return {
    activated: true as const,
    user_id: inv.user_id,
    employee_no: inv.employee_no,
    recovery_codes_once: recoveryCodes,
  };
}

export async function revokeAllStaffSessions(db: DB, actor: Actor, targetUserId: string, reason: string, sessionHash: string) {
  role(actor, "super_admin");
  await requireStaffMfa(db, actor, sessionHash, 15);
  const target = await one<{is_staff: boolean}>(db,
    `select exists(select 1 from staff_profiles where user_id = $1)
         or exists(select 1 from staff_roles where user_id = $1) as is_staff
     from users where id = $1 for update`, [targetUserId]);
  guard(target.is_staff, "NOT_STAFF_ACCOUNT", "Only employee sessions can be revoked here.", 422);
  const revoked = await db.query(
    "update sessions set revoked_at = now() where user_id = $1 and revoked_at is null returning id",
    [targetUserId],
  );
  const updatedAuth = await one<{ auth_version: number }>(
    db,
    "update users set auth_version = auth_version + 1, updated_at = now() where id = $1 returning auth_version",
    [targetUserId],
  );
  await audit(db, actor, "revoke_staff_sessions", "users", targetUserId, {
    revoked_sessions_count: revoked.rowCount ?? 0,
    reason,
  });
  await emitCommunicationEvent(db, {
    sourceKind: "security_alert",
    eventType: "staff.sessions_revoked",
    entityType: "users",
    entityId: targetUserId,
    entityVersion: updatedAuth.auth_version,
    dedupeKey: `staff.sessions_revoked:${targetUserId}:v${updatedAuth.auth_version}`,
    metadata: { revoked_sessions_count: revoked.rowCount ?? 0, auth_version: updatedAuth.auth_version },
    createdBy: actor.id,
    channels: ["in_app"],
    recipients: [{ userId: targetUserId, kind: "staff" }],
  });
  return { revoked_sessions_count: revoked.rowCount ?? 0 };
}

// Dispatch acceptance and case ownership have different authorities. A pending
// incoming offer also blocks departure — the recipient still needs to decline it.
const liveWorkWhere = `
  (d.current_assignee_id=$1 and d.dispatch_status not in ('completed','cancelled'))
  or exists (select 1 from task_handovers th where th.work_item_id=d.id
       and th.status='pending_acceptance' and $1 in (th.from_user_id,th.to_user_id))
  or (d.current_assignee_id is null and d.dispatch_status not in ('completed','cancelled')
      and exists (select 1 from task_handovers cancelled where cancelled.work_item_id=d.id
        and cancelled.from_user_id=$1 and cancelled.status='cancelled'
        and cancelled.to_generation+1=d.execution_generation))`;
const openCasesWhere = `k.assignee_id=$1 and k.state in ('open','waiting_customer','waiting_internal')`;
// A direct claim need not have a dispatch record yet. Only an actual live
// dispatch for this task and holder can bring it into the normal transfer flow.
// Submitted reports retain authorship, not a current assignment.
const unlinkedInspectionsWhere = `t.assignee_id=$1 and t.state in ('READY','IN_PROGRESS')
  and not exists (select 1 from dispatch_work_items wi
       where wi.inspection_task_id=t.id and wi.task_domain='inspection' and lower(wi.source_entity_id)=t.id::text
         and wi.current_assignee_id=t.assignee_id and wi.dispatch_status not in ('completed','cancelled'))`;
const inspectionBlocked = "Complete the inspection or register its current assignee for dispatch handover before departure.";
// The original role-management operation validates existing staff membership.
// An assigned shell task, ticket or customer session is not proof of employment.
const priorStaffWhere = `exists (select 1 from account_security_events e where e.user_id=u.id
    and e.kind in ('staff_roles_updated','staff_offboarded') and e.outcome='succeeded')
  or exists (select 1 from sessions s where s.user_id=u.id and s.kind='staff')`;
const changed = "Open tasks or cases changed. Refresh and verify the handover before retrying.";
type Departure = z.infer<typeof staffOffboardSchema>;

async function lockDeparture(db: DB, target: string, people: string[]) {
  // Same ordering as emergency disable, assignment and acceptance, including
  // cross-transfers A→B and B→A. Never acquire a work-item key after its row.
  for (const id of people) await lock(db, `staff-execution:${id}`);
  const work = (await db.query<{id:string}>(
    `select d.id from dispatch_work_items d where ${liveWorkWhere} order by d.id`,[target])).rows;
  for (const w of work) await lock(db, `work-item:${w.id}`);
  const workIds = work.map(w=>w.id);
  await db.query("select id from dispatch_work_items where id=any($1::uuid[]) order by id for update",[workIds]);
  const unlinked = await db.query(
    `select t.id from inspection_tasks t where ${unlinkedInspectionsWhere} order by t.id limit 1 for update of t`,[target]);
  const tickets = (await db.query<{id:string}>(
    `select k.id from tickets k where ${openCasesWhere} order by k.id for update`,[target])).rows;
  // SHARE on a ticket recipient conflicts with NO KEY UPDATE, but FK history
  // references do not. Never wait for a new ticket row after locking users.
  await db.query("select id from users where id=any($1::uuid[]) order by id for no key update",[people]);
  const activeWork = (await db.query<{
    id:string; execution_generation:number; dispatch_status:string; accepting:boolean; unassigned:boolean;
  }>(`select d.id,d.execution_generation,d.dispatch_status,d.current_assignee_id is null as unassigned,
           exists(select 1 from task_handovers h where h.work_item_id=d.id and h.status='pending_acceptance') as accepting
         from dispatch_work_items d where ${liveWorkWhere} order by d.id`,[target])).rows;
  const activeCases = (await db.query<{id:string; revision:number; warehouse_id:string|null}>(
    `select k.id,k.revision,k.warehouse_id from tickets k where ${openCasesWhere} order by k.id`,[target])).rows;
  guard(activeWork.every(w=>workIds.includes(w.id)) &&
    activeCases.length === tickets.length && activeCases.every((k,i)=>k.id===tickets[i].id),
    "HANDOVER_CHANGED", changed, 409);
  return {activeWork, activeCases, directInspection:!!unlinked.rowCount};
}

async function requireClearedStaffCustody(db: DB, actor: Actor, employeeId: string) {
  const holds = await getStaffCustodyHolds(db,actor,employeeId);
  guard(!(holds.active_devices.length || holds.open_uploads.length),"STAFF_CUSTODY_HANDOVER_REQUIRED",
    "Review the employee's active devices or registered originals in Shift Handover before departure.",409);
}

async function transferDuties(
  db: DB, actor: Actor, target: string, input: Departure, duties: Awaited<ReturnType<typeof lockDeparture>>,
) {
  const {activeWork,activeCases} = duties;
  const items = input.handover_items;
  guard(!activeWork.some(w=>w.accepting || w.unassigned || w.dispatch_status==="handover_pending"),
    "HANDOVER_PENDING", "Finish or cancel the existing dispatch handover first.", 409);
  const groups = new Map<string, typeof items>();
  for (const item of items) {
    const delegate = item.to_user_id ?? input.handover_to_user_id;
    guard(delegate, "HANDOVER_DELEGATE_REQUIRED", "Choose a delegate for each item.", 422);
    guard(delegate!==target, "INVALID_HANDOVER_DELEGATE", "Cannot hand over items to the departing employee.", 422);
    const group = groups.get(delegate) ?? [];
    group.push(item);
    groups.set(delegate,group);
  }
  const work = items.filter(i=>i.entity_type==="dispatch_work_item");
  const tickets = items.filter(i=>i.entity_type==="tickets");
  guard(work.length===activeWork.length && tickets.length===activeCases.length &&
    activeWork.every(w=>work.some(i=>i.entity_id===w.id &&
      (i.expected_generation===undefined || i.expected_generation===w.execution_generation))) &&
    activeCases.every(k=>tickets.some(i=>i.entity_id===k.id && i.revision===k.revision)),
    "HANDOVER_CHANGED",changed,409);

  for (const [delegate,group] of groups) {
    const person = (await db.query<{roles:string[]}>(
      `select array(select role from staff_roles where user_id=u.id) roles from users u
         left join staff_profiles p on p.user_id=u.id
        where u.id=$1 and u.status='active' and
          (p.user_id is null or (p.employment_status='active' and p.account_security_status='active'))`,[delegate])).rows[0];
    guard(person?.roles.length, "INVALID_HANDOVER_DELEGATE", "Handover delegate must be an active staff account.", 409);
    guard(group.every(i=>i.entity_type==="dispatch_work_item" || i.entity_type==="tickets"),
      "HANDOVER_CHANGED",changed,409);
    const ticketIds = group.filter(i=>i.entity_type==="tickets").map(i=>i.entity_id);
    if (ticketIds.length) {
      const effective = await computeEffectiveStaffPermissions(db,{id:delegate,roles:person.roles,kind:"staff",org:null});
      guard(effective.permissions.includes("tickets.manage") &&
        person.roles.some(r=>r==="support"||r==="super_admin"),
        "ASSIGNEE_INVALID","Choose an active support employee or administrator.",422);
      guard(!effective.warehouse_restricted || activeCases.every(k=>!ticketIds.includes(k.id) ||
        k.warehouse_id===null || effective.allowed_warehouse_ids.includes(k.warehouse_id)),
        "WAREHOUSE_SCOPE_DENIED", "Choose a delegate authorized for the case warehouse.", 403);
      // This is the support desk's actual assignment transaction, not an HR
      // label. Do not copy private departure reasons into customer case history.
      for (let offset=0;offset<ticketIds.length;offset+=50) {
        const batch = ticketIds.slice(offset,offset+50);
        const result = await batchAssignStaffTickets(db,actor,{ticket_ids:batch,assignee_id:delegate});
        guard(result.updated_ids.length===batch.length && !result.skipped_ids.length,"HANDOVER_CHANGED",changed,409);
      }
    }
    let firstAssignment: string | undefined;
    for (const item of group) {
      const dispatch = item.entity_type==="dispatch_work_item";
      const recordId=uuid();
      if (!dispatch) firstAssignment ??= recordId;
      const id = dispatch ? (await initiateTaskHandover(db,actor,item.entity_id,{
        handover_type:"reassign", to_user_id:delegate, reason:"Staff handover", expected_generation:item.expected_generation,
      })).handover.id : item.entity_id;
      // Bind directly to this acceptance attempt; the same task and delegate
      // can be requested again after cancellation. Never infer by timestamps.
      await db.query(
        `insert into staff_handovers(id,from_user_id,to_user_id,entity_type,entity_id,status,completed_at,reason,created_by)
         values ($1,$2,$3,$4,$5,$6,case when $6='completed' then now() end,$7,$8)`,
        [recordId,target,delegate,dispatch?"dispatch_handover":"tickets",id,dispatch?"pending":"completed",input.reason,actor.id]);
    }
    if (firstAssignment) {
      await emitCommunicationEvent(db, {
        sourceKind:"auto_event",eventType:"staff.handover_assigned",entityType:"staff_handovers",
        entityId:firstAssignment,dedupeKey:`staff.handover_assigned:${firstAssignment}`,
        metadata:{from_user_id:target,handover_count:ticketIds.length},createdBy:actor.id,
        channels:["in_app"], recipients:[{userId:delegate,kind:"staff"}],
      });
    }
  }
  return {handovers_created:items.length, cases_transferred:tickets.length, pending_acceptance:work.length};
}

export async function offboardStaffAccount(
  db: DB,
  actor: Actor,
  targetUserId: string,
  input: z.infer<typeof staffOffboardSchema>,
  sessionHash: string,
) {
  role(actor, "super_admin");
  await requireStaffMfa(db, actor, sessionHash, 15);
  targetUserId = targetUserId.toLowerCase();
  // Activation locks the invitation, profile and user. Reject pending accounts
  // with a plain snapshot before taking user locks in the opposite direction.
  const pending = await db.query(`select 1 from staff_profiles where user_id=$1
    and (employment_status='pending_onboarding' or account_security_status='pending_activation')`,[targetUserId]);
  guard(!pending.rowCount,"STAFF_NOT_ACTIVATED","Revoke the pending invitation instead of archiving an unactivated account.",409);
  const people = [...new Set([targetUserId,...input.handover_items.map(i=>i.to_user_id ?? input.handover_to_user_id)
    .filter((id):id is string=>!!id)])].sort();
  const duties = await lockDeparture(db,targetUserId,people);
  const targetUser = await one<{id:string; status:string; prior_staff:boolean}>(db,
    `select u.id,u.status,(${priorStaffWhere}) as prior_staff from users u where u.id=$1`,[targetUserId]);
  const existingProfile = (
    await db.query<{ employment_status: string }>(
      "select employment_status from staff_profiles where user_id = $1 for update",
      [targetUserId],
    )
  ).rows[0];
  const targetRoles = (
    await db.query<{ role: string }>("select role from staff_roles where user_id = $1", [targetUserId])
  ).rows.map((r) => r.role);
  guard(Boolean(existingProfile) || targetRoles.length > 0 || targetUser.prior_staff, "NOT_STAFF_ACCOUNT", "Only staff accounts can be offboarded.", 422);
  guard(
    (!existingProfile || existingProfile.employment_status !== "offboarded") &&
      !(!existingProfile && (await db.query("select 1 from account_security_events where user_id=$1 and kind='staff_offboarded' limit 1", [targetUserId])).rowCount) &&
      targetUser.status !== "closed",
    "ALREADY_OFFBOARDED",
    "Staff account has already been offboarded.",
    409,
  );
  if (targetRoles.includes("super_admin")) {
    await assertLastOwnerPreserved(db, targetUserId);
  }
  guard(targetUserId !== actor.id, "SELF_OFFBOARD_FORBIDDEN", "An administrator cannot offboard their own account.", 409);

  if (!input.handover_items.length) await requireClearedStaffCustody(db,actor,targetUserId);
  guard(!duties.directInspection, "INSPECTION_HANDOVER_REQUIRED", inspectionBlocked, 409);
  const transferred = await transferDuties(db,actor,targetUserId,input,duties);
  await db.query(
    `update staff_handovers h set status=t.status, completed_at=case when t.status='accepted' then t.accepted_at end
       from task_handovers t
      where h.from_user_id=$1 and h.entity_type='dispatch_handover' and h.entity_id=t.id::text
        and h.from_user_id=t.from_user_id and h.to_user_id=t.to_user_id and h.status='pending'
        and t.accepted_at is not null and (t.status='cancelled' or (t.status='accepted' and t.accepted_by=t.to_user_id))`,[targetUserId]);
  if (transferred.pending_acceptance) {
    await audit(db,actor,"request_staff_handover","staff_profiles",targetUserId,{...transferred,reason:input.reason});
    return {user_id:targetUserId,employment_status:existingProfile?.employment_status ?? "active",
      departure_status:"handover_pending" as const,...transferred};
  }
  // A fresh final confirmation must see no unresolved authority. A queued
  // request never substitutes for the designated operator's own acceptance.
  const unlinked = await db.query(
    `select 1 from inspection_tasks t where ${unlinkedInspectionsWhere} limit 1`,[targetUserId]);
  guard(!unlinked.rowCount,"INSPECTION_HANDOVER_REQUIRED",inspectionBlocked,409);
  const remaining = await db.query(
    `select 1 from dispatch_work_items d where ${liveWorkWhere}
     union all select 1 from tickets k where ${openCasesWhere}
     union all select 1 from staff_handovers h where h.from_user_id=$1 and h.entity_type='dispatch_handover' and h.status='pending'
     union all select 1 from task_execution_leases where holder_user_id=$1 and status='active' limit 1`,[targetUserId]);
  guard(!remaining.rowCount,"HANDOVER_CHANGED",changed,409);
  if (input.handover_items.length) await requireClearedStaffCustody(db,actor,targetUserId);
  const handoversCreated = transferred.handovers_created;

  // Archive staff employment & revoke sessions; NEVER delete historical user/order/audit authorship (§86.4).
  await db.query(
    "update users set status = 'disabled', auth_version = auth_version + 1, updated_at = now() where id = $1",
    [targetUserId],
  );
  await db.query(
    `update staff_profiles
     set employment_status = 'offboarded', account_security_status = 'disabled', mfa_secret_ciphertext = null, recovery_code_hashes = '{}', offboarded_at = now(), updated_at = now()
     where user_id = $1`,
    [targetUserId],
  );
  await db.query("update sessions set revoked_at = now() where user_id = $1 and revoked_at is null", [targetUserId]);
  await db.query(
    "update staff_invitations set status = 'revoked', revoked_at = now() where user_id = $1 and status = 'pending'",
    [targetUserId],
  );
  await db.query(
    "insert into account_security_events(user_id, actor_id, kind, outcome, request_id) values($1, $2, 'staff_offboarded', 'succeeded', $3)",
    [targetUserId, actor.id, uuid()],
  );
  await audit(db, actor, "offboard_staff", "staff_profiles", targetUserId, {
    reason: input.reason,
    handover_count: handoversCreated,
  });
  await emitActiveSuperAdminEvent(db, {
    sourceKind: "security_alert",
    eventType: "staff.offboarded",
    entityType: "staff_profiles",
    entityId: targetUserId,
    dedupeKey: `staff.offboarded:${targetUserId}`,
    metadata: { handover_count: handoversCreated },
    createdBy: actor.id,
    channels: ["in_app"],
  });
  return {user_id:targetUserId, employment_status:"offboarded" as const, departure_status:"offboarded" as const, ...transferred};
}

// Profile-less staff predate onboarding. Do not silently hide them, treat a
// temporary disable as a departure, or include unrelated customer accounts.
const staffProfilesSql = `
  select u.id as user_id, sp.employee_no, u.display_name, u.status as user_status,
         coalesce(sp.work_email, (select e.original_email from user_emails e where e.user_id=u.id and e.is_primary limit 1)) as work_email,
         coalesce(sp.employment_status, case when archived.at is not null then 'offboarded' else 'active' end) as employment_status,
         coalesce(sp.account_security_status, u.status) as account_security_status,
         coalesce(sp.preferred_locale, u.locale) as preferred_locale, sp.default_warehouse_id,
         coalesce(sp.allowed_warehouse_ids, '{}'::text[]) as allowed_warehouse_ids,
         coalesce((select jsonb_agg(a.warehouse_scope) from staff_custom_role_assignments a
           join rbac_roles r on r.id=a.role_id where a.user_id=u.id and r.status='active'
             and cardinality(a.warehouse_scope)>0),'[]'::jsonb) as custom_warehouse_scopes,
         sp.mfa_enrolled_at, greatest(sp.last_login_at, (select max(created_at) from sessions where user_id=u.id and kind='staff')) as last_login_at,
         coalesce(sp.offboarded_at, archived.at) as offboarded_at,
         array(select sr.role from staff_roles sr where sr.user_id = u.id order by sr.role) as roles,
         i.status as invitation_status, i.expires_at, i.preassigned_roles, i.delivery_state,
         coalesce(sp.created_at,u.created_at) as joined_at
    from users u left join staff_profiles sp on sp.user_id=u.id
    left join lateral (
      select max(occurred_at) as at from account_security_events
       where user_id=u.id and kind='staff_offboarded'
    ) archived on sp.user_id is null
    left join lateral (
      select case when i.status <> 'pending' then i.status
                  when i.auth_version_snapshot <> u.auth_version or lower(i.target_email) <> lower(sp.work_email)
                    or sp.account_security_status <> 'pending_activation' then 'revoked'
                  when i.expires_at <= now() then 'expired' else 'pending' end as status,
             i.expires_at, i.preassigned_roles, d.state as delivery_state
        from staff_invitations i
        left join notifications n on n.dedupe_key='staff.invited:'||i.id::text and n.user_id=i.user_id
        left join email_deliveries d on d.notification_id=n.id
       where i.user_id = u.id order by i.created_at desc, d.attempt desc limit 1
    ) i on true
   where (sp.user_id is not null or exists(select 1 from staff_roles sr where sr.user_id=u.id)
      or ${priorStaffWhere})`;

export async function listStaffDirectory(db: Pick<DB, "query">, actor: Actor) {
  role(actor, "super_admin");
  const { rows } = await db.query(staffProfilesSql + " order by joined_at desc, user_id");
  return { employees: rows };
}

export async function getStaffDetail(db: Pick<DB, "query">, actor: Actor, userId: string) {
  role(actor, "super_admin");
  const profile = await one<{ roles: string[]; user_status: string; employment_status: string }>(
    db, staffProfilesSql + " and u.id = $1", [userId],
  );
  const invitations = (await db.query(
    `select i.id, i.target_email, i.preassigned_roles, i.expires_at, i.accepted_at, i.revoked_at, i.created_at,
            case when i.status <> 'pending' then i.status
                 when i.auth_version_snapshot <> u.auth_version or lower(i.target_email) <> lower(p.work_email)
                   or p.account_security_status <> 'pending_activation' then 'revoked'
                 when i.expires_at <= now() then 'expired' else 'pending' end as status,
            author.display_name as issuer, d.state as delivery_state, d.error_code, d.attempt, d.updated_at as delivery_updated_at
       from staff_invitations i join users u on i.user_id=u.id join staff_profiles p on p.user_id=i.user_id
       left join users author on author.id=i.created_by
       left join notifications n on n.dedupe_key='staff.invited:'||i.id::text and n.user_id=i.user_id
       left join lateral (select state, error_code, attempt, updated_at from email_deliveries
                           where notification_id=n.id order by attempt desc limit 1) d on true
      where i.user_id=$1 order by i.created_at desc limit 20`, [userId])).rows;
  const handovers = (await db.query(
    `select h.id, h.from_user_id, h.to_user_id, h.entity_type, h.entity_id, h.reason, h.created_at,
            f.display_name as previous_name, t.display_name as delegate_name, th.status as dispatch_status,
            th.work_item_id, th.accepted_at as decision_at, k.public_no, d.task_domain,
            case when h.entity_type='dispatch_handover' then coalesce(th.status,'unknown') else h.status end as status
       from staff_handovers h join users f on f.id=h.from_user_id join users t on t.id=h.to_user_id
       left join task_handovers th on h.entity_type='dispatch_handover' and th.id::text=h.entity_id
          and th.from_user_id=h.from_user_id and th.to_user_id=h.to_user_id
          and (th.status='pending_acceptance' or (th.accepted_at is not null and (th.status='cancelled' or th.accepted_by=th.to_user_id)))
       left join dispatch_work_items d on d.id=th.work_item_id
       left join tickets k on h.entity_type='tickets' and k.id::text=h.entity_id
      where h.from_user_id=$1 or h.to_user_id=$1 order by h.created_at desc,h.id limit 20`, [userId])).rows;
  const open_work = (await db.query(
    `select d.id, d.task_domain, d.source_entity_id, d.dispatch_status, d.required_role, d.warehouse_id, d.execution_generation,
            d.required_skill_code, d.sla_due_at, w.name_zh, w.name_en, w.warehouse_code,
            th.id as handover_id, th.to_user_id=$1 as incoming, u.display_name as delegate_name,
            d.current_assignee_id is null as unassigned, d.pause_reason=$2 as qa_return_hold
       from dispatch_work_items d join warehouses w on w.id=d.warehouse_id
       left join task_handovers th on th.work_item_id=d.id and th.status='pending_acceptance'
       left join users u on u.id=th.to_user_id
      where ${liveWorkWhere} order by d.sla_due_at nulls last,d.id`, [userId,qaReturnHold])).rows
      .map(({qa_return_hold,...work})=>({...work,...(qa_return_hold ? {qa_return_handover_required:true} : {})}));
  const unlinked_inspections = (await db.query(
    `select t.id,t.state,t.priority,t.required_skill_code,w.id as warehouse_id,w.name_zh,w.name_en,w.warehouse_code,
            w.id is not null and not exists(select 1 from dispatch_work_items occupied where occupied.inspection_task_id=t.id) as can_register,
            t.pause_reason=$2 as qa_return_hold
       from inspection_tasks t ${inspectionWarehouseJoin()}
       left join warehouses w on w.id=task_scope.warehouse_id and not task_scope.conflicting
      where ${unlinkedInspectionsWhere} order by t.id`,[userId,qaReturnHold])).rows
      .map(({qa_return_hold,...task})=>({...task,...(qa_return_hold ? {qa_return_handover_required:true} : {})}));
  // No subject, conversation, order, contact or customer identity on HR surfaces.
  const open_tickets = (await db.query(
    `select k.id,k.public_no,k.state,k.revision,k.next_action_at,k.warehouse_id,w.name_zh,w.name_en,w.warehouse_code
       from tickets k left join warehouses w on w.id=k.warehouse_id
      where ${openCasesWhere} order by k.next_action_at nulls last,k.id`,[userId])).rows;
  const sessions = (await db.query(
    `select s.created_at, s.expires_at, s.revoked_at, s.mfa_at,
            s.revoked_at is null and s.expires_at>now() and s.auth_version=u.auth_version and u.status='active' as active
       from sessions s join users u on u.id=s.user_id
      where s.user_id=$1 and s.kind='staff' order by s.created_at desc limit 10`, [userId])).rows;
  const effective = profile.user_status === "active" && profile.employment_status === "active"
    ? await computeEffectiveStaffPermissions(db, { id: userId, kind: "staff", roles: profile.roles, org: null }) : null;
  const custody_holds = await getStaffCustodyHolds(db, actor, userId);
  return { profile, invitations, handovers, open_work, unlinked_inspections, open_tickets, sessions, effective, custody_holds };
}
