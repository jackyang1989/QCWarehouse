// Standalone, no database or network: node --import tsx --test tests/admin-website-editor.test.mts
import assert from "node:assert/strict";
import test from "node:test";
import {createElement as h} from "react";
import {renderToStaticMarkup as render} from "react-dom/server";
import {AdminWebsiteDesk} from "../app/admin-website";
import {LocaleContext} from "../app/locale-context";
import {
  appliesTo, cmsDetailFor, cmsError, cmsReadable, cmsVersion, draftFor, localChanges,
  previewMatches, rollbackAllowed,
} from "../app/admin-website-editor";

const page={
  id:"a", draft_revision:3, updated_at:"2026-12-12T11:00:00.123Z", status:"in_review",
  nav_label_en:"Original", og_image_asset_id:"logo", submitted_by:"not-a-draft-field",
  structured_refs:{service_type:"compare"},
  draft_blocks:[
    {block_id:"first",heading_en:"Original heading",enabled:true,body_zh:"原文"},
    {block_id:"second",heading_en:"Reviewed heading",enabled:true},
  ],
};
const detail={page,versions:[],media_assets:[],translations:[]};

test("M37: no cached read authorizes editing during a failed or pending request",()=>{
  const load={data:detail,refreshing:false,denied:false,error:"",interrupted:false};
  assert.equal(cmsReadable(load),true);
  for(const override of [{error:"offline"},{interrupted:true},{denied:true},{refreshing:true},{data:undefined}]){
    assert.equal(cmsReadable({...load,...override}),false);
  }
  assert.equal(cmsDetailFor(detail,"a"),true);
  assert.equal(cmsDetailFor(detail,"b"),false);
  assert.equal(cmsDetailFor({...detail,versions:undefined},"a"),false);
  for(const change of [{draft_revision:0},{updated_at:null},{updated_at:"invalid"},{draft_blocks:[null]},
    {draft_blocks:[page.draft_blocks[0],page.draft_blocks[0]]},{status:"unknown"}]){
    assert.equal(cmsDetailFor({...detail,page:{...page,...change}},"a"),false);
  }
});

test("M37: local edits retain only changed values and cannot silently rebase onto another page or review",()=>{
  const draft=draftFor(page);
  assert.equal(localChanges(page,draft),undefined);
  draft.nav_label_en="Typed";
  draft.og_image_asset_id=null;
  draft.blocks[0].heading_en="New heading";
  draft.blocks[0].enabled=false;
  draft.submitted_by="attempted override";
  const changes=localChanges(page,draft);
  assert.deepEqual(changes,{
    id:"a",revision:3,updatedAt:page.updated_at,fields:{nav_label_en:"Typed",og_image_asset_id:null},
    blocks:[{id:"first",fields:{heading_en:"New heading",enabled:false}}],
  });
  const restored=draftFor(page,changes);
  assert.equal(restored.nav_label_en,"Typed");
  assert.equal(restored.blocks[0].enabled,false);
  assert.equal(restored.blocks[1].heading_en,"Reviewed heading");
  assert.equal(restored.submitted_by,undefined);
  assert.equal(page.draft_blocks[0].heading_en,"Original heading");
  for (const diff of [{id:"b"},{draft_revision:4},{updated_at:"2026-12-12T11:00:00.124Z"}]){
    const next={...page,...diff};
    assert.equal(appliesTo(next,changes!),false);
    assert.deepEqual(draftFor(next,changes),draftFor(next));
  }
  assert.deepEqual(cmsVersion(page),{expected_revision:3,expected_updated_at:page.updated_at});
});

test("M37: preview requires this saved draft, viewport, watermark, noindex and expiry",()=>{
  const view={
    page:{...page,blocks:page.draft_blocks}, viewport:"mobile", preview_watermark:true, noindex:true,
    expires_at:"2026-12-12T11:15:00.000Z",
  };
  const now=Date.parse(page.updated_at);
  assert.equal(previewMatches(page,view,"mobile",now),true);
  assert.equal(previewMatches(page,view,"mobile",Date.parse(view.expires_at)),false);
  for(const patch of [{viewport:"desktop"},{preview_watermark:false},{noindex:false},
    {page:{...view.page,draft_revision:2}},{page:{...view.page,status:"draft"}},{page:{...view.page,id:"b"}}]){
    assert.equal(previewMatches(page,{...view,...patch},"mobile",now),false);
  }
});

test("M37: published alone does not authorize rollback, even with a past client-side date",()=>{
  const v={state:"PUBLISHED",version:2,effective_from:"2000-01-01T00:00:00.000Z"};
  assert.equal(rollbackAllowed({...v,rollback_eligible:true}),true);
  for(const patch of [{},{rollback_eligible:false},{rollback_eligible:"true"},{rollback_eligible:true,state:"REVOKED"}]){
    assert.equal(rollbackAllowed({...v,...patch}),false);
  }
});

test("M37: denied staff and customer entry has no management controls in either locale",()=>{
  for(const locale of ["en-US","zh-CN"] as const){
    for(const kind of ["staff","customer"] as const){
      const html=render(h(LocaleContext.Provider,{value:{locale,saving:false,switchLocale:async()=>{}}},
        h(AdminWebsiteDesk,{actor:{id:"unassigned",org:null,kind,roles:kind==="staff"?["receiver"]:["super_admin"]}})));
      assert.match(html,locale==="zh-CN"?/员工登录状态/:/staff sign-in/);
      assert.doesNotMatch(html,/<button|<input|<select|<form/);
    }
  }
  assert.match(cmsError(en=>en,"VERSION_CONFLICT"),/latest revision/);
  assert.match(cmsError((_,zh)=>zh,"SOD_CONFLICT"),/独立审核/);
  assert.doesNotMatch(cmsError(en=>en,"RAW_INTERNAL_ERROR"),/RAW_INTERNAL_ERROR/);
});
