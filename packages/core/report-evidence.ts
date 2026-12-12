import type { DB } from "../db";
import { guard, hash } from "./common";

// These are frozen report references, not general media capabilities. Both
// renderer and customer read paths must validate the same tier and digest.
export interface FrozenMedia {
  evidence_id: string;
  original_sha256: string;
  media_kind: string;
  annotated_sha256?: string | null;
  edit_version_id?: string | null;
}
export type ReportMediaSource = {
  sha256:string; mime:string; objectId:string|null; local:Buffer|null;
};

export async function reportMediaSource(
  db:DB, orgId:string, orderId:string, ref:FrozenMedia, purpose:"display"|"download"|"verify_original",
):Promise<ReportMediaSource> {
  const notFound = "Frozen report evidence is unavailable.";
  const media=(await db.query<{
    original_object_id:string; original_mime:string; rendered_sha256:string|null;
    derived_id:string|null; mime:string|null;
  }>(`select m.original_object_id,m.original_mime,ep.rendered_sha256,ds.id derived_id,
       ds.declared_mime mime
      from media_evidence_records m
      join storage_objects s on s.id=m.original_object_id and s.org_id=$2 and s.status='ready'
       and s.verified_sha256=$3 and s.visibility='private'
      left join evidence_photo_edit_versions ep on ep.evidence_id=m.id and ep.org_id=$2 and ep.id=$5
       and ep.base_original_sha256=$3 and ep.status in ('ready','frozen')
      left join media_evidence_variants mv on mv.id=ep.rendered_variant_id and mv.evidence_id=m.id
       and mv.sha256=ep.rendered_sha256
      left join storage_objects ds on ds.id=mv.storage_object_id and ds.org_id=$2 and ds.status='ready'
       and ds.verified_sha256=mv.sha256 and ds.visibility='private'
      where m.id=$1 and m.original_sha256=$3 and m.media_kind=$4 and m.original_ready and m.is_business_evidence
        and m.processing_state='ready' and m.source_type<>'customer_attachment'
        and m.evidence_purpose in ('inspection_shot','inspection_measurement','inspection_defect','comparison_group')
        and m.retention_class not in ('unselected_reshoot','quarantined_mistake','device_test','customer_attachment')
        and (
          exists(select 1 from media_evidence_links l
            join inspection_tasks t on t.id=l.entity_id
            join order_lines line on line.id=t.order_line_id
            where l.evidence_id=m.id and l.entity_type='inspection_task'
              and l.org_id=$2 and l.status='active' and l.link_role<>'audit_reference'
              and line.org_id=$2 and line.order_id=$6)
          or exists(select 1 from defect_evidence_links dl
            join inspection_defect_findings d on d.id=dl.defect_id
            where dl.evidence_id=m.id and dl.org_id=$2 and d.org_id=$2 and d.order_id=$6)
        )
        and not exists(select 1 from media_evidence_links link where link.evidence_id=m.id
          and link.org_id=$2 and link.status='revoked')
        and not exists(select 1 from evidence_photo_edit_versions mask where mask.evidence_id=m.id
          and mask.status in ('ready','frozen') and jsonb_array_length(mask.privacy_masks)>0
          and mask.edit_version>coalesce(ep.edit_version,0))`,
    [ref.evidence_id,orgId,ref.original_sha256,ref.media_kind,ref.edit_version_id??null,orderId])).rows[0];
  if(media) {
    if(ref.annotated_sha256 || ref.edit_version_id) {
      guard(media.derived_id && media.mime && media.rendered_sha256===ref.annotated_sha256,
        "NOT_FOUND",notFound,404);
      // Deliver only the exact reviewed annotation. Original byte verification
      // is internal to atomic publication and never a customer option.
      if(purpose!=="verify_original") {
        return {objectId:media.derived_id,local:null,sha256:media.rendered_sha256!,mime:media.mime};
      }
    }
    return {objectId:media.original_object_id,local:null,sha256:ref.original_sha256,mime:media.original_mime};
  }
  guard(ref.media_kind==="photo" && !ref.annotated_sha256 && !ref.edit_version_id,"NOT_FOUND",notFound,404);
  // A bound reinspection image must resolve to its own verified private
  // original. Never silently fall through to an older local byte copy.
  const bound=(await db.query<{object_id:string|null;mime:string}>(`select so.id object_id,m.mime
    from media_assets m join report_reinspection_tasks rt on rt.task_id=m.task_id and rt.warehouse_item_id=m.item_id
    join report_correction_cases c on c.id=rt.correction_case_id and c.order_id=$3 and c.org_id=$2
    left join storage_objects so on so.id=m.storage_object_id and so.org_id=m.org_id and so.visibility='private'
      and so.purpose='report_reinspection_photo' and so.variant_kind='original' and so.status='ready'
      and so.verified_sha256=$4 and so.expected_sha256=$4 and so.detected_mime=m.mime
      and so.size_bytes=m.size_bytes and so.is_immutable
    where m.id=$1 and m.org_id=$2 and m.order_id=$3 and m.status='ready' and m.kind='shot'
      and m.storage_object_id is not null and m.sha256=$4`,[ref.evidence_id,orgId,orderId,ref.original_sha256])).rows[0];
  if(bound) {
    guard(bound.object_id,"NOT_FOUND",notFound,404);
    return {objectId:bound.object_id,local:null,sha256:ref.original_sha256,mime:bound.mime};
  }
  const legacy=(await db.query<{data:Buffer|null; mime:string; storage_object_id:string|null}>(
    `select f.data,m.mime,p.storage_object_id from media_assets m
      left join legacy_file_storage_pointers p on p.legacy_key=m.object_key
      left join storage_objects s on s.id=p.storage_object_id
      left join private_files f on f.key=m.object_key and p.storage_object_id is null
     where m.id=$1 and m.org_id=$2 and (m.order_id=$3 or (m.order_id is null and exists (
       select 1 from inspection_tasks t join order_lines l on l.id=t.order_line_id
        where t.id=m.task_id and l.org_id=$2 and l.order_id=$3))) and m.sha256=$4 and m.status='ready'
       and m.kind in ('shot','commercial_photo','defect') and m.mime like 'image/%'
       and not (m.storage_object_id is not null and exists(select 1 from report_reinspection_tasks rt where rt.task_id=m.task_id))
       and (p.storage_object_id is null or (s.org_id=$2 and s.status='ready' and s.verified_sha256=$4 and s.visibility='private'))`,
    [ref.evidence_id,orgId,orderId,ref.original_sha256])).rows[0];
  guard(legacy && (legacy.storage_object_id || (legacy.data && hash(legacy.data)===ref.original_sha256)),
    "NOT_FOUND",notFound,404);
  return {objectId:legacy.storage_object_id,local:legacy.data,sha256:ref.original_sha256,mime:legacy.mime};
}
