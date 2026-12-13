import type { DB } from "../db";
import { lock } from "./common";

// Access rotation is not departure. Do not reassign or pause work,
// change the shared hardware key, or erase originals awaiting review.
type RotationReason = "staff_password_changed" | "staff_role_changed";

// Every affected staff-execution key and user row is already held by the
// caller. A supervisor may confirm a challenge issued by another employee.
// Lock ALL their challenges before ANY device, including in multi-user edits.
// A later update must not discover another challenge while holding a device.
export async function revokePersonalControls(db:DB,userIds:readonly string[],reason:RotationReason) {
  const people=[...new Set(userIds)].sort();
  const results=new Map<string,Awaited<ReturnType<typeof revokeLockedControls>>>();
  if (!people.length) return results;
  const challenges=await db.query<{id:string}>(
    `select id from capture_pairing_challenges
      where (issued_by=any($1::uuid[]) or claimed_by=any($1::uuid[])) and status in ('pending','claimed')
      order by id for update`,[people]);
  const challengeIds=challenges.rows.map(c=>c.id);
  const devices=await db.query<{device_id:string}>(
    `select device_id from device_control_leases where holder_user_id=any($1::uuid[]) and status='active'
      union select device_id from capture_control_sessions where operator_user_id=any($1::uuid[])
        and session_status in ('active','reconnecting','disconnected') and closed_at is null
      union select claimed_device_id from capture_pairing_challenges where id=any($2::uuid[]) and claimed_device_id is not null
      order by device_id`,[people,challengeIds]);
  for (const d of devices.rows) await lock(db,"device:"+d.device_id);
  for (const id of people) results.set(id,await revokeLockedControls(db,id,reason,challengeIds));
  return results;
}

export async function revokePersonalControl(db:DB,userId:string,reason:RotationReason) {
  return (await revokePersonalControls(db,[userId],reason)).get(userId)!;
}

async function revokeLockedControls(db:DB,userId:string,reason:RotationReason,challengeIds:string[]) {
  const challenges=await db.query(
    `update capture_pairing_challenges set status='cancelled'
      where id=any($2::uuid[]) and (issued_by=$1 or claimed_by=$1)
        and status in ('pending','claimed')`,[userId,challengeIds]);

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
