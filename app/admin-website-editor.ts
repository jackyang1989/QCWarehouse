import type { Row } from "./ui";

export type CmsCopy = (en:string,zh:string)=>string;
export type CmsChanges = {
  id:string; revision:number; updatedAt:string;
  fields: Row; blocks: {id:string;fields:Row}[];
};

export function cmsVersion(page:Row) {
  return {expected_revision:Number(page.draft_revision),expected_updated_at:page.updated_at};
}

export function cmsDetailFor(data:Row|undefined,id:string|null) {
  const page=data?.page;
  return !!id && page?.id===id && Number.isInteger(page.draft_revision) && page.draft_revision>0
    && typeof page.updated_at==="string" && Number.isFinite(Date.parse(page.updated_at))
    && ["published","in_review","draft","archived"].includes(page.status)
    && Array.isArray(page.draft_blocks) && page.draft_blocks.length>0
    && page.draft_blocks.every((b:Row)=>typeof b?.block_id==="string" && !!b.block_id)
    && new Set(page.draft_blocks.map((b:Row)=>b.block_id)).size===page.draft_blocks.length
    && Array.isArray(data?.versions) && Array.isArray(data.translations) && Array.isArray(data.media_assets);
}

// A published version can still be scheduled. Only the server decides when it takes effect.
export function rollbackAllowed(v:Row) {
  return v.state==="PUBLISHED" && v.rollback_eligible===true && Number.isInteger(v.version) && v.version>0;
}

export function appliesTo(page:Row,changes:CmsChanges) {
  return changes.id===page.id && changes.revision===page.draft_revision && changes.updatedAt===page.updated_at;
}

// Store only typed changes in memory, not a copy of the server document, review
// history, or credentials. Nothing is reapplied across revisions or review transitions.
const editablePage=["nav_group","nav_label_zh","nav_label_en","seo_title_zh","seo_title_en","seo_description_zh","seo_description_en","og_image_asset_id"];
const editableBlock=["enabled","heading_zh","heading_en","body_zh","body_en","cta_href","media_asset_key"];
function delta(current:Row,base:Row,fields:string[]) {
  return Object.fromEntries(fields.filter(k=>(current[k]??null)!==(base[k]??null)).map(k=>[k,current[k]]));
}
export function localChanges(page:Row,draft:Row):CmsChanges|undefined {
  const fields=delta(draft,page,editablePage);
  const blocks=page.draft_blocks.flatMap((block:Row,i:number)=>{
    const changed=delta(draft.blocks[i],block,editableBlock);
    return Object.keys(changed).length ? [{id:block.block_id,fields:changed}] : [];
  });
  if (!Object.keys(fields).length && !blocks.length) return;
  return {id:page.id,revision:page.draft_revision,updatedAt:page.updated_at,fields,blocks};
}
export function draftFor(page:Row,changes?:CmsChanges):Row {
  const patch=changes && appliesTo(page,changes) ? changes : undefined;
  return {
    ...Object.fromEntries(editablePage.map(k=>[k,page[k]])),...patch?.fields,
    indexable:page.indexable,nav_order:page.nav_order,structured_refs:page.structured_refs ?? {},
    blocks:page.draft_blocks.map((b:Row)=>({...b,...patch?.blocks.find(x=>x.id===b.block_id)?.fields})),
  };
}

export function previewMatches(page:Row,preview:Row,viewport:string,now:number) {
  return preview?.page?.id===page.id && preview.page.draft_revision===page.draft_revision
    && preview.page.status===page.status && preview.viewport===viewport && Array.isArray(preview.page.blocks)
    && preview.noindex===true && preview.preview_watermark===true
    && Date.parse(preview.expires_at)>now;
}

const terms:Record<string,[string,string]>={
  published:["Published","已发布"],in_review:["Awaiting review","待审核"],draft:["Draft","草稿"],archived:["Archived","已归档"],
  revoked:["Revoked","已撤销"],owned:["Owned","自有"],licensed:["Licensed","商业授权"],synthetic_demo:["Illustration","演示素材"],
  authorized_redacted:["Authorized redacted copy","已授权脱敏副本"],marketing:["Marketing","推广"],sample_report:["Sample report","示例报告"],
  og_image:["Social preview","分享封面"],brand:["Brand","品牌"],home:["Home","首页"],catalog:["Catalog","服务目录"],service:["Service","服务"],
  categories:["Categories","品类"],workflow:["Process","流程"],pricing:["Pricing","计价"],report_guide:["Report guide","报告指南"],
  faq:["FAQ","常见问题"],contact:["Contact","联系"],legal:["Legal","条款与政策"],header:["Header","顶栏"],
  footer_services:["Footer: services","页脚：服务"],footer_company:["Footer: company","页脚：公司"],footer_legal:["Footer: legal","页脚：政策"],none:["Not in navigation","不加入导航"],
  hero:["Hero","首屏"],section_intro:["Introduction","介绍"],feature_list:["Features","功能列表"],callout:["Callout","提示"],
  media_showcase:["Media","媒体展示"],faq_item:["Question and answer","问答"],cta_banner:["Action banner","操作横幅"],
  untranslated:["Not translated","未翻译"],queued:["Queued","排队中"],machine_draft:["Machine draft","机器初稿"],
  human_draft:["Human draft","人工初稿"],pending_review:["Awaiting review","待复核"],approved:["Approved","已批准"],stale:["Out of date","已过时"],failed:["Failed","失败"],
  nav_label_en:["English navigation label","英文导航标题"],nav_label_zh:["Chinese navigation label","中文导航标题"],
  seo_title_en:["English SEO title","英文 SEO 标题"],seo_title_zh:["Chinese SEO title","中文 SEO 标题"],
  seo_description_en:["English SEO description","英文 SEO 描述"],seo_description_zh:["Chinese SEO description","中文 SEO 描述"],
  heading_en:["English heading","英文标题"],heading_zh:["Chinese heading","中文标题"],body_en:["English body","英文正文"],body_zh:["Chinese body","中文正文"],
  nav_group:["Navigation group","导航分组"],nav_order:["Navigation order","导航顺序"],og_image_asset_id:["Social preview image","分享封面"],
  enabled:["Enabled","启用"],cta_href:["Primary link","主要链接"],media_asset_key:["Image","配图"],structured_refs:["Controlled references","受控引用"],
  blocks:["Content blocks","内容区块"],indexable:["Indexing","索引"],desktop:["Desktop","桌面端"],mobile:["Mobile","移动端"],
  en_title_over_75_chars:["English title exceeds 75 characters","英文标题超过 75 个字符"],
  en_desc_over_165_chars:["English description exceeds 165 characters","英文描述超过 165 个字符"],
  slug_conflicts_with_retired_route:["Conflicts with a retired path","路径与已下线路由冲突"],og_image_revoked:["Social image revoked","分享封面已撤销"],
};
export function cmsTerm(code:string,copy:CmsCopy) {
  if (!code) return "—";
  if (code.startsWith("revoked_media:")) return copy("Revoked media: ","已撤销媒体：")+code.slice(14);
  const key=code.toLowerCase();
  return Object.hasOwn(terms,key) ? copy(...terms[key]) : code;
}

const messages:Record<string,[string,string]>={
  VERSION_CONFLICT:["This page changed. Check the latest revision before continuing.","页面版本已变化，请核对最新版本再继续。"],
  SOD_CONFLICT:["A different reviewer must publish this change. Neither editor nor submitter can approve it.","请由其他人独立审核发布。编辑人和提交人不能自审。"],
  CMS_PUBLISH_REQUIRES_REVIEW:["Submit the saved draft for independent review first.","请先提交已保存的草稿供独立审核。"],
  UNSAFE_CMS_CONTENT:["Use plain text without scripts or unsafe links.","请使用纯文本，不要添加脚本或不安全链接。"],
  UNSAFE_CTA_HREF:["Enter an internal path beginning with /.","请填写以 / 开头的站内相对路径。"],
  BROKEN_CTA_TARGET:["Select a valid public or customer destination.","请选择有效的公开页或客户页面。"],
  CTA_POINTS_TO_RETIRED_ROUTE:["Replace the link to the retired path.","请更换指向已下线路径的链接。"],
  CTA_POINTS_TO_ARCHIVED_PAGE:["Replace the link to the archived page.","请更换指向归档页面的链接。"],
  MEDIA_NOT_FOUND:["Choose an available public asset.","请重新选择有效的公开素材。"],
  MEDIA_REVOKED:["Media rights were revoked. Choose another asset.","该素材已撤销授权，请更换素材。"],
  DUPLICATE_ASSET_KEY:["This asset key is in use. Choose a different key.","素材标识已占用，请更换标识。"],
  PRIVATE_PATH_FORBIDDEN:["Public media cannot reference private records.","公开素材不能引用私有记录。"],
  INVALID_PUBLIC_MEDIA_URL:["Check the public media URL.","请核对公开素材网址。"],
  CORE_PAGE_PROTECTED:["This core page cannot be archived.","核心页面不能归档。"],
  CMS_INBOUND_LINKS_EXIST:["Other pages still link here. Update those links before archiving.","仍有页面指向此处。请先修改引用链接再归档。"],
  INVALID_VERSION_STATE:["Only effective published versions can be used for rollback.","只能从已生效的发布版本回滚。"],
  PREVIEW_EXPIRED:["The draft preview expired. Generate a new preview.","预览已过期，请重新生成。"],
  PREVIEW_REVOKED:["Preview access has been revoked.","预览权限已撤销。"],
  PREVIEW_NOT_FOUND:["Preview unavailable. Generate a new preview.","无法读取预览，请重新生成。"],
  NETWORK_ERROR:["Connection lost. Reload to verify the result before trying again.","连接中断，结果尚未确认，请重新读取核实后再试。"],
  STAFF_REAUTH_REQUIRED:["Sign in with your staff second factor again to continue.","请重新登录并完成员工二次验证。"],
  CMS_TRANSLATION_REQUIRED:["Check the required titles, navigation labels, descriptions and both languages.","请核对必填标题、导航文案、描述及双语内容。"],
  INVALID_REQUEST:["Check required fields, lengths and formats.","请检查必填项、长度和格式。"],
};
export function cmsError(copy:CmsCopy,code?:string,status?:number) {
  if (code && Object.hasOwn(messages,code)) return copy(...messages[code]);
  if (status===401 || status===403 || status===404) return copy("Record unavailable. Check your staff sign-in and permissions.","记录不可访问，请核对员工登录状态和权限。");
  return copy("Unable to verify the result. Reload the record before trying again.","未能确认结果，请重新读取核实后再试。");
}

export function cmsReadable(load:{refreshing:boolean;error:string;denied:boolean;interrupted:boolean;data?:Row}) {
  return !!load.data && !load.refreshing && !load.error && !load.denied && !load.interrupted;
}
