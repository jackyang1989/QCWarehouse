import type { DB } from "../db";

// Older work-item notes stored caller fields at the top level. A server-side
// note audit, not a field named evidence_id, identifies those historical notes.
export const dispatchNoteSql = `(
  q.payload->>'evidence_id' is null or exists (
    select 1 from audit_events note where note.action='late_evidence_quarantined'
      and note.entity_type='late_evidence_quarantine' and note.entity_id=q.id
      and note.actor_type='staff' and note.actor_id=q.captured_by and note.at=q.created_at
      and note.after->>'work_item_id'=q.work_item_id::text
  )
)`;

// Used by both the supervisor queue and the final locked media decision.
// Scope and the reviewer's role are checked separately.
export const originalMediaIntactSql = `(
  e.original_ready and e.server_verified_at is not null and s.status='ready'
  and s.verified_sha256=e.original_sha256 and s.size_bytes=e.original_size_bytes
  and (e.command_id is null or (c.capture_responsible_user_id=e.capture_responsible_user_id
    and c.device_id is not distinct from e.device_id and c.warehouse_id is not distinct from e.warehouse_id))
  and not exists(select 1 from capture_local_upload_queue_items q where q.capture_key=e.capture_key and
    (q.expected_sha256<>e.original_sha256 or q.file_size_bytes<>e.original_size_bytes or q.warehouse_id is distinct from e.warehouse_id
      or q.device_id is distinct from e.device_id or q.command_id is distinct from e.command_id
      or q.created_by is distinct from e.capture_responsible_user_id))
)`;

// Only the media service's own mirror may follow the original's disposition.
// For pre-link events, creation, verification and audit all used transaction now().
// Unprovable or unrelated historical records stay untouched.
export async function resolveMediaQuarantineMirror(
  db: DB, evidenceId: string, reviewerId: string,
  status: "accepted_preserving_author" | "rejected_reshoot", note: string,
) {
  await db.query(
    `update late_evidence_quarantine q
       set resolution_status=$3, resolved_by=$2, resolved_at=now(), resolution_note=$4
     from media_evidence_records e
       join capture_commands c on c.id=e.command_id
       join dispatch_work_items w on w.id=c.work_item_id and w.warehouse_id=c.warehouse_id
     where e.id=$1 and q.resolution_status='quarantined'
       and q.work_item_id=w.id and q.inspection_task_id is not distinct from c.inspection_task_id
       and c.inspection_task_id is not distinct from w.inspection_task_id
       and q.submitted_generation=c.execution_generation and e.warehouse_id=w.warehouse_id
       and q.captured_by=e.capture_responsible_user_id and q.captured_by=c.capture_responsible_user_id
       and q.device_id is not distinct from e.device_id and q.device_id is not distinct from c.device_id
       and q.evidence_sha256=e.original_sha256 and q.payload->>'capture_key'=e.capture_key
       and q.payload->>'evidence_id'=e.id::text and not ${dispatchNoteSql}
       and exists (
         select 1 from audit_events origin where origin.action='evidence_late_quarantined'
           and origin.entity_type='media_evidence_records' and origin.entity_id=e.id
           and origin.actor_type='staff' and origin.actor_id is not null
           and (origin.after->>'quarantine_id'=q.id::text or (
             not (origin.after ? 'quarantine_id') and origin.at=q.created_at and e.server_verified_at=q.created_at
           ))
       )`, [evidenceId,reviewerId,status,note],
  );
}
