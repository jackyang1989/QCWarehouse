import { z } from "zod";
import type { DB } from "../db";
import { audit, guard, lock, one, role, type Actor } from "./common";
import { authorizeEvidenceUpload, authorizeEvidenceUploadSchema } from "./capture-evidence";
import { assertWarehouseAccess } from "./label-templates";
import { inspectionTaskWarehouse } from "./inspection-queue";
import { requireStaffPermission } from "./rbac-admin";

export const recoveryUploadSchema=z.object({
  sha256:z.string().regex(/^[a-f0-9]{64}$/), size_bytes:z.number().int().positive(),
  reason:z.string().trim().min(4).max(400),
}).strict();

// A supervisor may transport an already recorded original. This is NOT a
// replacement camera session, a new command, or permission to publish it.
export async function authorizeShiftRecovery(db:DB,actor:Actor,id:string,input:z.infer<typeof recoveryUploadSchema>) {
  role(actor,"warehouse_admin","super_admin");
  await requireStaffPermission(db,actor,"capture_channel.control");
  await lock(db,"capture-recovery:"+id);
  const q=await one(db,`select q.id,q.warehouse_id,q.device_id,q.capture_key,q.command_id,q.device_auth_generation,
      q.created_by,q.file_size_bytes,q.file_kind,q.mime_type,q.expected_sha256,q.queue_state,
      d.auth_generation,d.approval_status,c.source_type,c.evidence_purpose,c.capture_mode,
      c.inspection_task_id,c.execution_generation,c.command_status,c.capture_responsible_user_id,
      c.frozen_business_snapshot ? 'commercial_video' or c.capture_params->>'browser_video'='true' restricted_video,
      (c.id is not null and c.device_auth_generation=q.device_auth_generation and c.device_id=q.device_id
        and c.warehouse_id=q.warehouse_id and c.capture_responsible_user_id=q.created_by
        and c.control_lease_id=s.control_lease_id and s.device_id=q.device_id and s.warehouse_id=q.warehouse_id
        and s.device_auth_generation=q.device_auth_generation and s.operator_user_id=q.created_by
        and (c.work_item_id is null or (w.id is not null and w.warehouse_id=q.warehouse_id))) as matched,
      (d.approval_status<>'approved' or d.auth_generation<>q.device_auth_generation
        or u.status<>'active' or p.employment_status<>'active' or p.account_security_status<>'active'
        or not exists(select 1 from staff_roles sr where sr.user_id=q.created_by and sr.role in ('receiver','inspector','warehouse_admin','super_admin'))
        or c.command_status in ('cancelled','expired','failed') or c.expires_at<=now()
        or w.execution_generation<>c.execution_generation or l.status='revoked') needs_recovery
    from capture_local_upload_queue_items q join warehouse_devices d on d.id=q.device_id and d.warehouse_id=q.warehouse_id
    left join capture_commands c on c.id=q.command_id left join capture_control_sessions s on s.id=q.session_id
    left join device_control_leases l on l.id=c.control_lease_id
    left join dispatch_work_items w on w.id=c.work_item_id left join users u on u.id=q.created_by
    left join staff_profiles p on p.user_id=u.id
    where q.id=$1 for update of q`,[id]);
  await assertWarehouseAccess(db,actor,q.warehouse_id);
  guard(q.matched && ["photo","video"].includes(q.file_kind) && q.file_kind===q.capture_mode &&
    ["pc_remote_mobile","mobile_local_capture","pc_camera_capture"].includes(q.source_type),
    "RECOVERY_CONTEXT_MISMATCH","缺少可验证的原指令、设备、租约或作者，请保留原件并核查。",409);
  if(q.inspection_task_id) {
    guard(await inspectionTaskWarehouse(db,q.inspection_task_id,actor)===q.warehouse_id,
      "WAREHOUSE_SCOPE_DENIED","交接原件与任务所在仓不一致。",403);
  }
  guard(!q.restricted_video,"VIDEO_CAPTURE_REQUIRED","须按原视频授权合约处理，不能从通用取回路径代传。",409);
  guard(q.needs_recovery && ["local_persisted","upload_authorized","uploading","upload_paused","upload_failed","server_verifying"].includes(q.queue_state),
    "RECOVERY_NOT_APPLICABLE","该原件仍由正常上传流程负责，或已进入核验。",409);
  guard(q.expected_sha256===input.sha256 && Number(q.file_size_bytes)===input.size_bytes,
    "CHECKSUM_MISMATCH","原件大小或校验值与待传记录不符，请保留原件。",409);
  const existing=(await db.query(`select id,processing_state,warehouse_id,command_id,device_id,capture_responsible_user_id
    from media_evidence_records where capture_key=$1 for update`,[q.capture_key])).rows[0];
  guard(!existing||(existing.processing_state==="awaiting_upload" && existing.command_id===q.command_id &&
    existing.warehouse_id===q.warehouse_id && existing.device_id===q.device_id &&
    existing.capture_responsible_user_id===q.capture_responsible_user_id),
    "RECOVERY_CONTEXT_MISMATCH","原件已核验或登记主体不匹配，不能替换。",409);
  const auth=await authorizeEvidenceUpload(db,actor,authorizeEvidenceUploadSchema.parse({
    capture_key:q.capture_key,command_id:q.command_id,source_type:q.source_type,evidence_purpose:q.evidence_purpose,
    media_kind:q.file_kind,declared_mime:q.mime_type,size_bytes:input.size_bytes,expected_sha256:input.sha256,
    device_id:q.device_id,time_source:"unknown",time_unknown_reason:"主管隔离取回，原队列未提供可验证的拍摄时刻。",
    offline_captured:true,
  }));
  const evidence=await one(db,`update media_evidence_records set late_submission_flag=true
    where id=$1 and capture_key=$2 and command_id=$3 and capture_responsible_user_id=$4
      and device_id=$5 and warehouse_id=$6 and processing_state='awaiting_upload'
    returning id`,[auth.evidence.id,q.capture_key,q.command_id,q.created_by,q.device_id,q.warehouse_id]);
  await audit(db,actor,"shift_recovery_upload_authorized","capture_local_upload_queue_items",q.id,{
    command_id:q.command_id,evidence_id:evidence.id,captured_by:q.created_by,reason:input.reason,
  });
  return {evidence_id:evidence.id,upload:auth.storage?.upload};
}
