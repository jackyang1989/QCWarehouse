"use client";

import { useState } from "react";
import { BilingualEntityPanel } from "./bilingual-editor";
import { useLocale } from "./i18n-client";
import { translationStatusLabel } from "./translation-comparison";
import { Action, ErrorBlock, Form, Panel, request, stamp, Tag, text, useLoad, type Row } from "./ui";

const path = "/staff/admin/category-localizations";
type Language = "zh-CN" | "en-US";
type Draft = {
  id:string; slug:string; source_revision:number; source_locale:Language; source_text:string;
  base_revision:number; auto_fill:boolean; own_source:boolean; created_at:string;
  state:"draft"|"published"|"withdrawn"|"superseded"; translation_status?:string;
  en:string|null; zh:string|null; published_at?:string;
};
type Category = {id:string; slug:string; revision:number; status:string; en:string|null; zh:string|null};

function SourceFields({current, draft, onSave}:{
  current?:Category;
  draft?:Draft;
  onSave:(slug:string,result:string)=>void;
}) {
  const {locale}=useLocale();
  const copy=(en:string,zh:string)=>locale==="zh-CN"?zh:en;
  const [language,setLanguage]=useState<Language>(draft?.source_locale ?? (locale==="zh-CN"?"zh-CN":"en-US"));
  const slug=draft?.slug ?? current?.slug;
  const chinese=language==="zh-CN";
  return <Form idempotent label={draft ? copy("Save a revised source","保存修订原文") : copy("Save name draft","保存名称草稿")}
    run={async (f,key)=>{
      const code=slug ?? text(f,"slug");
      const result=await request(path,"POST",{
        slug:code, category_id:current?.id, base_revision:current?.revision??0,
        draft_id:draft?.id, source_locale:language, source_text:text(f,"source"),
        translated_text:text(f,"target")||undefined, auto_fill:f.has("auto_fill"),
      },key);
      onSave(code,result.translation);
    }}>
    {!slug && <label>{copy("Category code","类目编码")}
      <input required type="text" name="slug" maxLength={64} pattern="[a-z0-9][a-z0-9_\-]{1,63}"
        placeholder={copy("e.g. knitted-tops","例如 knitted-tops")}/>
      <small>{copy("2–64 lowercase letters, digits, hyphens or underscores. Start with a letter or digit.",
        "2 至 64 位小写字母、数字、下划线或短横线，以字母或数字开头。")}</small>
    </label>}
    <label>{copy("Source language","原文语种")}
      <select value={language} onChange={e=>setLanguage(e.target.value as Language)}>
        <option value="zh-CN">{copy("Simplified Chinese","简体中文")}</option>
        <option value="en-US">{copy("English","英文")}</option>
      </select>
    </label>
    <div key={language} className="grid cols2 translation-columns">
      <label>{chinese?copy("Chinese name","中文名称"):copy("English name","英文名称")}
        <input lang={language} name="source" required maxLength={100}
          defaultValue={draft?.source_locale===language ? draft.source_text : (chinese?current?.zh:current?.en)??""}/>
      </label>
      {!draft && <label>{chinese?copy("English translation (optional)","英文译名（选填）"):copy("Chinese translation (optional)","中文译名（选填）")}
        <input name="target" lang={chinese?"en-US":"zh-CN"} maxLength={100}/>
      </label>}
    </div>
    <label className="checkrow"><input name="auto_fill" type="checkbox" defaultChecked={draft?.auto_fill??true}/>
      {copy("Request a missing translation when saving. You can always enter it manually.",
        "保存时自动补全缺失译文。也可手动填写。")}</label>
    <small>{draft?copy("Changing the source starts a new review. To edit just the translation, use the panel below.",
      "修订原文后需重新审核。如只修改译文，请使用下方译文面板。"):
      copy("Only the display name is translated. The code and admission records stay unchanged.",
        "只翻译展示名称，编码与准入记录保持不变。")}</small>
  </Form>;
}

export function CategoryLocalizationDesk({actor,initialSlug,initialDraft,onPublished}:{
  actor:Row; initialSlug?:string; initialDraft?:string; onPublished:()=>void;
}) {
  const {locale}=useLocale();
  const copy=(en:string,zh:string)=>locale==="zh-CN"?zh:en;
  const {data,error,reload}=useLoad(path);
  const [selection,setSelection]=useState<string>();
  const [message,setMessage]=useState("");
  if(!data) return error?<ErrorBlock error={error}/>:<p role="status">{copy("Loading category names…","正在读取类目名称…")}</p>;

  const versions:Draft[]=data.versions;
  const categories:Category[]=data.categories;
  const drafts=versions.filter(d=>d.state==="draft");
  const incoming=versions.find(d=>d.id===initialDraft);
  const slug=selection??initialSlug??(initialDraft?incoming?.slug:drafts[0]?.slug)??"";
  const draft=drafts.find(d=>d.slug===slug);
  const current=categories.find(c=>c.slug===slug);
  const history=versions.filter(d=>d.slug===slug && d.state!=="draft");
  const stale=!!draft && draft.base_revision!==(current?.revision??0);
  const canEdit=!!data.canEdit && current?.status!=="RETIRED";
  const allowReview=!!data.canPublish && !!draft && !draft.own_source && !stale && current?.status!=="RETIRED";
  const start=(next:string)=>{setSelection(next);setMessage("");};
  const notices:Record<string,string>={
    manual_submitted:copy("Both names saved for independent review.","双语名称已保存，待他人复核。"),
    manual:copy("Source saved. Enter a translation below.","原文已保存，请在下方录入译文。"),
    queued:copy("Source saved. Translation queued. Refresh to check progress.","原文已保存，译文已排队，稍后可刷新查看。"),
    glossary:copy("An approved term was reused. An independent publisher must still confirm the name.",
      "已复用审核通过的术语，类目名称仍需他人确认发布。"),
    manual_fallback:copy("Source saved. Automatic translation was unavailable. Enter the translation below.",
      "原文已保存。自动翻译暂不可用，请在下方手动录入译文。"),
    unchanged:copy("Source unchanged. No translation was replaced.","原文未变，现有译文保持不变。"),
  };

  return <div className="stack" style={{minWidth:0,overflowWrap:"anywhere"}}>
    <Panel title={copy("Category names","类目名称")} subtitle={copy(
      "Publish both names after review. New categories appear in inquiries only. This does not open them for orders.",
      "双语名称复核后统一发布。新类目仅开放咨询，正式接单仍需完成准入。")}>
      <div className="row flexwrap" style={{gap:8}}>
        <Tag tone={drafts.length?"yellow":"gray"}>{copy("Open drafts","待处理草稿")} · {drafts.length}</Tag>
        <button type="button" className="button sm" onClick={reload}>{copy("Refresh list","刷新列表")}</button>
        {data.canEdit && <button type="button" className="button sm" onClick={()=>start("")}>
          {copy("New category","新建类目")}</button>}
      </div>
      {error && <ErrorBlock error={error}/>}
      {message && <p className="line-note" role="status">{message}</p>}
      {!selection && initialDraft && incoming?.state!=="draft" && <p role="status">
        {copy("That version is no longer open. Check its history before working on the latest draft.",
          "所选版本已结案，请先查看历史，再处理最新草稿。")}</p>}
      <div className="form">
        <label>{copy("Find a draft or existing category","选择草稿或现有类目")}
          <select style={{maxWidth:"100%",minWidth:0}} value={slug} onChange={e=>start(e.target.value)}>
            <option value="">{data.canEdit?copy("New category","新建类目"):copy("Select a category","请选择类目")}</option>
            {!!drafts.length && <optgroup label={copy("Open drafts","待处理草稿")}>
              {drafts.map(d=><option key={d.id} value={d.slug}>
                {d.slug} · {d.source_text} · {translationStatusLabel(d.translation_status??"untranslated",locale)}
              </option>)}
            </optgroup>}
            <optgroup label={copy("Catalog","现有类目")}>
              {categories.filter(c=>!drafts.some(d=>d.slug===c.slug)).map(c=><option key={c.id} value={c.slug}>
                {c.slug} · {locale==="zh-CN"?c.zh:c.en}
              </option>)}
              {history.length>0 && !draft && !current && <option value={slug}>{slug}</option>}
            </optgroup>
          </select>
        </label>
      </div>
      {current && <p>{copy("Published name","现行名称")} · {current.slug} · <span lang="zh-CN">{current.zh}</span> / <span lang="en-US">{current.en}</span></p>}
      {draft && <div className="stack">
        <strong>{draft.slug} · {copy("Draft","草稿")} {draft.source_revision} · {translationStatusLabel(draft.translation_status??"untranslated",locale)}</strong>
        <span lang={draft.source_locale}>{draft.source_text}</span>
        {draft.own_source && <small>{copy("Another authorized person must review and publish this name.","须由其他获授权人员审核并发布此名称。")}</small>}
        {stale && <p role="alert">{copy("The category changed after this draft was saved. Check the current name, then save again.",
          "保存草稿后类目信息已变。请核对现行名称并重新保存。")}</p>}
      </div>}
      {canEdit && <SourceFields key={`${draft?.id??slug}:${current?.revision??0}`} current={current} draft={draft}
        onSave={(code,result)=>{setSelection(code);setMessage(notices[result]);reload();}}/>}
      {draft && data.canEdit && (draft.own_source || actor.roles.includes("super_admin")) && <Action sm idempotent key={draft.id}
        run={async key=>{
          if(!window.confirm(copy("Withdraw this draft? The published name will not change.","确认撤回此草稿？现行名称不受影响。"))) return;
          await request(path+"/"+draft.id+"/withdraw","POST",{},key);
          setSelection(draft.slug);
          setMessage(copy("Draft withdrawn. The catalog is unchanged.","已撤回草稿，现行类目保持不变。"));
          reload();
        }}>{copy("Withdraw draft","撤回草稿")}</Action>}
      {history.length>0 && <details>
        <summary>{copy("Name history","名称历史")} · {history.length}</summary>
        {history.map(v=><p key={v.id}>
          {stamp(v.published_at??v.created_at,locale==="zh-CN")} · {v.state==="published"?copy("Published","已发布"):
            v.state==="withdrawn"?copy("Withdrawn","已撤回"):copy("Superseded","已修订")} · {v.source_revision}
          <br/><span lang="zh-CN">{v.zh||"—"}</span> / <span lang="en-US">{v.en||"—"}</span>
        </p>)}
      </details>}
    </Panel>
    {draft && !stale && current?.status!=="RETIRED" && <BilingualEntityPanel key={draft.id} actor={actor}
      entityType="category_label_draft" entityId={draft.id} entityLabel={draft.slug}
      sourceLocale={draft.source_locale} targetLocale={draft.source_locale==="en-US"?"zh-CN":"en-US"}
      fields={[{field_key:"display_name",label:copy("Category name","类目名称"),source_text:draft.source_text,source_revision:draft.source_revision}]}
      categoryPublication={{allowReview,autoFill:draft.auto_fill,refresh:reload,
        publish:async (translationId,key)=>{
          await request(path+"/"+draft.id+"/publish","POST",{translation_id:translationId},key);
          setSelection(draft.slug);
          setMessage(copy("The reviewed names are published. Admission status was not changed.","已发布审核通过的名称，准入状态未改变。"));
          reload(); onPublished();
        }}}/>}
  </div>;
}
