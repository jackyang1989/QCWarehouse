import { z } from "zod";
import type { DB } from "../db";
import { audit, guard, hash, lock, one, uuid, type Actor } from "./common";
import { computeEffectiveStaffPermissions } from "./rbac-admin";
import { upsertDynamicTranslation } from "./i18n-service";
import { requestFieldOrFormTranslation } from "./translation-workflow";
import { categoryLabelEntity as entity, categoryLabelField as field, canReadCategoryLabels } from "./category-label-source";

const name = z.string().trim().min(1).max(100).regex(/^[^<>\r\n]+$/);
export const saveCategoryLabelSchema = z.object({
  slug: z.string().regex(/^[a-z0-9][a-z0-9_-]{1,63}$/),
  category_id: z.uuid().optional(),
  base_revision: z.number().int().min(0),
  draft_id: z.uuid().optional(),
  source_locale: z.enum(["zh-CN", "en-US"]),
  source_text: name,
  translated_text: name.optional(),
  auto_fill: z.boolean().default(true),
}).strict();
export const publishCategoryLabelSchema = z.object({ translation_id: z.uuid() }).strict();

type Category = { id:string; revision:number; labels:Record<string,string>; status:string };
type Draft = {
  id:string; slug:string; category_id:string|null; base_revision:number;
  source_text:string; source_locale:"zh-CN"|"en-US"; source_author:string;
  source_hash:string; source_revision:number;
};

async function rights(db: DB, actor: Actor) {
  guard(canReadCategoryLabels(actor),"FORBIDDEN","Catalog access required.",403);
  const {permissions} = await computeEffectiveStaffPermissions(db,actor);
  const canEdit = actor.roles.some(r=>r==="template_admin"||r==="super_admin")
    && permissions.includes("catalog.edit_draft");
  const canPublish = actor.roles.some(r=>r==="reviewer"||r==="super_admin")
    && permissions.includes("catalog.publish_rollback") && permissions.includes("ai.review_publish");
  guard(canEdit || canPublish,"FORBIDDEN","Catalog access required.",403);
  return {canEdit,canPublish,canTranslate:permissions.includes("ai.translate_field")};
}

// Unlike the operating desk, this view contains no pilot notes, staff profiles,
// active offers or admission evidence. The three roles share the same public copy.
export async function listCategoryLabels(db:DB, actor:Actor) {
  const access=await rights(db,actor);
  const categories=(await db.query(`select id,slug,revision,status,labels->>'en' en,labels->>'zh-CN' zh
    from categories order by slug`)).rows;
  const versions=(await db.query(`select d.id,d.slug,d.category_id,d.base_revision,d.source_locale,
    d.source_text,d.source_revision,d.state,d.auto_fill,d.created_at,d.published_at,
    d.source_author=$1 as own_source,t.status as translation_status,
    coalesce(d.published_labels->>'en',case when d.source_locale='en-US' then d.source_text else t.translated_text end) as en,
    coalesce(d.published_labels->>'zh-CN',case when d.source_locale='zh-CN' then d.source_text else t.translated_text end) as zh
    from category_label_drafts d left join lateral (
      select status,translated_text from i18n_dynamic_translations
      where entity_type=$2 and entity_id=d.id and field_key=$3
        and source_revision=d.source_revision and source_hash=d.source_hash
        and locale=case d.source_locale when 'zh-CN' then 'en-US' else 'zh-CN' end
      order by revision desc limit 1
    ) t on true order by d.created_at desc,d.source_revision desc`,[actor.id,entity,field])).rows;
  return {categories,versions,...access};
}

async function lockedCategory(db:DB,slug:string) {
  // Shared with legacy complete bilingual creation. No provider calls under this lock.
  await lock(db,"category:"+slug);
  return (await db.query<Category>("select id,revision,status,labels from categories where slug=$1 for update",[slug])).rows[0];
}

function checkBase(category:Category|undefined, id:string|null|undefined, revision:number) {
  guard((category?.id??null)===(id??null) && (category?.revision??0)===revision && category?.status!=="RETIRED",
    "VERSION_CONFLICT","The catalog changed. Reload and review the current name.",409);
}

async function translateDraft(db:DB,actor:Actor,draft:Draft,input:z.output<typeof saveCategoryLabelSchema>,canTranslate:boolean) {
  const target=draft.source_locale==="zh-CN"?"en-US":"zh-CN";
  const meta={entity_type:entity,entity_id:draft.id,source_locale:draft.source_locale};
  const source={field_key:field,source_revision:draft.source_revision,source_text:draft.source_text};
  if(input.translated_text) {
    guard(canTranslate,"FORBIDDEN","Translation access required.",403);
    await upsertDynamicTranslation(db,actor,{...meta,...source,locale:target,
      translated_text:input.translated_text,translator_kind:"human",submit_for_review:true});
    return "manual_submitted";
  }
  if(!canTranslate) return "manual";
  const markMissing=()=>upsertDynamicTranslation(db,actor,{...meta,...source,locale:target,
    translated_text:null,translator_kind:"human"});
  if(!input.auto_fill) {
    await markMissing();
    return "manual";
  }
  // Only enqueue work. A missing route, budget failure or adapter error cannot
  // undo the source, nor can a partially-created job escape this savepoint.
  await db.query("savepoint category_translate");
  try {
    const result=await requestFieldOrFormTranslation(db,actor,{...meta,target_locale:target,
      purpose_code:"KNOWLEDGE_TRANSLATION_DRAFT",mode:"auto_blur",fields:[source]});
    if(result.manual_fallback) await markMissing();
    await db.query("release savepoint category_translate");
    if(result.queued) return "queued";
    if(result.glossary_applied.length) return "glossary";
    return "manual_fallback";
  } catch {
    await db.query("rollback to savepoint category_translate");
    await markMissing();
    await db.query("release savepoint category_translate");
    return "manual_fallback";
  }
}

export async function saveCategoryLabel(db:DB,actor:Actor,input:z.output<typeof saveCategoryLabelSchema>) {
  const access=await rights(db,actor);
  guard(access.canEdit,"FORBIDDEN","Category author required.",403);
  const category=await lockedCategory(db,input.slug);
  checkBase(category,input.category_id,input.base_revision);
  const previous=(await db.query<Draft & {state:string}>(
    "select * from category_label_drafts where slug=$1 order by source_revision desc limit 1 for update",[input.slug])).rows[0];
  const active=previous?.state==="draft"?previous:null;
  guard((active?.id??null)===(input.draft_id??null),"VERSION_CONFLICT","A different draft is active. Refresh before editing.",409);
  if(active) {
    if(active.source_locale===input.source_locale && active.source_text===input.source_text &&
      active.base_revision===input.base_revision) {
      guard(!input.translated_text,"VERSION_CONFLICT","Use the translation panel to revise this draft.",409);
      return {id:active.id,translation:"unchanged"};
    }
    await db.query("update category_label_drafts set state='superseded' where id=$1",[active.id]);
  }
  const draft=await one<Draft>(db,`insert into category_label_drafts
    (slug,category_id,base_revision,previous_labels,source_revision,source_locale,source_text,source_hash,source_author,auto_fill)
    values($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) returning *`,
    [input.slug,category?.id??null,input.base_revision,category?.labels??null,(previous?.source_revision??0)+1,
      input.source_locale,input.source_text,hash(input.source_text),actor.id,input.auto_fill]);
  const translation=await translateDraft(db,actor,draft,input,access.canTranslate);
  await audit(db,actor,"save_category_label",entity,draft.id,{
    slug:input.slug,source_revision:draft.source_revision,translation,prior_draft:active?.id??null,
  });
  return {id:draft.id,translation};
}

async function openDraft(db:DB,id:string) {
  const {slug}=await one<{slug:string}>(db,"select slug from category_label_drafts where id=$1",[id]);
  const category=await lockedCategory(db,slug);
  const draft=(await db.query<Draft>("select * from category_label_drafts where id=$1 and state='draft' for update",[id])).rows[0];
  guard(draft,"VERSION_CONFLICT","This version is no longer open for review.",409);
  return {draft,category};
}

export async function withdrawCategoryLabel(db:DB,actor:Actor,id:string) {
  const access=await rights(db,actor);
  guard(access.canEdit,"FORBIDDEN","Category author required.",403);
  const {draft}=await openDraft(db,id);
  guard(draft.source_author===actor.id || actor.roles.includes("super_admin"),
    "FORBIDDEN","Only the author or an administrator can withdraw this draft.",403);
  await db.query("update category_label_drafts set state='withdrawn' where id=$1",[id]);
  await audit(db,actor,"withdraw_category_label",entity,id,{slug:draft.slug});
  return {id,state:"withdrawn"};
}

export async function publishCategoryLabel(db:DB,actor:Actor,id:string,translationId:string) {
  const access=await rights(db,actor);
  guard(access.canPublish,"FORBIDDEN","Independent catalog publisher required.",403);
  const {draft,category}=await openDraft(db,id);
  checkBase(category,draft.category_id,draft.base_revision);
  guard(draft.source_author!==actor.id,"SOD_VIOLATION","The source author cannot publish a category name.",403);
  const target=draft.source_locale==="zh-CN"?"en-US":"zh-CN";
  const tr=(await db.query(`select id,source_text,source_locale,source_revision,source_hash,translated_text,
      status,created_by,approved_by,approved_at from i18n_dynamic_translations
      where entity_type=$1 and entity_id=$2 and field_key=$3 and locale=$4
      order by revision desc limit 1 for update`,[entity,id,field,target])).rows[0];
  guard(tr && tr.id===translationId && tr.status==="approved" && tr.approved_at && tr.approved_by &&
    tr.source_revision===draft.source_revision && tr.source_locale===draft.source_locale &&
    tr.source_hash===draft.source_hash && tr.source_text===draft.source_text && name.safeParse(tr.translated_text).success,
    "LOCALE_PUBLICATION_BLOCKED","Review the latest complete translation for this source before publishing.",409);
  guard(tr.created_by && tr.created_by!==actor.id && tr.approved_by!==draft.source_author && tr.approved_by!==tr.created_by,
    "SOD_VIOLATION","The source and translation need independent review.",403);

  const labels={...category?.labels,
    en:draft.source_locale==="en-US"?draft.source_text:tr.translated_text,
    "zh-CN":draft.source_locale==="zh-CN"?draft.source_text:tr.translated_text};
  const categoryId=category?.id??uuid();
  if(category) {
    await db.query("update categories set labels=$2,revision=revision+1 where id=$1",[categoryId,labels]);
  } else {
    await db.query("insert into categories(id,slug,labels,status) values ($1,$2,$3,'PLANNED')",[categoryId,draft.slug,labels]);
  }
  await db.query(`update category_label_drafts set state='published',category_id=$2,
    published_translation_id=$3,published_labels=$4,published_by=$5,published_at=now() where id=$1`,
    [id,categoryId,tr.id,labels,actor.id]);
  await db.query(`update i18n_dynamic_translations set status='published',published_at=now(),
    updated_by=$2,updated_at=now() where id=$1`,[tr.id,actor.id]);
  await audit(db,actor,"publish_category_label",entity,id,{category_id:categoryId,slug:draft.slug,translation_id:tr.id});
  return {id,category_id:categoryId,state:"published"};
}
