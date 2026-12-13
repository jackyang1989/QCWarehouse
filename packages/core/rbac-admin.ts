import { createHmac } from "node:crypto";
import { pepper } from "./crypto";
import { revokePersonalControl } from "./staff-personal-control";
import { z } from "zod";
import type { DB } from "../db";
import { audit, guard, hash, idempotent, lock, one, role, uuid, type Actor } from "./common";
import { emitCommunicationEvent } from "./communications";
import { requireStaffMfa } from "./auth";
import { ACTION_CATALOG, resolvePermissionsForRoles, STAFF_ROLES, type AuthzAction } from "./authz-contract";
import { staffTabs } from "./portal-routes";
import { deriveMobileCapabilities } from "./mobile-capabilities";

export const rbacRoleDraftSchema = z.object({
  role_code: z.string().trim().min(2).max(50).regex(/^[a-z][a-z0-9_]+$/),
  display_name_zh: z.string().trim().min(1).max(80),
  display_name_en: z.string().trim().min(1).max(80),
  permissions: z.array(z.string().trim().min(1).max(80)).min(1).max(100),
});

export const rbacAssignmentSchema = z.object({
  user_id: z.uuid().toLowerCase(),
  role_id: z.uuid().toLowerCase(),
  warehouse_scope: z.array(z.string().trim().min(1).max(80)).max(20).default([]),
});

// Keep the existing summary IDs, but only advertise real mobile capabilities.
// A catalog grant alone cannot enable preset-only receiving or stocktakes.
function mobileModules(roles: readonly string[], permissions: readonly string[]) {
  const capabilities = deriveMobileCapabilities(roles,permissions);
  const modules:string[] = [];
  if (capabilities.receiving_intake.enabled) modules.push("mobile_intake_scan");
  if (capabilities.inventory_putaway_move.enabled) modules.push("mobile_storage_move");
  if (capabilities.stocktake.enabled) modules.push("mobile_stocktake");
  if (capabilities.fixed_capture_station.enabled && permissions.includes("qc.execute")) modules.push("mobile_qc_capture");
  if (capabilities.fixed_capture_station.enabled && permissions.includes("qc.upload_evidence")) modules.push("mobile_photo_upload");
  if (capabilities.picking_packing.enabled || capabilities.outbound_handover.enabled) modules.push("mobile_pack_handover");
  if (capabilities.inbox_notifications.enabled) modules.push("mobile_inbox");
  return modules.sort();
}

function validateControlledPermissions(permissions: readonly string[]): AuthzAction[] {
  const unique = [...new Set(permissions)];
  for (const p of unique) {
    guard(
      Object.prototype.hasOwnProperty.call(ACTION_CATALOG, p),
      "UNKNOWN_PERMISSION_ACTION",
      `Permission '${p}' is not registered in server ACTION_CATALOG.`,
      422,
    );
  }
  return unique as AuthzAction[];
}

export async function listRbacRoles(db: Pick<DB, "query">, actor: Actor) {
  role(actor, "super_admin");
  const { rows } = await db.query(
    `select r.id, r.role_code, r.display_name_zh, r.display_name_en, r.is_system_preset,
            r.status, r.version, r.permissions, r.created_by, r.approved_by, r.updated_at,
            exists(select 1 from rbac_role_revisions rv where rv.role_id=r.id and rv.status='pending') as pending_review,
            (select count(*)::int from staff_custom_role_assignments a where a.role_id = r.id) as assigned_custom_count
     from rbac_roles r
     order by r.is_system_preset desc, r.role_code`,
  );
  // System grants are effective from the live authorization catalog, not
  // from the historical seed list recorded during the original migration.
  return {
    roles: rows.map((r) => r.is_system_preset ? { ...r, permissions: resolvePermissionsForRoles([r.role_code]) } : r),
    catalog_actions: Object.keys(ACTION_CATALOG),
    policies: Object.entries(ACTION_CATALOG).map(([code, policy]) => ({
      code, domain: policy.domain, mfa: "requiresMfa" in policy && policy.requiresMfa,
      sensitive: sensitive(code),
      warehouse: "requiresWarehouseScope" in policy && policy.requiresWarehouseScope,
      independent: "sodDistinctFromActorFields" in policy && Boolean(policy.sodDistinctFromActorFields?.length),
    })),
  };
}

export async function createCustomRbacRoleDraft(
  db: DB,
  actor: Actor,
  input: z.infer<typeof rbacRoleDraftSchema>,
  sessionHash: string,
) {
  role(actor, "super_admin");
  await requireStaffMfa(db, actor, sessionHash, 15);
  guard(
    !STAFF_ROLES.includes(input.role_code as (typeof STAFF_ROLES)[number]),
    "ROLE_CODE_RESERVED",
    `Preset role code '${input.role_code}' is reserved.`,
    409,
  );
  const validatedPerms = validateControlledPermissions(input.permissions);
  const id = uuid();
  const created = await one(
    db,
    `insert into rbac_roles(id, role_code, display_name_zh, display_name_en, is_system_preset, status, version, permissions, created_by)
     values($1, $2, $3, $4, false, 'draft', 1, $5::text[], $6)
     returning id, role_code, display_name_zh, display_name_en, is_system_preset, status, version, permissions, created_by`,
    [id, input.role_code, input.display_name_zh, input.display_name_en, validatedPerms, actor.id],
  );
  await audit(db, actor, "create_rbac_role_draft", "rbac_roles", id, {
    role_code: input.role_code,
    permissions_count: validatedPerms.length,
  });
  return created;
}

const reviewReason = z.string().trim().min(4).max(500);
export const rbacRevisionSchema = rbacRoleDraftSchema.omit({role_code:true}).extend({
  base_version: z.number().int().positive(),
  reason: reviewReason,
}).strict();
export const rbacRevisionDecisionSchema = z.strictObject({
  decision: z.enum(["approve", "reject", "withdraw"]),
  reason: reviewReason,
  impact_hash: z.string().regex(/^[0-9a-f]{64}$/),
});
type RevisionRequest = z.infer<typeof rbacRevisionSchema>;
type Decision = z.infer<typeof rbacRevisionDecisionSchema> & { revision_id: string };
type RoleSettings = { permissions: string[]; display_name_zh: string; display_name_en: string };
type RoleRecord = RoleSettings & { id: string; role_code: string; status: string; version: number; is_system_preset: boolean };
type Proposal = RoleSettings & {
  id: string; base_version: number; proposed_by: string; author: string; proposed_at: Date; reason: string;
};
type Grant = { role_id: string; warehouse_scope: string[]; permissions: string[] };
type Duty = { kind: string; id: string; site: string | null; state: string; generation: number };
type Member = {
  user_id: string; display_name: string; employee_no: string | null; status: string;
  warehouse_scope: string[]; assigned_at: Date; auth_version: number; enabled: boolean;
  preset_roles: string[]; profile_scope: string[]; grants: Grant[]; duties: Duty[];
};

function sensitive(code: string) {
  const policy = ACTION_CATALOG[code as AuthzAction];
  return !policy || ("requiresMfa" in policy && policy.requiresMfa) ||
    "sodDistinctFromActorFields" in policy || "sensitiveFields" in policy;
}

function warehouseAction(code: string) {
  const policy = ACTION_CATALOG[code as AuthzAction];
  return policy && "requiresWarehouseScope" in policy && policy.requiresWarehouseScope;
}

function grantDelta(before: string[], after: string[]) {
  return { added: after.filter(p => !before.includes(p)).sort(), removed: before.filter(p => !after.includes(p)).sort() };
}

const conflictDomains: Record<string, string[]> = {
  receiving: ["warehouse", "device", "media"], stocktake: ["warehouse", "device"],
  inspection: ["qc", "device", "media"], qa_review: ["qc", "report", "media"],
  packing: ["logistics", "warehouse", "device"], ticket: ["orders"],
};

// Review the live duty references, not only the number of employees. These
// references enter the digest; no customer data or task IDs enter the UI.
async function assignedMembers(db: Pick<DB, "query">, roleId: string) {
  return (await db.query<Member>(
    `select a.user_id, a.warehouse_scope, a.assigned_at, u.display_name, p.employee_no, u.status,
            u.auth_version, (u.status='active' and (p.user_id is null or
              (p.employment_status='active' and p.account_security_status='active'))) enabled,
            coalesce(p.allowed_warehouse_ids, '{}'::text[]) profile_scope,
            array(select sr.role from staff_roles sr where sr.user_id=u.id order by sr.role) preset_roles,
            coalesce((select jsonb_agg(jsonb_build_object('role_id',r.id,'version',r.version,
                    'warehouse_scope',g.warehouse_scope,'permissions',r.permissions) order by r.id)
               from staff_custom_role_assignments g join rbac_roles r on r.id=g.role_id and r.status='active'
              where g.user_id=u.id),'[]'::jsonb) grants,
            coalesce((select jsonb_agg(to_jsonb(w) order by w.kind,w.id) from (
              select d.task_domain kind,d.id,d.warehouse_id site,d.dispatch_status state,d.execution_generation generation
                from dispatch_work_items d where d.current_assignee_id=u.id and d.dispatch_status not in ('completed','cancelled')
              union all
              select d.task_domain,h.id,d.warehouse_id,h.status,h.to_generation
                from task_handovers h join dispatch_work_items d on d.id=h.work_item_id
               where h.status='pending_acceptance' and u.id in (h.from_user_id,h.to_user_id)
              union all
              select 'inspection',i.id,i.warehouse_id,i.state,i.execution_generation
                from inspection_tasks i where i.assignee_id=u.id and i.state in ('READY','ASSIGNED','IN_PROGRESS')
                 and not exists(select 1 from dispatch_work_items d where d.inspection_task_id=i.id
                                 and d.current_assignee_id=u.id and d.dispatch_status not in ('completed','cancelled'))
              union all
              select 'ticket',t.id,t.warehouse_id,t.state,t.revision from tickets t
               where t.assignee_id=u.id and t.state in ('open','waiting_internal','waiting_customer')
            ) w),'[]'::jsonb) duties
       from staff_custom_role_assignments a join users u on u.id=a.user_id
       left join staff_profiles p on p.user_id=u.id
      where a.role_id=$1 order by a.user_id`, [roleId])).rows;
}

function previewMember(member: Member, target: RoleRecord, proposal?: Proposal) {
  const {user_id, warehouse_scope, assigned_at, display_name, employee_no, status, enabled, duties} = member;
  const before = effectiveGrants(member.preset_roles, member.profile_scope, member.grants);
  const after = proposal ? effectiveGrants(member.preset_roles, member.profile_scope, member.grants.map(grant =>
    grant.role_id === target.id ? {...grant, permissions: proposal.permissions} : grant)) : before;
  const change = enabled ? grantDelta(before.permissions, after.permissions) : {added: [], removed: []};
  const removedDomains = new Set<string>(change.removed.map(code => ACTION_CATALOG[code as AuthzAction].domain));
  const work: Record<string, number> = {};
  for (const duty of duties) work[duty.kind] = (work[duty.kind] ?? 0) + 1;
  return {
    user_id, warehouse_scope, assigned_at, display_name, employee_no, status, enabled, work,
    warehouse_restricted: before.warehouse_restricted, effective_warehouses: before.allowed_warehouse_ids,
    scope_required: Boolean(proposal && !warehouse_scope.length && !member.profile_scope.length &&
      grantDelta(target.permissions,proposal.permissions).added.some(warehouseAction)),
    handover_required: duties.some(duty => conflictDomains[duty.kind]?.some(domain => removedDomains.has(domain))),
    ...change,
  };
}

// Bind the preview to this reviewer and a short review window. The signed
// digest covers all grants and duties, including changes with identical counts.
const reviewMinutes = 15;
function reviewHash(digest: string, actorId: string, minute: number) {
  return createHmac("sha256", pepper()).update(`role-impact:${actorId}:${minute}:${digest}`).digest("hex");
}

async function roleImpact(db: Pick<DB, "query">, roleId: string) {
  const target = await one<RoleRecord>(db,
    `select id,role_code,status,version,is_system_preset,permissions,display_name_zh,display_name_en
     from rbac_roles where id=$1`, [roleId]);
  const proposal = (await db.query<Proposal>(
    `select r.id,r.base_version,r.proposed_by,u.display_name author,r.proposed_at,r.reason,
            r.display_name_zh,r.display_name_en,r.permissions
       from rbac_role_revisions r join users u on u.id=r.proposed_by
      where r.role_id=$1 and r.status='pending'`, [roleId])).rows[0];
  const members = await assignedMembers(db,roleId);
  const assignments = members.map(m => previewMember(m,target,proposal));
  const delta = grantDelta(target.permissions,proposal?.permissions ?? target.permissions);
  const digest = proposal ? hash(JSON.stringify({
    target, proposal, members, assignments, delta,
    policies: [...new Set([...target.permissions,...proposal.permissions])].sort()
      .map(code => [code,ACTION_CATALOG[code as AuthzAction]]),
  })) : null;
  return {target, proposal, assignments, delta, digest};
}

export async function previewRbacRoleImpact(db: Pick<DB, "query">, actor: Actor, roleId: string) {
  role(actor, "super_admin");
  const {target, proposal, assignments, delta, digest} = await roleImpact(db,roleId);
  const versions = (await db.query(
    `select v.version, v.change_reason, v.created_at, v.permissions,
            author.display_name as author, approver.display_name as approver
       from rbac_role_versions v left join users author on author.id=v.changed_by
       left join users approver on approver.id=v.approved_by
      where v.role_id = $1 order by v.version desc`, [roleId])).rows;
  const decisions = (await db.query(
    `select r.id,r.status,r.base_version,r.display_name_zh,r.display_name_en,r.permissions,r.reason,
            r.proposed_at,r.decided_at,r.decision_reason,author.display_name author,reviewer.display_name reviewer
       from rbac_role_revisions r join users author on author.id=r.proposed_by
       join users reviewer on reviewer.id=r.decided_by where r.role_id=$1 order by r.decided_at desc,r.id`, [roleId])).rows;
  const minute = Math.floor(Date.now()/60_000);
  return {
    role_id: target.id, role_code: target.role_code, status: target.status, version: target.version,
    affected_staff_count: assignments.length, assignments, versions, decisions,
    permissions_count: target.permissions.length, high_risk_permissions: target.permissions.filter(sensitive),
    ...(proposal && digest ? {
      pending: {...proposal, ...delta, high_risk_permissions: proposal.permissions.filter(sensitive)},
      impact_hash: reviewHash(digest, actor.id, minute),
      impact_expires_at: new Date((minute + reviewMinutes)*60_000).toISOString(),
    } : {}),
  };
}

const pendingMessage = "Finish the pending role review before modifying the published role.";
const staleMessage = "The role or its impact changed. Reload and review it again.";

async function requireNoProposal(db: DB, roleId: string) {
  const pending = await db.query("select 1 from rbac_role_revisions where role_id=$1 and status='pending'",[roleId]);
  guard(!pending.rowCount, "ROLE_REVISION_PENDING", pendingMessage, 409);
}

async function proposeRole(
  db: DB, actor: Actor, target: RoleRecord, input: RevisionRequest,
) {
  guard(target.version===input.base_version, "ROLE_REVISION_STALE", staleMessage, 409);
  await requireNoProposal(db,target.id);
  const permissions = validateControlledPermissions(input.permissions).sort();
  const delta = grantDelta(target.permissions,permissions);
  guard(delta.added.length || delta.removed.length || input.display_name_en!==target.display_name_en ||
    input.display_name_zh!==target.display_name_zh,"ROLE_REVISION_UNCHANGED","Change the role name or grants before submitting.",422);
  const proposed = await one(db,
    `insert into rbac_role_revisions(role_id,base_version,display_name_zh,display_name_en,permissions,reason,proposed_by)
     values($1,$2,$3,$4,$5,$6,$7) returning id,role_id,base_version,status`,
    [target.id,target.version,input.display_name_zh,input.display_name_en,permissions,input.reason,actor.id]);
  await audit(db,actor,"propose_rbac_role_revision","rbac_roles",target.id,{
    revision_id: proposed.id, base_version: target.version, reason: input.reason, ...delta,
  });
  return proposed;
}

async function publishGrants(
  db: DB, actor: Actor, roleId: string, proposed: Proposal, reason: string, userIds: string[],
) {
  const permissions = validateControlledPermissions(proposed.permissions);
  const published = await one<{version:number; role_code:string}>(db,
    `update rbac_roles set display_name_zh=$2,display_name_en=$3,permissions=$4,
            approved_by=$5,version=version+1,updated_at=now()
      where id=$1 and status='active' and not is_system_preset and version=$6 returning role_code,version`,
    [roleId,proposed.display_name_zh,proposed.display_name_en,permissions,actor.id,proposed.base_version]);
  await db.query(
    `insert into rbac_role_versions(role_id,version,permissions,change_reason,changed_by,approved_by)
     values($1,$2,$3,$4,$5,$6)`,[roleId,published.version,permissions,reason,proposed.proposed_by,actor.id]);
  const changed = (await db.query<{id:string;auth_version:number}>(
    "update users set auth_version=auth_version+1,updated_at=now() where id=any($1::uuid[]) returning id,auth_version",
    [userIds])).rows.sort((a,b) => a.id.localeCompare(b.id));
  const sessions = await db.query(
    "update sessions set revoked_at=now() where user_id=any($1::uuid[]) and revoked_at is null",[userIds]);
  for (const member of changed) {
    const controls = await revokePersonalControl(db,member.id,"staff_role_changed");
    await audit(db,actor,"apply_rbac_role_revision","users",member.id,{
      role_id: roleId, revision_id: proposed.id, version: published.version, controls,
    });
    await emitCommunicationEvent(db,{
      sourceKind:"security_alert", eventType:"staff.role_changed", entityType:"users", entityId:member.id,
      entityVersion:member.auth_version, dedupeKey:`staff.role_changed:revision:${member.id}:${proposed.id}`,
      metadata:{action:"revise",role_id:roleId,role_code:published.role_code,version:published.version},
      createdBy:actor.id, channels:["in_app"], recipients:[{userId:member.id,kind:"staff"}],
    });
  }
  return {version: published.version, affected_users: changed.length, revoked_sessions: sessions.rowCount ?? 0};
}

async function decideRole(db: DB, actor: Actor, roleId: string, input: Decision) {
  const {target, proposal, assignments, digest} = await roleImpact(db,roleId);
  guard(proposal && digest && proposal.id===input.revision_id && proposal.base_version===target.version,
    "ROLE_REVISION_STALE",staleMessage,409);
  guard((input.decision==="withdraw")===(proposal.proposed_by===actor.id),
    "SELF_REVIEW_FORBIDDEN","Only the author may withdraw. A different administrator must review.",403);
  const minute = Math.floor(Date.now()/60_000);
  guard(Array.from({length:reviewMinutes},(_,n)=>minute-n).some(slot=>reviewHash(digest,actor.id,slot)===input.impact_hash),
    "ROLE_REVISION_STALE",staleMessage,409);

  let publication;
  if (input.decision==="approve") {
    guard(!assignments.some(a=>a.user_id===actor.id || a.user_id===proposal.proposed_by),
      "SELF_GRANT_FORBIDDEN","The author and reviewer cannot be recipients of the revised role.",403);
    guard(!assignments.some(a=>a.scope_required),"ROLE_REVISION_SCOPE_REQUIRED",
      "Specify each affected employee's warehouse scope before approving.",409);
    guard(!assignments.some(a=>a.handover_required),"ROLE_REVISION_HANDOVER_REQUIRED",
      "Hand over affected open duties before approving this change.",409);
    publication = await publishGrants(db,actor,roleId,proposal,input.reason,assignments.map(m=>m.user_id));
  }
  const status = {approve:"approved",reject:"rejected",withdraw:"withdrawn"}[input.decision];
  const result = await one(db,
    `update rbac_role_revisions set status=$2,decided_by=$3,decision_reason=$4,impact_hash=$5,decided_at=clock_timestamp()
      where id=$1 and status='pending' returning id,role_id,base_version,status`,
    [proposal.id,status,actor.id,input.reason,input.impact_hash]);
  await audit(db,actor,"decide_rbac_role_revision","rbac_roles",roleId,{
    revision_id:proposal.id, status, reason:input.reason, impact_hash:input.impact_hash,
    before:target, proposal, ...publication,
    members:assignments.map(a=>({user_id:a.user_id,scope:a.warehouse_scope,warehouses:a.effective_warehouses,
      restricted:a.warehouse_restricted,added:a.added,removed:a.removed,work:a.work})),
  });
  return {...result,...publication};
}

export async function writeRoleRevision(
  db: DB, actor: Actor, roleId: string, input: RevisionRequest | Decision, key: string, sessionHash: string,
) {
  role(actor,"super_admin");
  roleId = roleId.toLowerCase();
  // Assignment, withdrawal and legacy re-publication share the same role lock.
  // Take all personal execution locks in stable order before users or sessions,
  // including the acting owner; never lock actor first and then another owner.
  await lock(db,"rbac_role:"+roleId);
  const members = (await db.query<{user_id:string}>(
    "select user_id from staff_custom_role_assignments where role_id=$1",[roleId])).rows.map(r=>r.user_id);
  const people = [...new Set([actor.id, ...members])].sort();
  for (const id of people) await lock(db,"staff-execution:"+id);
  await db.query("select id from users where id=any($1::uuid[]) order by id for no key update",[people]);
  // The request body and locks can outlive a session, its owner grant or MFA.
  // Replay is authorized before reading any cached idempotency response.
  const session = await db.query(
    `select 1 from sessions s join users u on u.id=s.user_id
      where s.user_id=$1 and s.token_hash=$2 and s.kind='staff' and s.revoked_at is null
        and s.expires_at>clock_timestamp() and s.auth_version=u.auth_version and u.status='active'
      for share of s`,[actor.id,sessionHash]);
  guard(session.rowCount,"SIGN_IN_REQUIRED","Sign in to continue.",401);
  const owner = await db.query(`select 1 from staff_roles sr left join staff_profiles sp on sp.user_id=sr.user_id
    where sr.user_id=$1 and sr.role='super_admin'
      and (sp.user_id is null or (sp.employment_status='active' and sp.account_security_status='active'))
    for share of sr`,[actor.id]);
  guard(owner.rowCount,"FORBIDDEN","Current owner access required.",403);
  await requireStaffMfa(db,actor,sessionHash,15,"statement");
  const operation = "revision_id" in input ? input.revision_id : "create";
  return idempotent(db,actor.id+":rbac-revision:"+roleId+":"+operation,key,input,async()=>{
    const target = await one<RoleRecord>(db,
      `select id,role_code,version,permissions,status,is_system_preset,display_name_zh,display_name_en
         from rbac_roles where id=$1 for update`, [roleId]);
    guard(!target.is_system_preset,"PRESET_ROLE_LOCKED","Preset roles cannot be revised.",409);
    guard(target.status==="active","ROLE_NOT_ACTIVE","Only published roles may be revised.",409);
    if ("revision_id" in input) return decideRole(db,actor,roleId,input);
    guard(!members.includes(actor.id),"SELF_GRANT_FORBIDDEN","Cannot revise a role assigned to yourself.",403);
    return proposeRole(db,actor,target,input);
  });
}

export async function publishRbacRole(db: DB, actor: Actor, roleId: string, reason: string, sessionHash: string) {
  role(actor, "super_admin");
  await requireStaffMfa(db, actor, sessionHash, 15);
  roleId = roleId.toLowerCase();
  await lock(db, `rbac_role:${roleId}`);
  const target = await one<{
    id: string;
    role_code: string;
    is_system_preset: boolean;
    status: string;
    version: number;
    permissions: string[];
    created_by: string | null;
  }>(
    db,
    "select id, role_code, is_system_preset, status, version, permissions, created_by from rbac_roles where id = $1 for update",
    [roleId],
  );
  guard(!target.is_system_preset, "PRESET_ROLE_LOCKED", "System preset roles cannot be rewritten via custom publish.", 409);
  guard(target.status !== "archived", "ROLE_ARCHIVED", "Archived roles cannot be published.", 409);
  guard(!target.created_by || target.created_by !== actor.id, "SELF_REVIEW_FORBIDDEN", "Role author cannot independently publish their own custom role draft.", 403);

  await requireNoProposal(db,roleId);
  const nextVersion = target.status === "draft" ? target.version : target.version + 1;
  const published = await one(
    db,
    `update rbac_roles
     set status = 'active', version = $2, approved_by = $3, updated_at = now()
     where id = $1
     returning id, role_code, status, version, permissions, approved_by`,
    [roleId, nextVersion, actor.id],
  );
  await db.query(
    `insert into rbac_role_versions(id, role_id, version, permissions, change_reason, changed_by, approved_by)
     values($1, $2, $3, $4::text[], $5, $6, $7)
     on conflict (role_id, version) do nothing`,
    [uuid(), roleId, nextVersion, target.permissions, reason, target.created_by ?? actor.id, actor.id],
  );

  // Revoke active PC & mobile sessions cleanly for every assigned staff member upon publish (§87.2/87.5).
  const affectedUsers = (
    await db.query<{ user_id: string }>(
      "select user_id from staff_custom_role_assignments where role_id = $1",
      [roleId],
    )
  ).rows.map((r) => r.user_id);
  if (affectedUsers.length) {
    await db.query("update users set auth_version = auth_version + 1, updated_at = now() where id = any($1::uuid[])", [affectedUsers]);
    await db.query("update sessions set revoked_at = now() where user_id = any($1::uuid[]) and revoked_at is null", [affectedUsers]);
  }
  await audit(db, actor, "publish_rbac_role", "rbac_roles", roleId, {
    role_code: target.role_code,
    version: nextVersion,
    affected_users: affectedUsers.length,
  });
  return published;
}

export async function archiveRbacRole(db: DB, actor: Actor, roleId: string, sessionHash: string) {
  role(actor, "super_admin");
  await requireStaffMfa(db, actor, sessionHash, 15);
  roleId = roleId.toLowerCase();
  await lock(db, `rbac_role:${roleId}`);
  const target = await one<{ id: string; role_code: string; is_system_preset: boolean }>(
    db,
    "select id, role_code, is_system_preset from rbac_roles where id = $1 for update",
    [roleId],
  );
  guard(!target.is_system_preset, "PRESET_ROLE_LOCKED", "Cannot archive preset system roles.", 409);
  await requireNoProposal(db,roleId);
  const assignedCount = (
    await db.query("select 1 from staff_custom_role_assignments where role_id = $1 limit 1", [roleId])
  ).rowCount;
  guard(!assignedCount, "ROLE_IN_USE", "Remove active staff assignments before archiving this role.", 409);

  const archived = await one(
    db,
    "update rbac_roles set status = 'archived', updated_at = now() where id = $1 returning id, role_code, status",
    [roleId],
  );
  await audit(db, actor, "archive_rbac_role", "rbac_roles", roleId, { role_code: target.role_code });
  return archived;
}

export async function assignCustomRoleToStaff(
  db: DB,
  actor: Actor,
  input: z.infer<typeof rbacAssignmentSchema>,
  sessionHash: string,
) {
  role(actor, "super_admin");
  await requireStaffMfa(db, actor, sessionHash, 15);
  await lock(db, `rbac_role:${input.role_id}`);
  const roleRow = await one<{ id: string; role_code: string; status: string; is_system_preset: boolean }>(
    db,
    "select id, role_code, status, is_system_preset from rbac_roles where id = $1 for update",
    [input.role_id],
  );
  guard(
    !roleRow.is_system_preset,
    "PRESET_ROLE_LOCKED",
    "System preset roles cannot be assigned via custom role assignments.",
    409,
  );
  guard(roleRow.status === "active", "ROLE_NOT_ACTIVE", "Only active RBAC roles can be assigned.", 409);
  const staffMeta = await one<{
    id: string;
    user_status: string;
    is_staff: boolean;
    employment_status: string | null;
  }>(
    db,
    `select u.id, u.status as user_status,
            (exists(select 1 from staff_profiles where user_id = u.id) or exists(select 1 from staff_roles where user_id = u.id)) as is_staff,
            (select sp.employment_status from staff_profiles sp where sp.user_id = u.id) as employment_status
     from users u where u.id = $1 for update`,
    [input.user_id],
  );
  guard(input.user_id !== actor.id, "SELF_GRANT_FORBIDDEN", "You cannot grant a custom role to yourself.", 403);
  guard(staffMeta.is_staff, "NOT_STAFF_ACCOUNT", "Custom RBAC roles can only be assigned to staff accounts.", 422);
  guard(
    staffMeta.user_status === "active" && (staffMeta.employment_status === null || staffMeta.employment_status === "active"),
    "STAFF_OFFBOARDED",
    "Cannot assign custom RBAC roles to an offboarded or disabled staff account.",
    409,
  );

  await db.query(
    `insert into staff_custom_role_assignments(user_id, role_id, warehouse_scope, assigned_by)
     values($1, $2, $3::text[], $4)
     on conflict (user_id, role_id) do update set warehouse_scope = excluded.warehouse_scope, assigned_by = excluded.assigned_by, assigned_at = now()`,
    [input.user_id, input.role_id, input.warehouse_scope, actor.id],
  );
  const authRow = await one<{ auth_version: number }>(
    db,
    "update users set auth_version = auth_version + 1, updated_at = now() where id = $1 returning auth_version",
    [input.user_id],
  );
  await db.query("update sessions set revoked_at = now() where user_id = $1 and revoked_at is null", [input.user_id]);

  await audit(db, actor, "assign_custom_rbac_role", "users", input.user_id, {
    role_id: input.role_id,
    role_code: roleRow.role_code,
    warehouse_scope: input.warehouse_scope,
  });
  await emitCommunicationEvent(db, {
    sourceKind: "security_alert",
    eventType: "staff.role_changed",
    entityType: "users",
    entityId: input.user_id,
    entityVersion: authRow.auth_version,
    dedupeKey: `staff.role_changed:assign:${input.user_id}:${input.role_id}:v${authRow.auth_version}`,
    metadata: { action: "assign", role_id: input.role_id, role_code: roleRow.role_code, auth_version: authRow.auth_version },
    createdBy: actor.id,
    channels: ["in_app"],
    recipients: [{ userId: input.user_id, kind: "staff" }],
  });
  return { user_id: input.user_id, role_id: input.role_id, role_code: roleRow.role_code, session_revoked: true };
}

export async function removeCustomRoleFromStaff(
  db: DB,
  actor: Actor,
  userId: string,
  roleId: string,
  sessionHash: string,
) {
  role(actor, "super_admin");
  await requireStaffMfa(db, actor, sessionHash, 15);
  roleId = roleId.toLowerCase();
  await lock(db, `rbac_role:${roleId}`);
  const removed = await db.query("delete from staff_custom_role_assignments where user_id = $1 and role_id = $2", [userId, roleId]);
  guard(removed.rowCount, "ROLE_NOT_ASSIGNED", "There is no current assignment to revoke.", 409);
  const authRow = await one<{ auth_version: number }>(
    db,
    "update users set auth_version = auth_version + 1, updated_at = now() where id = $1 returning auth_version",
    [userId],
  );
  await db.query("update sessions set revoked_at = now() where user_id = $1 and revoked_at is null", [userId]);
  await audit(db, actor, "remove_custom_rbac_role", "users", userId, { role_id: roleId });
  await emitCommunicationEvent(db, {
    sourceKind: "security_alert",
    eventType: "staff.role_changed",
    entityType: "users",
    entityId: userId,
    entityVersion: authRow.auth_version,
    dedupeKey: `staff.role_changed:remove:${userId}:${roleId}:v${authRow.auth_version}`,
    metadata: { action: "remove", role_id: roleId, auth_version: authRow.auth_version },
    createdBy: actor.id,
    channels: ["in_app"],
    recipients: [{ userId, kind: "staff" }],
  });
  return { removed: true, session_revoked: true };
}

function effectiveGrants(roles:string[], profileWarehouses:string[], customRows: Pick<Grant,"permissions" | "warehouse_scope">[]) {
  const presetPerms = resolvePermissionsForRoles(roles);
  const effectivePerms = new Set<string>(presetPerms);
  for (const row of customRows) {
    for (const p of row.permissions) {
      if (Object.prototype.hasOwnProperty.call(ACTION_CATALOG, p)) {
        effectivePerms.add(p);
      }
    }
  }

  // Strict warehouse intersection across profile and non-empty custom role scopes (without expanding back if intersection becomes empty).
  let allowedWarehouses = [...new Set(profileWarehouses)];
  let hasWarehouseConstraint = allowedWarehouses.length > 0;
  for (const row of customRows) {
    if (row.warehouse_scope.length > 0) {
      if (!hasWarehouseConstraint) {
        allowedWarehouses = [...new Set(row.warehouse_scope)];
        hasWarehouseConstraint = true;
      } else {
        allowedWarehouses = allowedWarehouses.filter((w) => row.warehouse_scope.includes(w));
      }
    }
  }

  return {permissions:[...effectivePerms].sort(), allowed_warehouse_ids:allowedWarehouses, warehouse_restricted:hasWarehouseConstraint};
}

/**
 * Single authoritative effective permission source for PC navigation + mobile portal + API guards (§87.2/87.5):
 * combines preset roles + active custom roles and intersects explicit warehouse scopes without expanding across roles.
 */
export async function computeEffectiveStaffPermissions(db: Pick<DB, "query">, actor: Actor) {
  guard(actor.kind === "staff", "FORBIDDEN", "Staff session required.", 403);
  const customRows = (
    await db.query<{ permissions: string[]; warehouse_scope: string[] }>(
      `select r.permissions, a.warehouse_scope
       from staff_custom_role_assignments a
       join rbac_roles r on r.id = a.role_id
       where a.user_id = $1 and r.status = 'active'`,
      [actor.id],
    )
  ).rows;
  const profileRow = (
    await db.query<{ allowed_warehouse_ids: string[] }>(
      "select allowed_warehouse_ids from staff_profiles where user_id = $1",
      [actor.id],
    )
  ).rows[0];

  const grants = effectiveGrants(actor.roles,profileRow?.allowed_warehouse_ids ?? [],customRows);
  return {
    user_id: actor.id,
    preset_roles: actor.roles,
    ...grants,
    pc_navigation: {
      admin_tabs: staffTabs("admin", actor.roles, grants.permissions).map(([path]) => path),
      warehouse_tabs: staffTabs("warehouse", actor.roles, grants.permissions).map(([path]) => path),
    },
    mobile_modules: mobileModules(actor.roles, grants.permissions),
  };
}

/**
 * Enforce preset role OR active custom RBAC permission (TASK-180) consistently across API handlers.
 */
export async function requireStaffPermission(
  db: Pick<DB, "query">,
  actor: Actor,
  action: AuthzAction,
) {
  const effective = await computeEffectiveStaffPermissions(db, actor);
  guard(
    effective.permissions.includes(action),
    "FORBIDDEN",
    `Permission '${action}' is required for this operation.`,
    403,
  );
  return effective;
}
