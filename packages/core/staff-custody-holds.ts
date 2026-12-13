import type { DB } from "../db";
import { guard, lock, one, role, type Actor } from "./common";

// Device custody creation and the departure check share the per-employee
// transaction gate. Supervisors recovering frozen originals are not actors
// in these live-control methods and continue through the existing recovery flow.
export async function lockActiveDeviceOperator(db: DB, actor: Actor) {
  await lock(db,`staff-execution:${actor.id}`);
  const account = await one<{status:string}>(db,"select status from users where id=$1",[actor.id]);
  guard(account.status==="active","STAFF_INACTIVE","Only active staff may take device control or register an original.",409);
}

export type StaffCustodyHolds = {
  active_devices: { warehouse_code: string; device_code: string; kind: "control_lease" | "paired_session" }[];
  open_uploads: {
    warehouse_code: string;
    device_code: string | null;
    kind: "pending_upload" | "pending_verification" | "quarantined" | "manual_review";
    count: number;
  }[];
};

// Detail/preflight only, for the same super-admin as getStaffDetail. One
// snapshot; no device authority and no assumption that offline files have
// been registered or that an empty result proves physical handover.
export async function getStaffCustodyHolds(db: Pick<DB, "query">, actor: Actor, userId: string) {
  role(actor, "super_admin");
  return one<StaffCustodyHolds>(db, `
    with devices as (
      select w.warehouse_code, d.device_code,
        case when exists (
          select 1 from capture_control_sessions s join capture_device_pairings p on p.id=s.pairing_id
          where s.control_lease_id=l.id and s.operator_user_id=l.holder_user_id
            and s.device_id=d.id and s.warehouse_id=d.warehouse_id and s.device_auth_generation=d.auth_generation
            and s.session_status in ('active','reconnecting') and s.closed_at is null
            and p.device_id=d.id and p.warehouse_id=d.warehouse_id and p.device_auth_generation=d.auth_generation
            and p.status='active' and p.workstation_id=s.workstation_id
        ) then 'paired_session' else 'control_lease' end kind
      from device_control_leases l join warehouse_devices d on d.id=l.device_id
      join warehouses w on w.id=d.warehouse_id
      where l.holder_user_id=$1 and l.status='active' and l.ended_at is null and l.expires_at>now()
        and d.approval_status='approved' and l.auth_generation=d.auth_generation
    ), uploads as (
      -- Reconnect can replace the session owner and lease in place. Attribute
      -- to the original registrant, never the new holder or recovery uploader.
      -- Rotation/revocation ends control, not custody of an earlier original.
      select w.warehouse_code, d.device_code, case
        when d.id is null or c.id is null or s.id is null or l.id is null
          or (c.work_item_id is not null and wi.id is null)
          or (q.evidence_id is not null and q.evidence_id is distinct from e.id)
          or (e.id is not null and (e.command_id is distinct from q.command_id
            or e.capture_responsible_user_id is distinct from q.created_by
            or e.original_sha256<>q.expected_sha256 or e.original_size_bytes<>q.file_size_bytes))
          then 'manual_review'
        when q.queue_state='quarantined' or e.processing_state='quarantined' then 'quarantined'
        when e.processing_state='failed' then 'manual_review'
        when q.queue_state='server_verifying' or e.processing_state in ('uploaded_unverified','scanning','processing','ready')
          then 'pending_verification'
        when c.frozen_business_snapshot ? 'commercial_video' or c.capture_params->>'browser_video'='true'
          then 'manual_review'
        else 'pending_upload'
      end kind
      from capture_local_upload_queue_items q join warehouses w on w.id=q.warehouse_id
      left join warehouse_devices d on d.id=q.device_id and d.warehouse_id=q.warehouse_id
      left join capture_commands c on c.id=q.command_id and c.capture_responsible_user_id=q.created_by
        and c.device_id=q.device_id and c.warehouse_id=q.warehouse_id and c.device_auth_generation=q.device_auth_generation
        and c.capture_mode=q.file_kind and c.source_type in ('pc_remote_mobile','mobile_local_capture','pc_camera_capture')
      left join dispatch_work_items wi on wi.id=c.work_item_id and wi.warehouse_id=q.warehouse_id
      left join capture_control_sessions s on s.id=q.session_id and s.control_lease_id=c.control_lease_id
        and s.operator_user_id=q.created_by and s.device_id=q.device_id and s.warehouse_id=q.warehouse_id
        and s.device_auth_generation=q.device_auth_generation
      left join device_control_leases l on l.id=c.control_lease_id and l.holder_user_id=q.created_by
        and l.device_id=q.device_id and l.auth_generation=q.device_auth_generation
      left join media_evidence_records e on e.capture_key=q.capture_key and e.device_id=q.device_id and e.warehouse_id=q.warehouse_id
      where q.created_by=$1 and q.queue_state not in ('ready_verified','cleanup_eligible','cleaned_on_device')
        and e.processing_state is distinct from 'cancelled'
    ), grouped as (
      select warehouse_code, device_code, kind, count(*)::int as count
      from uploads group by warehouse_code, device_code, kind
    )
    select coalesce((select jsonb_agg(d order by warehouse_code, device_code) from devices d), '[]'::jsonb) active_devices,
      coalesce((select jsonb_agg(g order by warehouse_code, device_code, kind) from grouped g), '[]'::jsonb) open_uploads
  `, [userId]);
}
