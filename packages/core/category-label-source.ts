import type { DB } from "../db";
import { guard, hash, Problem, type Actor } from "./common";
import { computeEffectiveStaffPermissions } from "./rbac-admin";

export const categoryLabelEntity = "category_label_draft";
export const categoryLabelField = "display_name";

// Lock the source before its translation. A stale panel, a wrong-direction
// translation or a later worker cannot redirect a decision to another revision.
export async function checkCategoryLabelSource(
  db:DB, actor:Actor, id:string, sourceLocale:string, targetLocale:string,
  fields:readonly {field_key:string; source_revision:number; source_text:string}[],
) {
  guard(canReadCategoryLabels(actor),"FORBIDDEN","Catalog access required.",403);
  const current = (await db.query(
    `select d.source_locale,d.source_author,d.source_text,d.source_hash,d.source_revision
     from category_label_drafts d left join categories c on c.slug=d.slug
     where d.id=$1 and d.state='draft' and ((c.id is null and d.category_id is null and d.base_revision=0)
       or (d.category_id=c.id and d.base_revision=c.revision and c.status<>'RETIRED')) for update of d`,[id])).rows[0];
  const source=fields[0];
  guard(current && fields.length===1 && source.field_key===categoryLabelField
    && sourceLocale===current.source_locale && targetLocale===(sourceLocale==="zh-CN"?"en-US":"zh-CN")
    && current.source_revision===source.source_revision && current.source_text===source.source_text
    && current.source_hash===hash(source.source_text),"VERSION_CONFLICT",
    "The requested category name does not match the open draft. Reload the catalog.",409);
  return {author:current.source_author as string};
}

export function canReadCategoryLabels(actor:Actor) {
  return actor.kind==="staff" && actor.roles.some(r=>["template_admin","super_admin","reviewer"].includes(r));
}

export async function checkCategoryLabelTarget(db:DB, actor:Actor, translationId:string, approve=false) {
  // Resolve the immutable translation identity before the common editor locks
  // the target. Other types keep their original workflow and permissions.
  const row=(await db.query(
    `select entity_id,field_key,source_revision,source_text,source_locale,locale
       from i18n_dynamic_translations where id=$1 and entity_type=$2`,
    [translationId,categoryLabelEntity])).rows[0];
  if(!row) return;
  const {author}=await checkCategoryLabelSource(db,actor,row.entity_id,row.source_locale,row.locale,[row]);
  guard(!approve || author!==actor.id,"SOD_VIOLATION","The author cannot approve a translation of their own source.",403);
  guard((await db.query(`select id from i18n_dynamic_translations where entity_type=$1 and entity_id=$2
      and field_key=$3 and locale=$4 order by revision desc limit 1`,
    [categoryLabelEntity,row.entity_id,categoryLabelField,row.locale])).rows[0]?.id===translationId,
    "VERSION_CONFLICT","Another translation is now under review. Reload the latest version.",409);
}

// A translation job is not perpetual authority to send a name to a provider.
// Reconstruct its actual creator, including live role/employee restrictions,
// instead of trusting the worker, triggering reviewer or a queued role list.
export async function categoryDispatchBlock(db:DB, job:Record<string,any>, prepared?:Record<string,any>[]) {
  const creator=(await db.query("select status from users where id=$1 for share",[job.created_by])).rows[0];
  const profile=(await db.query(
    "select employment_status,account_security_status from staff_profiles where user_id=$1 for share",
    [job.created_by])).rows[0];
  const roles=(await db.query<{role:string}>("select role from staff_roles where user_id=$1 for share",
    [job.created_by])).rows.map(r=>r.role);
  const actor:Actor={id:job.created_by,kind:"staff",org:null,roles};
  if(creator?.status!=="active" || !canReadCategoryLabels(actor) ||
      (profile && (profile.employment_status!=="active" || profile.account_security_status!=="active")))
    return "PERMISSION_REVOKED";
  const {permissions}=await computeEffectiveStaffPermissions(db,actor);
  if(!permissions.includes("ai.translate_field") ||
      !(permissions.includes("catalog.edit_draft") || permissions.includes("catalog.review")))
    return "PERMISSION_REVOKED";

  const items=(await db.query("select * from ai_translation_job_items where job_id=$1 order by field_id",[job.id])).rows;
  const item=items[0];
  if(job.tenant_scope_key!=="internal:staff" || job.purpose_code!=="KNOWLEDGE_TRANSLATION_DRAFT" ||
    job.cost_center!=="operating_expense" || items.length!==1 || item.field_id!==categoryLabelField ||
    item.placeholders.length!==0 || item.source_hash!==hash(item.source_text) ||
    (prepared && (prepared.length!==1 || prepared[0].id!==item.id || prepared[0].field_id!==item.field_id ||
      prepared[0].source_hash!==item.source_hash || prepared[0].source_text!==item.source_text ||
      prepared[0].source_revision!==item.source_revision))) return "CATEGORY_SOURCE_CHANGED";
  try {
    await checkCategoryLabelSource(db,actor,job.entity_id,job.source_locale,job.target_locale,
      [{field_key:item.field_id,source_revision:item.source_revision,source_text:item.source_text}]);
  } catch(error) {
    if(error instanceof Problem && error.code==="VERSION_CONFLICT") return "CATEGORY_SOURCE_CHANGED";
    throw error;
  }
  const parent=(await db.query(`select bi.*,b.status as batch_status from translation_batch_run_items bi
    join translation_batch_runs b on b.id=bi.batch_id where bi.ai_job_id=$1`,[job.id])).rows;
  if(parent.length) {
    if(!permissions.includes("ai.translate_batch") || !actor.roles.some(r=>r==="template_admin" || r==="super_admin"))
      return "PERMISSION_REVOKED";
    const bi=parent[0];
    if(parent.length!==1 || bi.ai_job_item_id!==item.id || bi.entity_type!==categoryLabelEntity ||
      bi.entity_id!==job.entity_id || bi.field_key!==item.field_id || bi.source_revision!==item.source_revision ||
      bi.source_hash!==item.source_hash || bi.source_text!==item.source_text)
      return "CATEGORY_SOURCE_CHANGED";
    if(bi.batch_status==="cancelled" || bi.status==="cancelled") return "BATCH_CANCELLED";
    if(bi.batch_status==="paused" || bi.status==="paused") return "BATCH_PAUSED";
  } else {
    const linked=await db.query(`select 1 from i18n_dynamic_translations where entity_type=$1 and entity_id=$2
      and field_key=$3 and source_hash=$4 and source_revision=$5 and source_locale=$6 and locale=$7
      and ((ai_job_id=$8 and ai_job_item_id=$9) or candidate_job_item_id=$9)`,
      [categoryLabelEntity,job.entity_id,item.field_id,item.source_hash,item.source_revision,
        job.source_locale,job.target_locale,job.id,item.id]);
    if(!linked.rowCount) return "CATEGORY_SOURCE_CHANGED";
  }
  const live=await db.query(`select 1 from ai_purpose_routes r join ai_prompt_versions p on p.id=r.prompt_version_id
    where r.id=$1 and r.purpose_code=$2 and r.prompt_version_id=$3 and p.purpose_code=$2
    and r.status='published' and r.auto_enabled and p.status='published' for share of r,p`,
    [job.route_version_id,job.purpose_code,job.prompt_version_id]);
  return live.rowCount ? null : "AI_ROUTE_OR_PROMPT_INACTIVE";
}

export function independentGlossaryReviewer(approver:string|null, author:string|undefined, translator:string) {
  if(author && (!approver || approver===author || approver===translator)) return null;
  return approver??translator;
}

export function hasProtectedCategoryText(row:Record<string,any>|undefined, hash:string) {
  return !!row && (row.human_locked || (row.source_hash===hash &&
    (["approved","published","human_draft","pending_review","machine_draft","queued"].includes(row.status) ||
     row.candidate_status==="pending_apply")));
}

// Caller holds the draft lock. Batch work has no editor placeholder until it
// returns, so a missing target alone is not proof a second job is necessary.
export async function categoryTranslationCovered(db:DB, id:string, locale:string, sourceHash:string, exceptJob?:string) {
  const row=(await db.query(`select status,human_locked,source_hash,candidate_status,ai_job_id
    from i18n_dynamic_translations where entity_type=$1 and entity_id=$2 and field_key=$3 and locale=$4
    order by revision desc limit 1`,[categoryLabelEntity,id,categoryLabelField,locale])).rows[0];
  if(hasProtectedCategoryText(row,sourceHash) && !(exceptJob && row?.ai_job_id===exceptJob &&
      row.status==="queued" && !row.human_locked)) return true;
  const pending=await db.query(`select 1 from ai_translation_jobs j join ai_translation_job_items i on i.job_id=j.id
    where j.entity_type=$1 and j.entity_id=$2 and i.field_id=$3 and j.target_locale=$4 and i.source_hash=$5
      and j.tenant_scope_key='internal:staff' and j.id is distinct from $6::uuid and
      j.status in ('queued','retry_wait','running','unknown_outcome') limit 1`,
    [categoryLabelEntity,id,categoryLabelField,locale,sourceHash,exceptJob??null]);
  return !!pending.rowCount;
}
