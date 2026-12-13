import { z } from "zod";
import type { DB } from "../db";
import { passwordHash, staffCredentialThrottle, verifyStaffPassword } from "./auth";
import { audit, guard, lock, one, uuid, type Actor } from "./common";
import { emitCommunicationEvent } from "./communications";
import { unseal } from "./crypto";
import { staffAcceptInviteSchema, verifyTotpHex } from "./staff-lifecycle";

export const staffPasswordChangeSchema = z.strictObject({
  current_password:z.string().min(1).max(256),
  new_password:staffAcceptInviteSchema.shape.password,
  totp_code:staffAcceptInviteSchema.shape.totp_code,
}).refine(b=>b.current_password!==b.new_password,{message:"Choose a different new password."});

// The request actor was resolved before reading the body. A credential-issuing
// write must still belong to that live session after waiting for a rotation,
// even if this exact request has a cached idempotency response.
export async function lockStaffControlSession(db:DB,actor:Actor,sessionHash:string) {
  guard(actor.kind==="staff","FORBIDDEN","This action requires staff permission.",403);
  await lock(db,"staff-execution:"+actor.id);
  const valid=await db.query(
    `select 1 from sessions s join users u on u.id=s.user_id
       where s.token_hash=$1 and s.user_id=$2 and s.kind='staff' and s.revoked_at is null
         and s.expires_at>clock_timestamp() and s.auth_version=u.auth_version and u.status='active'`,
    [sessionHash,actor.id]);
  guard(valid.rowCount===1,"SIGN_IN_REQUIRED","Sign in to continue.",401);
}

// This is credential rotation, not departure. Do not reassign or pause work,
// change the shared hardware key, or erase originals awaiting review.
async function revokePersonalControl(db:DB,userId:string) {
  const reason="staff_password_changed";
  // Confirmation locks its challenge before the device, including when the
  // issuing employee differs from the person completing the pairing.
  const challenges=await db.query(
    `update capture_pairing_challenges set status='cancelled'
      where (issued_by=$1 or claimed_by=$1) and status in ('pending','claimed')`,[userId]);
  const devices=await db.query<{device_id:string}>(
    `select device_id from device_control_leases where holder_user_id=$1 and status='active'
       union select device_id from capture_control_sessions where operator_user_id=$1
         and session_status in ('active','reconnecting','disconnected') and closed_at is null
       order by device_id`,[userId]);
  for(const d of devices.rows) await lock(db,"device:"+d.device_id);

  // paired_by alone is history, not current control. Never break a pairing
  // being used by a different inspector after a supervisor takeover.
  const pairings=await db.query(
    `update capture_device_pairings p
        set status='revoked',unpaired_by=$1,unpaired_at=now(),unpair_reason=$2,updated_at=now()
      where p.status='active' and p.paired_by=$1 and exists (
        select 1 from capture_control_sessions c join device_control_leases l on l.id=c.control_lease_id
         where c.pairing_id=p.id and c.operator_user_id=$1 and c.device_id=p.device_id
           and c.session_status in ('active','reconnecting') and c.closed_at is null
           and c.device_auth_generation=p.device_auth_generation and c.warehouse_id=p.warehouse_id
           and l.holder_user_id=$1 and l.status='active' and l.device_id=p.device_id
           and l.auth_generation=p.device_auth_generation)`,[userId,reason]);
  const sessions=await db.query<{id:string}>(
    `update capture_control_sessions
        set session_status='revoked',session_version=session_version+1,control_channel_state='disconnected',
            preview_channel_state='disconnected',closed_at=now(),close_reason=$2,updated_at=now()
      where operator_user_id=$1 and session_status in ('active','reconnecting','disconnected') and closed_at is null
      returning id`,[userId,reason]);
  if(sessions.rows.length) {
    // Serialize with stop/cancel in device → command → batch order. Match the
    // precise control lease, never a creator's older photos or the next holder.
    const ids=sessions.rows.map(s=>s.id);
    await db.query(
      `with cancelled as (
         update capture_commands c set command_status='cancelled',cancelled_at=now(),cancelled_by=$1,cancel_reason=$3
          from capture_control_sessions s
         where s.id=any($2::uuid[]) and s.device_id=c.device_id and s.control_lease_id=c.control_lease_id
           and c.command_issuer_user_id=$1 and c.command_status in ('issued','acknowledged')
           and exists(select 1 from capture_burst_batches b where b.session_id=s.id and b.parent_command_id=c.id
             and b.device_id=c.device_id and b.batch_status='running')
         returning c.id,s.id session_id,c.device_id)
       insert into capture_command_events (command_id,session_id,device_id,event_type,actor_user_id,details_json)
          select id,session_id,device_id,'cancelled',$1,jsonb_build_object('reason',$3::text) from cancelled`,
      [userId,ids,reason]);
    await db.query(`update capture_burst_batches set batch_status='stopped',stopped_by=$1,stopped_at=now(),updated_at=now()
      where session_id=any($2::uuid[]) and batch_status='running'`,[userId,ids]);
  }
  const mobile=await db.query(
    `update mobile_terminal_sessions set status='revoked',ended_at=now(),end_reason=$2,updated_at=now()
      where user_id=$1 and status='active'`,[userId,reason]);
  const leases=await db.query(
    `update device_control_leases set status='revoked',ended_at=now(),end_reason=$2
      where holder_user_id=$1 and status='active'`,[userId,reason]);
  const tasks=await db.query(
    `update task_execution_leases set status='revoked',ended_at=now(),end_reason=$2
      where holder_user_id=$1 and status='active'`,[userId,reason]);
  return {challenges:challenges.rowCount,pairings:pairings.rowCount,capture_controls:sessions.rowCount,
    mobile_terminals:mobile.rowCount,device_leases:leases.rowCount,task_leases:tasks.rowCount};
}

export async function changeStaffPassword(
  db:DB,actor:Actor,input:z.infer<typeof staffPasswordChangeSchema>,sessionHash:string,
) {
  guard(actor.kind==="staff","FORBIDDEN","Staff session required.",403);
  const account=(await db.query<{address:string}>(
    `select lower(e.normalized_email::text) address from user_emails e
       left join staff_profiles p on p.user_id=e.user_id
      where e.user_id=$1 and e.login_enabled and e.verified_at is not null
        and (p.user_id is null or lower(p.work_email)=lower(e.normalized_email::text))
      order by e.is_primary desc,e.id limit 1`,[actor.id])).rows[0];
  guard(account,"STAFF_CREDENTIALS_REQUIRED","Sign in with an activated staff account.",403);
  const bucket=await staffCredentialThrottle(db,account.address);
  await lock(db,"staff-execution:"+actor.id);
  const user=await one<{status:string;auth_version:number;password_hash:string|null;mfa_secret_enc:string|null}>(
    db,`select status,auth_version,password_hash,mfa_secret_enc from users where id=$1 for no key update`,[actor.id]);
  const current=await db.query(
    `select s.id from sessions s
       join user_emails e on e.user_id=s.user_id and e.login_enabled and e.verified_at is not null and lower(e.normalized_email::text)=$4
       left join staff_profiles p on p.user_id=s.user_id
      where s.token_hash=$1 and s.user_id=$2 and s.kind='staff' and s.revoked_at is null
        and s.expires_at>clock_timestamp() and s.auth_version=$3
        and exists(select 1 from staff_roles r where r.user_id=s.user_id)
        and ((p.employment_status in ('active','on_leave') and p.account_security_status='active'
            and p.mfa_enrolled_at is not null and lower(p.work_email)=$4::text)
          or (p.user_id is null and not exists(select 1 from account_security_events a
            where a.user_id=s.user_id and a.kind='staff_offboarded')))
      for no key update of s`,[sessionHash,actor.id,user.auth_version,account.address]);
  guard(user.status==="active" && current.rowCount===1,"SIGN_IN_REQUIRED","Sign in to continue.",401);

  // A fresh session (including recovery-code sign-in) does not replace either
  // factor. The same TOTP counter cannot be used to log in and change password.
  const verified=verifyStaffPassword(user.password_hash,input.current_password);
  const step=verified && user.mfa_secret_enc
    ? verifyTotpHex(unseal(Buffer.from(user.mfa_secret_enc,"base64url")),input.totp_code) : null;
  const consumed=step!==null && await db.query(
    `insert into idempotency_keys(scope,key,request_hash) values($1,$2,'totp') on conflict do nothing`,
    ["mfa:"+actor.id,String(step)]);
  if(!consumed || consumed.rowCount!==1) {
    await db.query(`insert into account_security_events(user_id,actor_id,kind,outcome,request_id)
      values($1,$1,$2,'denied',$3)`,[actor.id,bucket,uuid()]);
    await audit(db,actor,"staff_password_change_denied","users",actor.id);
    return false; // Commit denial history. The HTTP layer returns the generic error.
  }

  const next=await one<{auth_version:number}>(db,
    `update users set password_hash=$2,auth_version=auth_version+1,updated_at=now() where id=$1 returning auth_version`,
    [actor.id,passwordHash(input.new_password)]);
  const revoked=await db.query(`update sessions set revoked_at=now() where user_id=$1 and revoked_at is null`,[actor.id]);
  const control=await revokePersonalControl(db,actor.id);
  await db.query(`insert into account_security_events(user_id,actor_id,kind,outcome,request_id)
    values($1,$1,'staff_password_changed','succeeded',$2)`,[actor.id,uuid()]);
  await audit(db,actor,"staff_password_changed","users",actor.id,{revoked_sessions:revoked.rowCount,...control});
  const notice=await emitCommunicationEvent(db,{
    sourceKind:"security_alert",eventType:"staff.password_changed",templateCode:"staff.password_changed",
    entityType:"users",entityId:actor.id,entityVersion:next.auth_version,createdBy:actor.id,
    dedupeKey:`staff.password_changed:${actor.id}:v${next.auth_version}`,
    channels:["in_app"],recipients:[{userId:actor.id,kind:"staff"}],
  });
  guard(notice.notification_id,"SECURITY_NOTICE_REQUIRED","The security notification could not be recorded.",409);
  return true;
}
