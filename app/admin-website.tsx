"use client";

import { useState, useEffect, useLayoutEffect, useRef } from "react";
import { PublicReportDesk } from "./public-report-desk";
import { Action, ErrorBlock, Field, Form, Panel, request, Select, Table, Tag, text, useLoad, useWorkspaceStamp, RequestError } from "./ui";
import type { Actor } from "../packages/core/common";
import { useLocale } from "./locale-context";
import { type CmsCopy, type CmsChanges, cmsDetailFor, cmsVersion, draftFor, localChanges,
  appliesTo, previewMatches, cmsTerm, cmsError, cmsReadable, rollbackAllowed } from "./admin-website-editor";

type Row = Record<string, any>;

const STATUS_TONE: Record<string, "green" | "blue" | "yellow" | "red" | "gray"> = {
  published: "green",
  in_review: "blue",
  draft: "yellow",
  archived: "gray",
};

const MEDIA_TONE: Record<string, "green" | "blue" | "yellow" | "red" | "gray"> = {
  owned: "green",
  licensed: "blue",
  synthetic_demo: "yellow",
  authorized_redacted: "blue",
  revoked: "red",
};

function TextControl({
  label,
  value,
  onChange,
}: {
  label: string;
  value: string;
  onChange: (next: string) => void;
}) {
  return (
    <label>
      {label}
      <input type="text" value={value} onChange={(e) => onChange(e.target.value)} />
    </label>
  );
}

function SelectControl({
  label,
  value,
  onChange,
  options,
  unavailable,
}: {
  label: string;
  value: string;
  onChange: (next: string) => void;
  options: Array<[string, string]>;
  unavailable?: string;
}) {
  const missing=!!unavailable && !!value && !options.some(([v])=>v===value);
  return (
    <label>
      {label}
      <select value={missing?"!missing":value} onChange={(e) => onChange(e.target.value)}>
        {missing && <option disabled value="!missing">{unavailable}</option>}
        {options.map(([val, lbl]) => (
          <option key={val} value={val}>
            {lbl}
          </option>
        ))}
      </select>
    </label>
  );
}

type Tab="pages"|"media"|"seo"|"funnel"|"examples"|"contact_routes";
type Load=ReturnType<typeof useLoad>;
type Notice={message:[string,string]; error?:boolean; page?:ReturnType<typeof cmsVersion>&{id:string}};
type Run=(current:()=>boolean)=>Promise<void>;
const base="/staff/admin/website";

function useWords() {
  const {locale}=useLocale();
  const copy:CmsCopy=(en,zh)=>locale==="zh-CN"?zh:en;
  return {locale,copy,term:(key:string)=>cmsTerm(key,copy)};
}
const ready=cmsReadable;
function ReadStatus({load,retry=load.reload}:{load:Load;retry?:()=>void}) {
  const {copy}=useWords();
  if (load.refreshing) return <p role="status">{copy("Checking access and loading…","正在核实权限并读取数据…")}</p>;
  return <>
    <ErrorBlock error={load.denied ? cmsError(copy,undefined,403) : copy("Could not verify current data. The previous view is hidden.","无法核实最新数据，已隐藏此前内容。")}/>
    <button type="button" className="button sm" onClick={retry}>{copy("Retry","重新读取")}</button>
  </>;
}

// The editor is keyed by staff member, page and server version. A late result
// may not update the next view or start another request on its behalf.
function useOperation(handleError:(error:unknown)=>void) {
  const [busy,setBusy]=useState(false);
  const owner=useRef<symbol|null>(null);
  const mounted=useRef(true);
  useLayoutEffect(()=>{
    mounted.current=true;
    return ()=>{mounted.current=false;owner.current=null;};
  },[]);
  function cancel(){owner.current=null;setBusy(false);}
  async function run(task:Run) {
    if (!mounted.current || owner.current) return;
    const token=Symbol();
    owner.current=token;
    setBusy(true);
    const current=()=>owner.current===token;
    try {await task(current);}
    catch(error){if (current()) handleError(error);}
    finally {if(current()) cancel();}
  }
  return {run,busy,cancel};
}

function errorNotice(err:unknown):Notice {
  const {code,status}=err instanceof RequestError ? err : {code:undefined,status:undefined};
  return {error:true,message:[cmsError(en=>en,code,status),cmsError((_,zh)=>zh,code,status)]};
}
function mustRecheck(err:unknown) {
  return !(err instanceof RequestError) || !err.status || err.status>=500 || [401,403,404].includes(err.status)
    || ["VERSION_CONFLICT","CMS_PUBLISH_REQUIRES_REVIEW","MEDIA_REVOKED","INVALID_VERSION_STATE"].includes(err.code??"");
}

export function AdminWebsiteDesk({actor}:{actor:Actor}) {
  const {copy}=useWords();
  if (actor.kind!=="staff" || !actor.roles.some(r=>["super_admin","template_admin","reviewer"].includes(r))) {
    return <ErrorBlock error={cmsError(copy,undefined,403)}/>;
  }
  return <WebsiteWorkspace actor={actor} key={[actor.id,actor.org,...actor.roles].join(":")}/>;
}

function WebsiteWorkspace({actor}:{actor:Actor}) {
  const {copy,term}=useWords();
  const [tab,setTab]=useState<Tab>("pages");
  const [statusFilter,setStatusFilter]=useState("");
  const [selectedPageId,select]=useState<string|null>(null);
  const [changes,setChanges]=useState<Record<string,CmsChanges|undefined>>({});
  const [funnelDays,setFunnelDays]=useState(30);
  const [notice,notify]=useState<Notice>();
  const canPublish=actor.roles.some(r=>r==="super_admin" || r==="reviewer");
  const overviewLoad=useLoad(base+"/overview");
  const pagesLoad=useLoad(tab==="pages" ? base+"/pages?"+(statusFilter?"status="+statusFilter:"") : null);
  const detailLoad=useLoad(tab==="pages" && selectedPageId ? base+"/pages/"+selectedPageId : null);
  const mediaLoad=useLoad(tab==="media" ? base+"/media" : null);
  const seoLoad=useLoad(tab==="seo" ? base+"/seo-audit" : null);
  const funnelLoad=useLoad(tab==="funnel" ? base+"/funnel?days="+funnelDays : null);
  const contactLoad=useLoad(tab==="contact_routes" ? "/staff/admin/public-contact-config" : null);
  const retiredLoad=useLoad(tab==="contact_routes" ? "/staff/admin/public-retired-routes" : null);
  const overview=ready(overviewLoad) && overviewLoad.data?.page_counts && overviewLoad.data?.media_counts &&
    Number.isInteger(overviewLoad.data.funnel_event_total) ? overviewLoad.data : undefined;
  const pages:Row[]|undefined=ready(pagesLoad) && Array.isArray(pagesLoad.data?.pages) ? pagesLoad.data.pages : undefined;
  const detail=pages && ready(detailLoad) && cmsDetailFor(detailLoad.data,selectedPageId) ? detailLoad.data : undefined;
  const page=detail?.page;
  const activeLoad=tab==="media"?mediaLoad:tab==="seo"?seoLoad:tab==="funnel"?funnelLoad:tab==="contact_routes"?contactLoad:pagesLoad;
  const directory=useOperation(err=>{notify(errorNotice(err));if(mustRecheck(err))refresh();});
  const tabs:[Tab,string][]=[
    ["pages",copy("Pages and publishing","页面内容与发布流")],["media",copy("Public media rights","公开媒体与图片授权")],
    ["examples",copy("Report examples","示例报告与撤销")],["seo",copy("SEO and indexing","SEO 与索引健康检查")],
    ["funnel",copy("Visitor conversion","获客转化漏斗")],["contact_routes",copy("Contact & retired routes","公开联系与下线路由")],
  ];
  function refresh() {
    overviewLoad.reload();
    if (tab==="contact_routes") {contactLoad.reload();retiredLoad.reload();return;}
    if (tab!=="examples") activeLoad.reload();
    if (selectedPageId && tab==="pages") detailLoad.reload();
  }
  function switchTab(next:Tab) {
    if(tab===next)return;
    directory.cancel();notify(undefined);setTab(next);
    if(next==="pages") {pagesLoad.reload();detailLoad.reload();}
    if(next==="media") mediaLoad.reload();
    if(next==="seo") seoLoad.reload();
    if(next==="funnel") funnelLoad.reload();
    if(next==="contact_routes") {contactLoad.reload();retiredLoad.reload();}
  }
  function openPage(id:string|null) {
    notify(undefined);select(id);detailLoad.reload();
  }
  function feedback(n:Notice|undefined) {
    if (!n) return null;
    const v=n.page;
    if(v && (!page || page.id!==v.id || v.expected_revision!==page.draft_revision || v.expected_updated_at!==page.updated_at)) return null;
    return n.error ? <ErrorBlock error={copy(...n.message)}/> : <p className="notice" role="status">{copy(...n.message)}</p>;
  }
  const counts=overview?.page_counts;
  return <div className="stack">
    <Panel title={copy("Website content and publishing","官网内容、SEO 与发布")}
      subtitle={copy("Bilingual drafts, independent review, media rights and search visibility. Prices and policies come from approved sources.","双语草稿、独立审核、媒体授权与搜索展示。价格及政策引用已批准的配置。")}
      badge={overview && canPublish && <Action disabled={directory.busy} run={()=>directory.run(async current=>{
        const res=await request(base+"/seed-init","POST",{});
        if(!current())return;
        if(!Number.isInteger(res?.seeded_pages) || !Number.isInteger(res?.seeded_media)) throw new Error();
        notify({message:["Defaults checked. Pages added: "+res.seeded_pages+". Media added: "+res.seeded_media+".",
          "已核对默认内容，新增页面 "+res.seeded_pages+"，新增媒体 "+res.seeded_media+"。"]});refresh();
      })}>{copy("Initialize default content","初始化默认官网内容")}</Action>}>
      {!overview ? <ReadStatus load={overviewLoad} retry={refresh}/> :
        <div className="kpi-row">
          {[[copy("Published pages","已发布页面"),counts.published??0],[copy("Awaiting review","待审核页面"),counts.in_review??0],
            [copy("Public media","公开媒体资产"),["owned","synthetic_demo","licensed","authorized_redacted"].reduce((n,key)=>n+(overview.media_counts[key]??0),0)],
            [copy("Anonymous events","匿名访问事件"),overview.funnel_event_total]].map(([label,n])=>
            <div className="kpi-card" key={label}><span className="muted small">{label}</span><strong>{n}</strong></div>)}
        </div>}
      <div className="row flexwrap" style={{gap:8,marginTop:12}}>
        {tabs.map(([key,label])=><button key={key} type="button" aria-pressed={tab===key} className={"button"+(tab===key?" primary":"")} onClick={()=>switchTab(key)}>{label}</button>)}
      </div>
      {overview && !notice?.page && feedback(notice)}
    </Panel>
    {overview && tab==="pages" && <div className="grid two">
      <Panel title={copy("Website pages","公开页面清单")} badge={
        <SelectControl label={copy("Filter by status","状态筛选")} value={statusFilter}
          onChange={status=>{setStatusFilter(status);openPage(null);}}
          options={[["",copy("All statuses","全部状态")],...["published","in_review","draft","archived"].map((v):[string,string]=>[v,term(v)])]}/>
      }>
        {!pages ? <ReadStatus load={pagesLoad} retry={refresh}/> :
          <Table headers={[copy("Path","路径"),copy("Type","类型"),copy("Status","状态"),copy("Linked version","关联版本"),term("seo_title_en"),copy("Action","操作")]}
            empty={copy("No matching pages.","暂无匹配页面。")} rows={pages.map(r=>[
              <code className="code" key="slug">{r.slug}</code>,term(r.page_kind),
              <Tag key="st" tone={STATUS_TONE[r.status]??"gray"}>{term(r.status)}</Tag>,
              r.active_version?"v"+r.active_version:copy("Not published","未发布"),
              String(r.seo_title_en??"").slice(0,40),
              <button key="open" type="button" className="button sm" aria-pressed={r.id===selectedPageId} onClick={()=>openPage(r.id)}>
                {copy("Edit / review","编辑 / 审核")}{changes[r.id] && copy(" · Unsaved"," · 未保存")}
              </button>,
            ])}/>}
      </Panel>
      <Panel title={page ? copy("Edit page: ","编辑页面：")+page.slug : copy("Page workspace","页面工作区")}
        subtitle={page ? copy("Draft r","草稿 r")+page.draft_revision+copy(" · Linked version: "," · 关联版本：")+(page.active_version?"v"+page.active_version:"—")
          : !selectedPageId ? copy("Select a website page.","请选择官网页面。") : undefined}>
        {pages && selectedPageId && (!detail ? <ReadStatus load={detailLoad} retry={refresh}/> : <>
          {notice?.page && feedback(notice)}
          <PageEditor key={[page.id,page.draft_revision,page.updated_at].join(":")} actor={actor} detail={detail} canPublish={canPublish}
            changes={changes[page.id]} update={value=>setChanges(previous=>({...previous,[page.id]:value}))}
            refresh={refresh} notify={notify}/>
        </>)}
      </Panel>
    </div>}
    {overview && tab==="examples" && <PublicReportDesk/>}
    {overview && tab==="media" && (ready(mediaLoad) && Array.isArray(mediaLoad.data?.assets) ?
      <MediaRights assets={mediaLoad.data.assets} canPublish={canPublish} refresh={refresh} notify={notify}/> : <ReadStatus load={mediaLoad}/>)}
    {overview && tab==="seo" && (ready(seoLoad) && Array.isArray(seoLoad.data?.items) ? <SeoAudit audit={seoLoad.data}/> : <ReadStatus load={seoLoad}/>)}
    {overview && tab==="funnel" && <Panel title={copy("Anonymous conversion funnel","匿名获客转化漏斗")}
      subtitle={copy("Server-side totals only. No personal identifiers or tracking scripts.","仅统计服务端匿名事件，不含个人标识或第三方追踪脚本。")}
      badge={<SelectControl label={copy("Date range","统计窗口")} value={String(funnelDays)} onChange={v=>setFunnelDays(Number(v))}
        options={[7,30,90].map(n=>[String(n),copy("Last "+n+" days","近 "+n+" 天")])}/>}>
        {ready(funnelLoad) && funnelLoad.data?.window_days===funnelDays && funnelLoad.data?.counts ?
          <Funnel funnel={funnelLoad.data}/> : <ReadStatus load={funnelLoad}/>}
    </Panel>}
    {overview && tab==="contact_routes" && <ContactAndRoutesPanel contactLoad={contactLoad} retiredLoad={retiredLoad} refresh={refresh} notify={notify}/>}
  </div>;
}

type Notify=(notice:Notice|undefined)=>void;

function PageEditor({actor,detail,changes,update,refresh,notify,canPublish}:{
  actor:Actor;detail:Row;changes?:CmsChanges;update:(value?:CmsChanges)=>void;
  refresh:()=>void;notify:Notify;canPublish:boolean;
}) {
  const {copy,term,locale}=useWords();
  const page:Row=detail.page;
  const versions:Row[]=detail.versions;
  const translations:Row[]=detail.translations;
  const mediaOptions:Row[]=detail.media_assets.filter((m:Row)=>m.license_status!=="revoked");
  const version=cmsVersion(page);
  const path=base+"/pages/"+page.id;
  const [preview,setPreview]=useState<Row>();
  const [from,setFrom]=useState(String(versions.at(-1)?.version));
  const [to,setTo]=useState(String(versions[0]?.version));
  const [diff,setDiff]=useState<Row>();
  const [error,setError]=useState<Notice>();
  const conflict=!!changes && !appliesTo(page,changes);
  const draft=draftFor(page,changes);
  const stamp=useWorkspaceStamp();
  const {run,busy}=useOperation(err=>{
    if(mustRecheck(err)) {notify(errorNotice(err));refresh();}
    else setError(errorNotice(err));
  });
  useEffect(()=>{
    if(!preview)return;
    const timer=setTimeout(()=>setPreview(undefined),Math.max(0,Date.parse(preview.expires_at)-Date.now()));
    return ()=>clearTimeout(timer);
  },[preview]);
  const independent=!!page.submitted_by && page.submitted_by!==actor.id && page.updated_by!==actor.id;
  function perform(task:Run) {
    if (conflict) return Promise.resolve();
    return run(async current=>{
      notify(undefined);setError(undefined);setPreview(undefined);setDiff(undefined);
      await task(current);
    });
  }
  function amend(next:Row) {
    if (busy || conflict) return;
    setPreview(undefined);setError(undefined);notify(undefined);
    update(localChanges(page,next));
  }
  function receipt(result:Row,message:[string,string]) {
    notify({page:{id:result.id,...cmsVersion(result)},message});refresh();
  }
  function verifyResult(result:Row|undefined,delta:number) {
    if(result?.id!==page.id || result?.draft_revision!==page.draft_revision+delta || !result?.updated_at)
      throw new RequestError("","VERSION_CONFLICT",409);
  }
  async function saveDraft(current:()=>boolean,applyApproved=false) {
    const saved=await request(path+"/draft","PUT",{
      ...version,...draft,apply_approved_translations:applyApproved,
    });
    if(!current())return;
    verifyResult(saved?.page,1);
    const count=saved.approved_translations_applied;
    const done:[string,string]=applyApproved && Number.isInteger(count)
      ? ["Draft saved. Applied "+count+" approved translations.","草稿已保存，已使用 "+count+" 项批准译文。"]
      : ["Draft saved.","草稿已保存。"];
    // Only the server-confirmed new revision can start a missing-field check.
    try {
      const translation=await request(path+"/translate","POST",{mode:"auto_missing",expected_revision:Number(saved.page.draft_revision)});
      if(!current())return;
      if(!Number.isInteger(translation?.eligible)) throw new Error();
      if(translation.eligible>0) {
        const info=translation.queued
          ? ["Missing translations were queued for review.","缺失译文已排队，生成后待复核。"]
          : translation.manual_fallback
            ? ["Automatic translation is unavailable. You can enter translations manually.","自动翻译暂不可用，可继续手工填写。"]
            : ["Check the translation workspace for ready or pending fields.","请在译文工作台查看已准备或待处理字段。"];
        done[0]+=" "+info[0];done[1]+=info[1];
      }
    } catch {
      if(!current())return;
      const missingNotice: [string, string] = [
        " Missing translations could not be checked. Save again to retry without overwriting reviewed copy.",
        "未能检查缺失译文。可再次保存重试，已复核译文不会被覆盖。",
      ];
      done[0]+=missingNotice[0];done[1]+=missingNotice[1];
    }
    update(undefined);
    receipt(saved.page,done);
  }
  async function runPreview(current:()=>boolean,viewport:"desktop"|"mobile") {
    const issued=await request(path+"/preview-token","POST",{viewport,service_state_sim:"live"});
    if(!current())return;
    if(!issued?.noindex || issued.viewport!==viewport || !/^[A-Za-z0-9_-]{16,128}$/.test(issued.token)) throw new Error();
    const view=await request(base+"/preview/"+issued.token+"?locale="+encodeURIComponent(locale));
    if(!current())return;
    if(!previewMatches(page,view,viewport,Date.now())) throw new RequestError("","VERSION_CONFLICT",409);
    setPreview({page:view.page,viewport,expires_at:view.expires_at,locale});
  }
  async function requestTranslation(current:()=>boolean) {
    const result=await request(path+"/translate","POST",{
      mode:"whole_form",source_locale:"zh-CN",target_locale:"en-US",expected_revision:version.expected_revision,
    });
    if(!current())return;
    receipt(page,result.queued ? ["Translation suggestions queued for review.","翻译建议已排队，生成后待复核。"] :
      result.manual_fallback ? ["Automatic translation unavailable. Enter copy manually.","自动翻译暂不可用，请手动填写。"] :
      ["Check the translation workspace for existing or protected fields.","请在译文工作台核对已有或受保护的字段。"]);
  }
  async function transition(current:()=>boolean,action:"submit"|"publish"|"rollback"|"archive",body:Row) {
    if(changes || (action==="publish" && (!independent || page.status!=="in_review")) || (action!=="submit" && !canPublish))return;
    if(action==="rollback" && !versions.some(v=>v.version===body.target_version && rollbackAllowed(v)))return;
    const result=await request(path+"/"+action,"POST",{...body,...version});
    if(!current())return;
    verifyResult(result?.page,action==="rollback"?1:0);
    const expected=action==="submit"?"in_review":action==="archive"?"archived":"published";
    if(result.page.status!==expected) throw new RequestError("","VERSION_CONFLICT",409);
    if(action==="submit") receipt(result.page,["Submitted for independent review.","已提交独立审核。"]);
    else if(action==="archive") receipt(result.page,["Page archived and removed from navigation and sitemap.","页面已归档，并从公开导航及站点地图移除。"]);
    else {
      const v=result.published_version;
      if(!v?.id || !Number.isInteger(v.version) || v.page_id!==page.id || v.state!=="PUBLISHED" || result.page.active_version_id!==v.id || result.scheduled_future===true)
        throw new RequestError("","VERSION_CONFLICT",409);
      receipt(result.page,action==="rollback"
        ? ["Rolled back to v"+body.target_version+" as a new version, v"+v.version+".","已根据 v"+body.target_version+" 回滚并发布新版本 v"+v.version+"。"]
        : ["Published v"+v.version+".","已发布 v"+v.version+"。"]);
    }
  }
  const options=(mediaKey:string):[string,string][]=>mediaOptions.map(m=>[String(m[mediaKey]),m.asset_key+" ("+term(m.license_status)+")"]);
  const unavailable=copy("Unavailable image. Remove or replace it.","配图已不可用，请移除或更换。");
  const versionOptions:[string,string][]=versions.map(v=>[String(v.version),"v"+v.version]);
  const currentPreview=preview && preview.locale===locale ? preview : undefined;
  const lang=locale==="zh-CN"?"zh":"en";
  const blank=copy("Translation missing","缺少译文");
  return <div className="stack" aria-busy={busy}>
    <div className="actions">
      <Tag tone={STATUS_TONE[page.status]??"gray"}>{term(page.status)}</Tag>
      <Tag tone={page.indexable?"green":"gray"}>{page.indexable?copy("Indexable","可索引"):copy("Not indexed","不索引")}</Tag>
      <span>{term("nav_group")}: {term(page.nav_group)} (#{page.nav_order})</span>
      <button type="button" className="button sm" onClick={refresh} disabled={busy}>{copy("Reload current page","重新读取当前页面")}</button>
    </div>
    {error && <ErrorBlock error={copy(...error.message)}/>}
    {conflict && changes ? <div className="notice warning" role="alert">
      <p>{copy("This page changed. Your unsaved edits from r"+changes.revision+" have not been applied to the newer record. Copy anything you want to keep before discarding them.",
        "页面已更新。基于 r"+changes.revision+" 的未保存修改未套用到新版本，请先复制需要保留的内容再放弃本地修改。")}</p>
      {[{id:"",fields:changes.fields},...changes.blocks].map(group=>Object.entries(group.fields).map(([key,value])=>
        <label key={group.id+":"+key}>{group.id} {term(key)}<textarea readOnly value={String(value??"")}/></label>))}
      <button type="button" className="button" onClick={()=>update(undefined)}>{copy("Discard my local changes and use the server version","放弃本地修改并使用服务器版本")}</button>
    </div> : changes && <p role="status" className="notice">
      {copy("Unsaved changes are kept in this workspace. Save before preview, translation or review.","未保存修改仅保留在当前工作区。请先保存，再预览、请求翻译或送审。")}
    </p>}
    <fieldset className="stack" style={{border:0,margin:0,padding:0,minWidth:0}} disabled={busy || conflict}>
      <div className="grid two">
        {["nav_label_en","nav_label_zh","seo_title_en","seo_title_zh","seo_description_en","seo_description_zh"].map(field=>
          <TextControl key={field} label={term(field)} value={draft[field]??""} onChange={value=>amend({...draft,[field]:value})}/>)}
        <SelectControl label={term("nav_group")} value={draft.nav_group} onChange={v=>amend({...draft,nav_group:v})}
          options={["header","footer_services","footer_company","footer_legal","none"].map(key=>[key,term(key)])}/>
        <SelectControl unavailable={unavailable} label={term("og_image_asset_id")} value={draft.og_image_asset_id??""} onChange={v=>amend({...draft,og_image_asset_id:v||null})}
          options={[["",copy("Default image","默认封面")],...options("id")]}/>
      </div>
      <div className="notice small"><strong>{term("structured_refs")}: </strong>
        <code className="code" translate="no">{JSON.stringify(draft.structured_refs)}</code>{" "}
        {copy("Prices and service times cannot be overridden here.","不可在此覆盖价格或服务时效。")}
      </div>
      {(draft.blocks as Row[]).map((block,idx)=>{
        const change=(field:string,value:unknown)=>amend({...draft,blocks:draft.blocks.map((b:Row,i:number)=>i===idx?{...b,[field]:value}:b)});
        return <section key={block.block_id} className="panel" style={{padding:12}}>
          <div className="row flexwrap">
            <strong>{term(block.block_type)} · {block.block_id}</strong>
            <label className="check"><input type="checkbox" checked={block.enabled!==false}
              onChange={e=>change("enabled",e.target.checked)}/>{term("enabled")}</label>
          </div>
          <div className="grid two">
            {["heading_zh","heading_en"].map(k=><TextControl key={k} label={term(k)} value={block[k]??""} onChange={v=>change(k,v)}/>)}
            {["body_zh","body_en"].map(k=><label key={k}>{term(k)}
              <textarea value={block[k]??""} rows={4} onChange={e=>change(k,e.target.value)}/></label>)}
            <TextControl label={copy("Primary link (internal path)","主要链接（站内相对路径）")} value={block.cta_href??""} onChange={v=>change("cta_href",v||null)}/>
            <SelectControl unavailable={unavailable} label={term("media_asset_key")} value={block.media_asset_key??""} onChange={v=>change("media_asset_key",v||null)}
              options={[["",copy("No image","无配图")],...options("asset_key")]}/>
          </div>
        </section>;
      })}
      <div className="actions">
        <Action primary run={()=>perform(current=>saveDraft(current))}>{copy("Save draft","保存草稿")}</Action>
        <Action run={()=>perform(current=>saveDraft(current,true))}>{copy("Fill blank fields with approved translations","用批准译文补齐空白字段")}</Action>
        <Action disabled={!!changes} run={()=>perform(requestTranslation)}>{copy("Suggest translations (Chinese to English)","生成翻译建议（中译英）")}</Action>
        <Action disabled={!!changes} run={()=>perform(current=>runPreview(current,"desktop"))}>{copy("Desktop draft preview","桌面端草稿预览")}</Action>
        <Action disabled={!!changes} run={()=>perform(current=>runPreview(current,"mobile"))}>{copy("Mobile draft preview","移动端草稿预览")}</Action>
        {page.status!=="in_review" && <Action disabled={!!changes}
          run={()=>perform(current=>transition(current,"submit",{note:"Submitted via Admin Website Desk"}))}>{copy("Submit for independent review","提交独立审核")}</Action>}
        {canPublish && page.status==="in_review" && (independent ?
          <Action primary disabled={!!changes} run={()=>perform(current=>transition(current,"publish",{note:"Approved via Admin Website Desk"}))}>
            {copy("Approve and publish (MFA required)","审批并发布（需二次验证）")}
          </Action> : <small>{copy("A reviewer other than the editor and submitter must publish.","请由编辑人和提交人之外的审核人发布。")}</small>)}
      </div>
    </fieldset>
    {currentPreview && <section className="panel" style={{border:"2px dashed var(--accent, #2563eb)",maxWidth:currentPreview.viewport==="mobile"?390:"100%",overflowWrap:"anywhere"}}>
      <strong>{copy("DRAFT PREVIEW","草稿预览")} · {term(currentPreview.viewport)} · r{page.draft_revision} · noindex</strong>
      <p>{copy("Authorized preview only. Not a published page.","仅供授权预览，不是已发布版本。")}</p>
      <h3>{currentPreview.page["seo_title_"+lang] || blank}</h3>
      <p>{currentPreview.page["seo_description_"+lang] || blank}</p>
      {currentPreview.page.blocks.filter((b:Row)=>b.enabled!==false).map((b:Row)=><section key={b.block_id}>
        <strong>{b["heading_"+lang]||blank}</strong><p>{b["body_"+lang]||blank}</p>
        {b["bullets_"+lang]?.map((v:string,i:number)=><p key={i}>{v}</p>)}
      </section>)}
    </section>}
    {versions.length>0 && <>
      <h3>{copy("Published versions and rollback","不可变发布历史与回滚")}</h3>
      <div className="actions">
        <SelectControl label={copy("Base version","基准版本")} value={from} onChange={v=>{setFrom(v);setDiff(undefined);}} options={versionOptions}/>
        <SelectControl label={copy("Compare with","对比版本")} value={to} onChange={v=>{setTo(v);setDiff(undefined);}} options={versionOptions}/>
        <Action disabled={busy || conflict} run={()=>perform(async current=>{
          const res=await request(path+"/diff?from="+from+"&to="+to);
          if(!current())return;
          if(res?.page_id!==page.id || res.from_version!==Number(from) || res.to_version!==Number(to) || !Array.isArray(res.diff?.changed_fields)) throw new Error();
          setDiff({from,to,fields:res.diff.changed_fields});
        })}>{copy("Compare versions","比较版本差异")}</Action>
      </div>
      {diff && diff.from===from && diff.to===to && <p role="status">{copy("Changed fields: ","变更字段：")}{diff.fields.map(term).join(", ")||copy("None","无变化")}</p>}
      <Table headers={[copy("Version","版本"),copy("Status","状态"),copy("Source","来源"),copy("Published at","发布时间"),copy("Effective from","生效时间"),copy("Action","操作")]}
        rows={versions.map(v=>["v"+v.version,
          <Tag key="state" tone={v.state==="REVOKED"?"red":v.rollback_eligible===true?"green":"gray"}>{v.state==="PUBLISHED" && v.rollback_eligible===false ?
            copy("Not yet effective","待生效"):term(v.state)}</Tag>,
          v.rollback_from_version ? copy("From v","回滚自 v")+v.rollback_from_version : v.is_system_seed?copy("Initial content","初始内容"):copy("Independent review","独立审核"),
          stamp(v.published_at),stamp(v.effective_from),canPublish && rollbackAllowed(v) ?
            <Action key="rb" sm disabled={busy || !!changes} run={()=>perform(current=>transition(current,"rollback",{
              target_version:Number(v.version),reason:"Rollback to v"+v.version+" via admin desk",
            }))}>{copy("Roll back as new version","回滚为新版本")}</Action> : "—",
        ])}/>
    </>}
    {translations.length>0 && <>
      <h3>{copy("Translation review","译文审核状态")}</h3>
      <Table headers={[copy("Field","字段"),copy("Target language","目标语言"),copy("Revision","修订"),copy("Status","状态"),copy("Human lock","人工锁定")]}
        rows={translations.map(tr=>[tr.field_key,tr.locale,"r"+tr.revision,term(tr.status),tr.human_locked?copy("Yes","是"):copy("No","否")])}/>
    </>}
    {canPublish && !["/","/legal","/legal/terms","/legal/privacy"].includes(page.slug) && page.status!=="archived" &&
      <Form disabled={busy || !!changes} label={copy("Check links and archive","核对引用后归档下线")}
        run={f=>perform(current=>transition(current,"archive",{reason:text(f,"reason")}))}>
        <label>{copy("Reason for archiving (at least 6 characters)","归档原因（至少 6 个字符）")}
          <input name="reason" minLength={6} maxLength={500} required/></label>
      </Form>}
  </div>;
}


function MediaRights({assets,canPublish,refresh,notify}:{
  assets:Row[];canPublish:boolean;refresh:()=>void;notify:Notify;
}) {
  const {copy,term}=useWords();
  const {run,busy}=useOperation(err=>{notify(errorNotice(err));if(mustRecheck(err))refresh();});
  const choices=(keys:string[])=>keys.map(id=>({id,label:term(id)}));
  return <div className="grid two">
    <Panel title={copy("Public media and usage rights","公开媒体与图片授权台账")}
      subtitle={copy("Keep private order evidence separate. Revoking rights removes the public reference but cannot recall downloaded copies.",
        "严格隔离私有订单证据。撤销授权会移除公开引用，无法收回历史下载副本。")}>
      <Table headers={[copy("Asset key","素材标识"),copy("Use","用途"),copy("Rights","授权状态"),copy("Illustration","演示标识"),"URL",copy("Action","操作")]}
        empty={copy("No public assets.","暂无公开素材。")}
        rows={assets.map(m=>[
          <code className="code" key="key">{m.asset_key}</code>,term(m.usage_scope),
          <Tag key="st" tone={MEDIA_TONE[m.license_status]??"gray"}>{term(m.license_status)}</Tag>,
          m.demonstration_badge?copy("Yes","是"):copy("No","否"),
          <span key="url" className="small muted">{m.public_url}</span>,
          canPublish && m.license_status!=="revoked" ? <Action key="revoke" sm disabled={busy} run={()=>run(async current=>{
            notify(undefined);
            const res=await request(base+"/media/"+m.id+"/revoke","POST",{reason:"Sample/media authorization revoked by admin"});
            if(!current())return;
            if(res?.asset?.id!==m.id || res.asset.license_status!=="revoked") throw new Error();
            notify({message:["Rights revoked. Previously downloaded copies cannot be recalled.","已撤销授权，无法收回此前已下载的副本。"]});
            refresh();
          })}>{copy("Revoke rights","撤销授权")}</Action> : (m.revoked_reason??"—"),
        ])}/>
    </Panel>
    <Panel title={copy("Register public media","新增公开媒体资产")}
      subtitle={copy("Do not use private paths such as /api/, /private/, /orders/ or /evidence/.","禁止引用 /api/、/private/、/orders/ 或 /evidence/ 私有路径。")}>
      <Form disabled={busy} label={copy("Register asset","登记公开媒体资产")} run={f=>run(async current=>{
        notify(undefined);
        const lic=text(f,"license_status");
        const res=await request(base+"/media","POST",{
          asset_key:text(f,"asset_key"),public_url:text(f,"public_url"),alt_zh:text(f,"alt_zh"),alt_en:text(f,"alt_en"),
          usage_scope:text(f,"usage_scope"),license_status:lic,demonstration_badge:lic==="synthetic_demo",source_origin:text(f,"source_origin"),
        });
        if(!current())return;
        if(!res?.asset?.id || res.asset.asset_key!==text(f,"asset_key")) throw new Error();
        notify({message:["Public media registered.","公开媒体资产已登记。"]});
        refresh();
      })}>
        <Field name="asset_key" label={copy("Asset key (lowercase letters, digits, - and _)","素材标识（小写字母、数字、- 和 _）")}/>
        <Field name="public_url" label={copy("Public URL (/marketing/… or /brand/…)","公开网址（/marketing/… 或 /brand/…）")}/>
        <Field name="alt_zh" label={copy("Chinese alternative text","中文替代文本")}/>
        <Field name="alt_en" label={copy("English alternative text","英文替代文本")}/>
        <Select name="usage_scope" label={copy("Use","使用范围")} value="sample_report" choices={choices(["marketing","sample_report","og_image","brand"])}/>
        <Select name="license_status" label={copy("Rights and redaction","授权与脱敏状态")} value="authorized_redacted"
          choices={choices(["owned","licensed","synthetic_demo","authorized_redacted"])}/>
        <Field name="source_origin" label={copy("Source details","来源说明")} value="redacted_client_authorization"/>
      </Form>
    </Panel>
  </div>;
}

function SeoAudit({audit}:{audit:Row}) {
  const {copy,term}=useWords();
  return <Panel title={copy("SEO, canonical links and sitemap checks","SEO、规范链接与站点地图核验")}>
    <div className="kpi-row">
      <div className="kpi-card"><span className="muted small">{copy("Pages","总页面数")}</span><strong>{audit.total_pages}</strong></div>
      <div className="kpi-card"><span className="muted small">{copy("In sitemap","已纳入站点地图")}</span><strong>{audit.sitemap_included_count}</strong></div>
      <div className="kpi-card"><span className="muted small">{copy("Pages with warnings","存在告警页面")}</span><strong>{audit.pages_with_warnings}</strong></div>
    </div>
    <Table headers={[copy("Path","路径"),copy("Status","状态"),copy("Indexable","可索引"),copy("Sitemap","站点地图"),copy("SEO warnings","SEO 告警")]}
      empty={copy("No pages.","暂无页面。")}
      rows={audit.items.map((i:Row)=>[
        <code className="code" key="slug">{i.slug}</code>,term(i.status),
        i.indexable?copy("Yes","是"):copy("No","否"),
        <Tag key="sitemap" tone={i.sitemap_included?"green":"gray"}>{i.sitemap_included?copy("Included","纳入"):copy("Excluded","排除")}</Tag>,
        i.warnings?.length ? i.warnings.map(term).join(", ") : copy("None","无"),
      ])}/>
  </Panel>;
}

function Funnel({funnel}:{funnel:Row}) {
  const {copy}=useWords();
  const rate=(v?:number)=>typeof v==="number" ? (v*100).toFixed(1)+"%" : copy("Not enough data","样本不足");
  const metrics=[
    ["page_view",copy("Service page views","服务页浏览")],["estimate_started",copy("Estimates started","开始估价")],
    ["estimate_succeeded",copy("Estimates completed","成功出价")],["estimate_manual_quote",copy("Manual quotes","人工报价转化")],
    ["inquiry_submitted",copy("Inquiries sent","提交询价")],["cta_checkout_click",copy("Checkout clicks","点击下单")],
  ];
  return <div className="stack">
    <div className="kpi-row">
      {metrics.map(([id,label])=><div className="kpi-card" key={id}>
        <span className="muted small">{label}</span><strong>{funnel.counts[id]??"—"}</strong>
      </div>)}
    </div>
    <div className="notice small">{funnel.has_data ? <>
      {copy("Estimate completion: ","估价完成率：")}{rate(funnel.conversion_rates?.estimate_completion_rate)}{" · "}
      {copy("Checkout clicks after estimates: ","估价后下单点击率：")}{rate(funnel.conversion_rates?.cta_after_estimate_rate)}
    </> : copy("No visitor events were recorded for this period. No conversion rates are shown.","当前窗口没有真实访客行为记录，不显示转化率。")}</div>
  </div>;
}

function ContactAndRoutesPanel({contactLoad,retiredLoad,refresh,notify}:{
  contactLoad:Load;retiredLoad:Load;refresh:()=>void;notify:Notify;
}) {
  const {copy}=useWords();
  const cfg=contactLoad.data as Row|undefined;
  const routes=(retiredLoad.data?.routes??[]) as Row[];
  const [err,setErr]=useState<Notice>();
  return <div className="stack">
    {err && <ErrorBlock error={copy(...err.message)}/>}
    <Panel title={copy("Public contact widget and SLA","公开官网联系设置与服务时效")}
      subtitle={copy("Configure public support email, optional verified WhatsApp link, business hours, and floating help widget (requires recent MFA).","配置官网公开支持邮箱、已认证 WhatsApp 通道、服务时间与悬浮联系提示（需近期多因素认证）。")}>
      {contactLoad.error ? <ErrorBlock error={cmsError(copy,undefined,403)}/> : !cfg ? <ReadStatus load={contactLoad} retry={refresh}/> :
        <Form label={copy("Save public contact settings","保存公开联系配置")} run={async f=>{
          setErr(undefined);
          try {
            await request("/staff/admin/public-contact-config","PUT",{
              support_email:text(f,"support_email"),
              whatsapp_enabled:f.get("whatsapp_enabled")==="on",
              whatsapp_verified:f.get("whatsapp_verified")==="on",
              whatsapp_number:text(f,"whatsapp_number")||undefined,
              whatsapp_url:text(f,"whatsapp_url")||undefined,
              business_hours_zh:text(f,"business_hours_zh"),
              business_hours_en:text(f,"business_hours_en"),
              response_sla_zh:text(f,"response_sla_zh"),
              response_sla_en:text(f,"response_sla_en"),
              timezone:text(f,"timezone"),
              widget_enabled:f.get("widget_enabled")==="on",
              widget_notice_zh:text(f,"widget_notice_zh"),
              widget_notice_en:text(f,"widget_notice_en"),
            });
            notify({message:["Public contact settings saved.","公开官网联系配置已保存。"]});
            refresh();
          } catch(e) {
            setErr(errorNotice(e));
            throw e;
          }
        }}>
          <div className="grid two">
            <Field name="support_email" label={copy("Public support email","公开客服邮箱")} value={String(cfg.support_email??"")}/>
            <Field name="timezone" label={copy("Display timezone","对外展示时区")} value={String(cfg.timezone??"Asia/Shanghai")}/>
          </div>
          <div className="grid two">
            <Field name="business_hours_zh" label={copy("Business hours (Chinese)","服务时间（中文）")} value={String(cfg.business_hours_zh??"")}/>
            <Field name="business_hours_en" label={copy("Business hours (English)","服务时间（英文）")} value={String(cfg.business_hours_en??"")}/>
          </div>
          <div className="grid two">
            <Field name="response_sla_zh" label={copy("Response SLA (Chinese)","响应时效说明（中文）")} value={String(cfg.response_sla_zh??"")}/>
            <Field name="response_sla_en" label={copy("Response SLA (English)","响应时效说明（英文）")} value={String(cfg.response_sla_en??"")}/>
          </div>
          <div className="grid two">
            <Field name="whatsapp_number" label={copy("WhatsApp display number (optional)","WhatsApp 展示号码（选填）")} value={String(cfg.whatsapp_number??"")}/>
            <Field name="whatsapp_url" label={copy("WhatsApp link URL (optional)","WhatsApp 跳转链接（选填）")} value={String(cfg.whatsapp_url??"")}/>
          </div>
          <div className="grid two">
            <Field name="widget_notice_zh" label={copy("Widget notice (Chinese)","悬浮提示文案（中文）")} value={String(cfg.widget_notice_zh??"")}/>
            <Field name="widget_notice_en" label={copy("Widget notice (English)","悬浮提示文案（英文）")} value={String(cfg.widget_notice_en??"")}/>
          </div>
          <div className="row wrap">
            <label><input type="checkbox" name="widget_enabled" defaultChecked={Boolean(cfg.widget_enabled)}/> {copy("Show contact widget on website","在官网展示联系浮窗")}</label>
            <label><input type="checkbox" name="whatsapp_enabled" defaultChecked={Boolean(cfg.whatsapp_enabled)}/> {copy("Enable WhatsApp entry","开启 WhatsApp 入口")}</label>
            <label><input type="checkbox" name="whatsapp_verified" defaultChecked={Boolean(cfg.whatsapp_verified)}/> {copy("WhatsApp number verified","WhatsApp 已完成认证")}</label>
          </div>
        </Form>}
    </Panel>

    <Panel title={copy("Retired public routes (301 / 410)","公开下线路由与重定向治理 (301 / 410)")}
      subtitle={copy("Manage retired marketing URLs outside reserved portals. Redirect with 301 or serve explicit 410 Gone notices.","管理门户保留前缀以外的公开历史路径，配置 301 重定向或 410 已下线说明。")}>
      {retiredLoad.error ? <ErrorBlock error={cmsError(copy,undefined,403)}/> : !retiredLoad.data ? <ReadStatus load={retiredLoad} retry={refresh}/> : <>
        <Table
          headers={[copy("Path","原路径"),copy("HTTP Status","状态码"),copy("Target / Replacement","目标 / 替代路径"),copy("Title","标题"),copy("Action","操作")]}
          empty={copy("No retired public routes configured.","当前未配置下线路由。")}
          rows={routes.map(r=>[
            <code className="code" key="p">{String(r.path??"")}</code>,
            <Tag key="s" tone={Number(r.http_status)===301?"blue":"yellow"}>{String(r.http_status)}</Tag>,
            <code className="code" key="t">{String(r.redirect_to||r.replacement_path||"/")}</code>,
            String(copy(r.title_en??"",r.title_zh??"")),
            <Action sm key="del" run={async()=>{
              setErr(undefined);
              try {
                await request("/staff/admin/public-retired-routes","DELETE",{path:String(r.path)});
                notify({message:[`Deleted retired route ${r.path}.`,`已移除下线路由 ${r.path}。`]});
                refresh();
              } catch(e) { setErr(errorNotice(e)); }
            }}>{copy("Remove","删除")}</Action>,
          ])}
        />
        <details style={{marginTop:12}}>
          <summary className="button sm">{copy("Add or update retired route","新增或更新下线路由")}</summary>
          <Form label={copy("Save retired route","保存下线路由")} run={async f=>{
            setErr(undefined);
            await request("/staff/admin/public-retired-routes","POST",{
              path:text(f,"path"),
              http_status:Number(text(f,"http_status")),
              redirect_to:text(f,"redirect_to")||undefined,
              title_zh:text(f,"title_zh"),
              title_en:text(f,"title_en"),
              reason_zh:text(f,"reason_zh"),
              reason_en:text(f,"reason_en"),
              replacement_path:text(f,"replacement_path"),
            });
            notify({message:["Retired public route saved.","公开下线路由已保存。"]});
            refresh();
          }}>
            <div className="grid two">
              <label>{copy("Public path","原公开路径")}<input name="path" required placeholder="/legacy-services"/></label>
              <label>{copy("HTTP status","状态码")}
                <select name="http_status" defaultValue="410">
                  <option value="301">301 (Moved Permanently)</option>
                  <option value="410">410 (Gone)</option>
                </select>
              </label>
            </div>
            <div className="grid two">
              <label>{copy("Redirect target (for 301, optional)","301 重定向目标（选填）")}<input name="redirect_to" placeholder="/services"/></label>
              <label>{copy("Replacement path (shown on 410 page)","替代引导路径")}<input name="replacement_path" required defaultValue="/"/></label>
            </div>
            <div className="grid two">
              <label>{copy("Title (Chinese)","提示标题（中文）")}<input name="title_zh" required/></label>
              <label>{copy("Title (English)","提示标题（英文）")}<input name="title_en" required/></label>
            </div>
            <div className="grid two">
              <label>{copy("Reason (Chinese)","下线说明（中文）")}<input name="reason_zh" required/></label>
              <label>{copy("Reason (English)","下线说明（英文）")}<input name="reason_en" required/></label>
            </div>
          </Form>
        </details>
      </>}
    </Panel>
  </div>;
}
