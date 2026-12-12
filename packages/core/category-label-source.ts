import type { DB } from "../db";
import { guard, hash, type Actor } from "./common";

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
    `select source_locale,source_author,source_text,source_hash,source_revision
     from category_label_drafts where id=$1 and state='draft' for update`,[id])).rows[0];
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
