"use client";

import { useEffect, useState } from "react";
import { useLocale } from "./locale-context";
import { ErrorBlock, Form, Panel, Tag, request, text, useLoad, useWorkspaceStamp, type Row } from "./ui";

const path="/staff/admin/public-sample-reports";

export function PublicReportDesk() {
  const zh=useLocale().locale==="zh-CN";
  const say=(en:string,cn:string)=>zh?cn:en;
  const {data,error,reload}=useLoad(path);
  const stamp=useWorkspaceStamp();
  const [source,setSource]=useState("synthetic");
  const [notice,setNotice]=useState("");
  const [selected,setSelected]=useState("");
  useEffect(()=>{
    window.addEventListener("focus",reload);
    return ()=>window.removeEventListener("focus",reload);
  },[reload]);
  if(error)return <><ErrorBlock error={error}/><button type="button" onClick={reload}>{say("Retry","重试")}</button></>;
  if(!data)return <p role="status">{say("Loading examples…","正在读取示例…")}</p>;
  const labels:Record<string,string>={
    product_inspection:say("Item inspection","商品检查"),sample_comparison:say("Sample comparison","样品对比"),
    golden_sample_matching:say("Golden sample matching","确认样比对"),
  };
  const status:Record<string,string>={
    published:say("Published","已公布"),in_review:say("Awaiting independent review","待独立复核"),
    blocked:say("Source authorization unavailable","来源授权失效"),returned:say("Returned","已退回"),
    withdrawn:say("Withdrawn","已撤销"),superseded:say("Replaced","已替代"),
  };
  const checks:Record<string,string>={
    rights:say("Source, usage rights and scope verified","核实来源、授权期限及使用范围"),
    privacy:say("No customer, supplier, staff, device or private order identifiers","无客户、供应商、员工、设备和私单标识"),
    metadata:say("No private photos, EXIF, barcodes or QR data","无私有照片、EXIF、条码和二维码数据"),
    links:say("No private links, share tokens or external resources","无私有链接、分享令牌和外部引用"),
    content:say("Four files match the approved version, measurements and demonstration label","四份文件与批准版本、实测及演示说明一致"),
  };
  const candidates:Row[]=data.candidates;
  const current=candidates.find(x=>x.id===selected)??candidates[0];
  const explanation=say("The copy is independent of any private report. Withdrawing a version disables both languages and all direct links, but cannot recall saved copies.",
    "公开副本与私有报告隔离。撤销版本会同时停用两种语言及文件直链，无法收回此前已下载的副本。");
  function withdraw(id:string,manifest?:string) {
    return <details key={id}><summary>{say("Withdraw from the website","撤销官网展示")}</summary>
      <Form idempotent label={say("Confirm withdrawal","确认撤销")} run={async(f,k)=>{
        const requestBody={reason:text(f,"reason"),acknowledge_saved_copies:f.has("ack")};
        await request(path+"/"+id+(manifest?"/decision":"/retire-legacy"),"POST",
          manifest?{...requestBody,action:"withdraw",manifest_sha256:manifest}:requestBody,k);
        setNotice(say("Publication withdrawn. Previously saved files cannot be recalled.","已撤下，历史下载无法收回。"));reload();
      }}>
        <label>{say("Reason","撤销原因")}<input required name="reason" minLength={4} maxLength={500}/></label>
        <label className="check"><input type="checkbox" name="ack" required/>{say("I understand that saved copies cannot be recalled.","我已知晓，历史下载无法收回。")}</label>
      </Form>
    </details>;
  }
  return <div className="stack">
    <Panel title={say("Website report examples","官网示例报告")} subtitle={explanation}>
      <div className="actions">
        <a className="button sm" href={(zh?"/zh":"")+"/report-guide#live-bilingual-samples"} target="_blank" rel="noreferrer">{say("Check the public page","查看官网实际展示")}</a>
        <button type="button" className="button sm" onClick={reload}>{say("Refresh files and reviews","刷新文件与复核状态")}</button>
      </div>
      {notice&&<p className="notice" role="status">{notice}</p>}
      {!data.controlled_origin?<p className="notice" role="alert">{say("Publishing is disabled: independent storage and cache withdrawal have not been verified. Existing examples can still be withdrawn.",
        "正式公开存储及缓存撤销能力尚未验证，暂停生成与公布。已有示例仍可撤销。")}</p>:
      <details><summary>{say("Prepare a bilingual candidate","制作双语候选副本")}</summary>
        <p className="muted">{say("Use a published template. This action does not publish. A separate reviewer must read all four files.",
          "使用正式已发布模板，制作后不会自动公布。须由另一人逐份查看中英在线版及 PDF。")}</p>
        <Form idempotent label={say("Prepare for review","生成并送审")} run={async(f,k)=>{
          const r=await request(path,"POST",{kind:text(f,"kind"),note:text(f,"note"),
            ...(source==="synthetic"?{source_kind:"synthetic"}:{source_kind:"owned",grant_id:source})},k);
          setSelected(r.id);setNotice(say("Submitted for independent review. The public site is unchanged.","已送独立复核，官网保持原版本。"));reload();
        }}>
          <div className="grid cols2">
            <label>{say("Permitted source","核准来源")}<select name="source" value={source} onChange={e=>setSource(e.target.value)}>
              <option value="synthetic">{say("Isolated demonstration data","隔离演示数据（非客户报告）")}</option>
              {data.grants.map((g:Row)=><option key={g.id} value={g.id}>{say("Company measurement excerpt","机构自有实测摘录")} · {g.rights_code} · {stamp(g.expires_at)}</option>)}
            </select></label>
            <label>{say("Service","服务范围")}<select name="kind" key={source}>
              {Object.entries(labels).filter(([k])=>source==="synthetic"||k==="product_inspection")
                .map(([k,label])=><option key={k} value={k}>{label}</option>)}
            </select></label>
          </div>
          {!data.grants.length&&<p className="muted">{say("No verified company grants. Customer reports, URLs and uploads are not accepted.",
            "暂无有效机构自有授权。禁止使用客户报告、外部地址或自行上传文件。")}</p>}
          <label>{say("Internal reason and scope","内部用途及适用范围")}<input name="note" required minLength={4} maxLength={500}/></label>
        </Form>
      </details>}
    </Panel>
    {current&&<Panel title={say("Version history and review","版本记录与脱敏审核")}>
      <label>{say("Candidate or publication","候选或历史版本")}<select value={current.id} onChange={e=>{setSelected(e.target.value);setNotice("");}}>
        {candidates.map(c=><option key={c.id} value={c.id}>{labels[c.kind]} · v{c.revision} · {status[c.state]} · {c.code}</option>)}
      </select></label>
      <div key={current.id+":"+current.state} className="stack" style={{marginTop:12}}>
        <div><Tag tone={current.state==="published"?"green":current.state==="in_review"?"yellow":"gray"}>{status[current.state]}</Tag> {current.source_kind==="synthetic"
          ?say("Synthetic demonstration","合成演示"):say("Company-owned measurement excerpt","机构自有实测摘录")} · {current.template_ref} · {stamp(current.submitted_at)}</div>
        <div style={{overflowWrap:"anywhere"}}>{say("Example code","示例编号")}: <code>{current.code}</code></div>
        <p>{current.submission_note}</p>
        {current.decision_reason&&<p>{say("Review","复核")} · {stamp(current.decided_at)} · {current.decision_reason}</p>}
        {current.retirement_reason&&<p>{say("Removed","撤下")} · {stamp(current.retired_at)} · {current.retirement_reason}</p>}
        {current.rights_code&&<p>{current.rights_code} · {say("Valid until","授权截止")} {stamp(current.expires_at)} · SHA-256 {current.proof_sha256}</p>}
        <details><summary>{say("Source and file fingerprints","来源与文件摘要")}</summary>
          <div className="code" style={{overflowWrap:"anywhere"}}>{say("Source","来源")}: {current.source_sha256}<br/>{say("Manifest","发布清单")}: {current.manifest_sha256}</div>
        </details>
        {["in_review","published"].includes(current.state)&&<div className="grid cols2">
          {current.files.map((file:Row)=><div className="metric" key={file.locale+file.format}>
            <a href={"/api/v1"+path+"/"+current.id+"/"+file.locale+"/"+file.format} target="_blank" rel="noreferrer">
              {file.locale==="zh-CN"?"中文":"English"} · {file.format==="pdf"?"PDF · "+file.page_count+say(file.page_count===1?" page":" pages"," 页"):say("Online","在线查看")}
            </a>
            <small>{file.opened?say("Opened by you","本人已查阅"):say("Not opened by you","本人未查阅")} · SHA-256 {file.sha256.slice(0,16)}…</small>
          </div>)}
        </div>}
        {current.state==="in_review"&&(current.is_author||!data.can_publish)&&<p className="notice">{say("A different authorized person must review this version.","本版本须由不同的有权人员复核。")}</p>}
        {current.state==="in_review"&&data.can_publish&&!current.is_author&&<>
          {current.files.length===4&&current.files.every((f:Row)=>f.opened)&&data.controlled_origin?
          <Form idempotent label={say("Approve and publish both languages","审核通过并同时公布两种语言")} run={async(f,k)=>{
            await request(path+"/"+current.id+"/decision","POST",{action:"publish",manifest_sha256:current.manifest_sha256,
              reason:text(f,"reason"),checks:Object.fromEntries(Object.keys(checks).map(name=>[name,f.has(name)]))},k);
            setNotice(say("Published. Previous version links have been disabled.","已公布，旧版本链接同步失效。"));reload();
          }}>
            {Object.entries(checks).map(([name,label])=><label key={name} className="check"><input name={name} type="checkbox" required/>{label}</label>)}
            <label>{say("Review evidence","复核依据")}<input name="reason" minLength={4} maxLength={500} required/></label>
          </Form>:<p className="notice">{say("Read the exact four files, then refresh. Publication requires a recent second-factor check.",
            "请逐份查看四个文件后刷新，正式公布前须在近期完成二次认证。")}</p>}
          <details><summary>{say("Return for correction","退回整改")}</summary>
            <Form idempotent label={say("Return this version","确认退回")} run={async(f,k)=>{
              await request(path+"/"+current.id+"/decision","POST",{action:"return",manifest_sha256:current.manifest_sha256,reason:text(f,"reason")},k);
              setNotice(say("Returned. The current publication is unchanged.","已退回，官网原发布版本不变。"));reload();
            }}><label>{say("Required correction","整改要求")}<input name="reason" minLength={4} maxLength={500} required/></label></Form>
          </details>
        </>}
        {data.can_publish&&current.decision==="publish"&&!current.retired_at&&withdraw(current.id,current.manifest_sha256)}
      </div>
    </Panel>}
    {data.historical.length>0&&<Panel title={say("Earlier public test fixtures","历史公开测试样例")} subtitle={say(
      "Synthetic only. Each withdrawal below removes that language’s online and PDF versions.","仅为合成数据。撤销单项会停用对应语言的在线版和 PDF。")}>
      {data.historical.map((h:Row)=><div className="module-row" key={h.id}>
        <div>{labels[h.service_kind]} · {h.locale} · {h.template_version_ref}<br/><small>{h.sample_code}</small></div>
        {data.can_publish&&withdraw(h.id)}
      </div>)}
    </Panel>}
  </div>;
}
