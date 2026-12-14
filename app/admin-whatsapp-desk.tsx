"use client";

import Link from "next/link";
import { useRef, useState } from "react";
import { useLocale } from "./locale-context";
import { ErrorBlock, Form, Panel, Table, Tag, checked, request, text, useLoad, useWorkspaceStamp, type Row } from "./ui";

type Translate = (zh: string, en: string) => string;
type SectionProps = { data: Row; l: Translate };
type ManageProps = SectionProps & { done: (message: string) => void; demo: boolean };
const root = "/staff/admin/whatsapp";
const secretTypes = ["access_token", "app_secret", "verify_token"];
const names: Record<string,[string,string]> = {
  access_token: ["发送令牌","Access token"], app_secret: ["回调签名密钥","App secret"],
  verify_token: ["回调验证令牌","Verify token"], sandbox: ["沙盒 · 合成","Sandbox · synthetic"],
  live: ["正式环境","Live"], provider: ["供应商","Provider"], unconfirmed: ["来源待核","Unconfirmed"],
  verified: ["已核验","Verified"], unconfigured: ["未配置","Not configured"],
  pending_verification: ["待核验","Verification pending"], suspended: ["暂停","Suspended"],
  APPROVED: ["已批准","Approved"], PAUSED: ["已暂停","Paused"], REJECTED: ["已拒绝","Rejected"],
  DISABLED: ["已停用","Disabled"], PENDING: ["待批准","Pending"], UTILITY: ["事务","Utility"],
  MARKETING: ["营销","Marketing"], AUTHENTICATION: ["身份验证","Authentication"],
  submitted: ["已提交","Submitted"], delivered: ["已送达","Delivered"], read: ["已读","Read"],
  queued: ["排队中","Queued"], failed: ["失败","Failed"], suppressed: ["已抑制","Suppressed"],
  deferred: ["待重试","Deferred"], unknown: ["结果待核","Unknown"],
};
const label = (s:string, l:Translate) => names[s] ? l(...names[s]) : s;
const money = (cents:string | number | null, currency:string) => cents == null ? "—" : currency + " " + (Number(cents)/100).toFixed(2);

export function AdminWhatsAppDesk({ demo }: { demo:boolean }) {
  const { locale } = useLocale();
  const l:Translate = (zh,en) => locale.startsWith("zh") ? zh : en;
  const stamp = useWorkspaceStamp();
  const [notice, setNotice] = useState("");
  const [tab, change] = useState("overview");
  const {data,error,reload} = useLoad(root+"/config");
  const done = (message:string) => { setNotice(message); reload(); };
  const cfg = data?.config;
  const tabs = [
    ["overview",l("投递、授权与费用","Delivery, consent & costs")],
    ["config",l("渠道与限额","Channel & limits")],
    ["secrets",l("凭证轮换","Credentials")],
    ["templates",l("多语言模板","Localized templates")],
  ];
  return <>
    <div className="page-head row">
      <div><h1>WhatsApp Cloud API</h1>
        <p className="muted">{l("写入需 15 分钟内完成员工二次验证。页面不直接发送消息。","Changes require staff MFA within 15 minutes. This desk does not send messages.")}</p>
      </div>
      <div className="head-actions">
        <Link className="button sm" href="/admin/notifications">{l("通知中心","Notification center")}</Link>
        <button className="button sm" onClick={()=>done("")}>{l("刷新","Refresh")}</button>
      </div>
    </div>
    {error ? <ErrorBlock error={error}/> : !data || !cfg ? <p role="status">{l("读取中…","Loading…")}</p> : <>
      <div className="admin-kv-grid">{[
        [l("发送状态","Sending"),cfg.enabled ? l("已开启","Enabled") : l("已关闭","Disabled")],
        [l("环境","Environment"),label(cfg.environment,l)],
        [l("商户与号码","Account & number"),label(cfg.verification_status,l)],
        [l("最近核验","Last verified"),stamp(cfg.last_verified_at)],
      ].map(([k,v])=><div className="kv-card" key={k}><span className="k">{k}</span><strong>{v}</strong></div>)}</div>
      <nav className="admin-tabs">{tabs.map(([k,v])=>
        <button className={"button sm"+(k===tab?" primary":"")} key={k} aria-pressed={k===tab}
          onClick={()=>{change(k);setNotice("");}}>{v}</button>)}</nav>
      {notice && <p className="notice" role="status">{notice}</p>}
      {tab==="overview" && <WhatsAppFacts data={data} l={l}/>}
      {tab==="config" && <Settings key={cfg.updated_at} {...{ data,l,demo,done }}/>}
      {tab==="secrets" && <Credentials key={cfg.environment} {...{ data,l,demo,done }}/>}
      {tab==="templates" && <Templates {...{ data,l,demo,done }}/>}
    </>}
  </>;
}

export function WhatsAppFacts({data,l}:SectionProps) {
  const stamp = useWorkspaceStamp();
  const { config, audience, events } = data;
  return <>
    <Panel title={l("接收授权与服务窗口","Consent & service window")}
      subtitle={l("仅统计已核验且独立授权的活跃客户。24 小时按客户原消息时间计算，窗口外仅适用已批准模板。","Active customers need a verified number and separate consent. Only approved templates apply outside 24 hours from the original inbound message.")}>
      <div className="admin-kv-grid">{[
        [l("登记号码","Registered"),audience.registered],[l("已核验","Verified"),audience.verified],
        [l("有效授权","Active consent"),audience.opted_in],[l("24 小时窗口内","In 24h window"),audience.in_window],
      ].map(([k,v])=><div className="kv-card" key={k}><span className="k">{k}</span><strong>{v}</strong></div>)}</div>
      <p>{l("最近一分钟提交 / 每分钟上限","Attempts last minute / limit")}：{events.attempts_in_minute} / {config.rate_limit_per_minute}</p>
    </Panel>
    <Panel title={l("本月费用","Month-to-date costs")}
      subtitle={l("未知金额待核，不按零费用处理。沙盒记录与正式支出分开。","Unknown costs remain pending. Sandbox records are separate from provider spend.")}
      badge={<Tag tone="blue">{l("月预算","Monthly budget")} · {config.monthly_budget_cents==null ? l("未设","Not set") : money(config.monthly_budget_cents,"USD")}</Tag>}>
      <Table headers={[l("来源","Origin"),l("笔数","Entries"),l("已记账","Billed"),l("估算","Estimated"),l("金额待核","Pending amount")]}
        rows={data.spend.map((r:Row)=>[label(r.test_scope?"sandbox":"provider",l),r.records,money(r.actual_cents,r.currency),money(r.estimate_cents,r.currency),
          <Tag key="pending" tone={r.pending?"yellow":"gray"}>{r.pending}</Tag>])} empty={l("本月无费用记录。","No entries this month.")}/>
    </Panel>
    <Panel title={l("最近 40 条投递","Latest 40 deliveries")}
      subtitle={l("已处理签名回调","Processed signed webhooks")+" "+events.processed+" · "+l("最近处理","Latest")+" "+stamp(events.last_processed_at)}>
      <Table headers={[l("来源","Origin"),l("模板 / 语言","Template / language"),l("结果","Outcome"),l("最近进展","Last progress"),l("异常原因","Reason")]}
        empty={l("暂无投递记录。","No deliveries yet.")}
        rows={data.receipts.map((r:Row)=>[label(r.scope,l),[r.template_code,r.rendered_locale].filter(Boolean).join(" · "),
          <Tag key="state" tone={["read","delivered"].includes(r.state)?"green":r.state==="failed"?"red":"yellow"}>{label(r.state,l)}</Tag>,
          stamp(r.updated_at),r.error_code ?? "—"])}/>
    </Panel>
  </>;
}

function Settings({data,l,demo,done}:ManageProps) {
  const cfg=data.config;
  const secrets:Row[] = data.configured_secrets.filter((s:Row)=>s.environment===cfg.environment);
  const missing = secretTypes.filter(name=>!secrets.some(s=>s.secret_name===name));
  const ready = cfg.verification_status==="verified" && cfg.business_account_id && cfg.phone_number_id && !missing.length;
  const restricted = demo && cfg.environment==="live";
  const save = async (changes:Row, key?:string) => {
    await request(root+"/config","PUT",{...changes,expected_updated_at:cfg.updated_at},key);
    done(l("渠道设置已保存。","Channel settings saved."));
  };
  const [verification,setStatus] = useState(cfg.verification_status);
  return <>
    <Panel title={l("发送开关","Sending switch")}
      subtitle={l("切换商户、号码或环境前先停用。停用将同时关闭公开客服入口，历史回执仍保留。","Disable before changing identity or environment. Disabling also hides the public contact and retains receipts.")}>
      {!ready && <p className="muted">{l("开启前须核验商户和号码并备齐三项凭证。","Verify both account and number and provision all credentials before enabling.")}
        {missing.length>0 && " "+l("缺少：","Missing: ")+missing.map(n=>label(n,l)).join(" / ")}</p>}
      <Form idempotent disabled={restricted || (!cfg.enabled && !ready)} label={cfg.enabled ? l("停用渠道","Disable channel") : l("启用渠道","Enable channel")}
        run={(_,key)=>save(cfg.enabled?{enabled:false,public_support_contact_enabled:false}:{enabled:true},key)}>
        <label className="check"><input type="checkbox" required/>
          {cfg.enabled ? l("确认停用","Confirm disabling") : l("已获授权启用当前环境的通知","I have authorization to enable notifications in this environment")}</label>
      </Form>
    </Panel>
    <Panel title={l("商户、客服与发送限制","Account, public contact & limits")}
      subtitle={l("保存不会自动开启渠道。此处只登记核验结果，不替代供应商核验。","Saving never activates the channel. This records, but does not perform, provider verification.")}>
      <Form idempotent disabled={restricted} label={l("保存设置","Save settings")} run={(f,key)=>{
        const environment = text(f,"environment") || cfg.environment;
        const business = cfg.enabled ? cfg.business_account_id : text(f,"business") || null;
        const phone = cfg.enabled ? cfg.phone_number_id : text(f,"phone") || null;
        const changed = environment!==cfg.environment || business!==cfg.business_account_id || phone!==cfg.phone_number_id;
        return save({
          environment, business_account_id:business, phone_number_id:phone,
          api_version:text(f,"version"), display_phone_masked:text(f,"display") || undefined,
          public_support_contact_enabled:!changed && checked(f,"public"),
          public_support_phone_masked:text(f,"contact") || undefined,
          verification_status:changed?"pending_verification":verification,
          monthly_budget_cents:text(f,"budget") ? Number(text(f,"budget")) : undefined,
          rate_limit_per_minute:Number(text(f,"rate")),
        },key);
      }}>
        <div className="admin-kv-grid">
          <label>{l("环境","Environment")}<select name="environment" defaultValue={cfg.environment} disabled={cfg.enabled || demo}>
            {["sandbox","live"].map(v=><option value={v} key={v}>{label(v,l)}</option>)}</select></label>
          <label>{l("接口版本","API version")}<input name="version" required pattern="v[0-9]{2}[.][0-9]" defaultValue={cfg.api_version}/></label>
          <label>{l("商户账号 ID","Business account ID")}<input name="business" minLength={3} maxLength={80} disabled={cfg.enabled} defaultValue={cfg.business_account_id??""}/></label>
          <label>{l("发送号码 ID","Phone number ID")}<input name="phone" minLength={3} maxLength={80} disabled={cfg.enabled} defaultValue={cfg.phone_number_id??""}/></label>
          <label>{l("展示号码（脱敏）","Masked display number")}<input name="display" minLength={4} maxLength={32} placeholder="+1 *** *** 0182" required={Boolean(cfg.display_phone_masked)} defaultValue={cfg.display_phone_masked??""}/></label>
          <label>{l("公开客服号码（脱敏）","Masked support number")}<input name="contact" minLength={4} maxLength={32} placeholder="+1 *** *** 0117" required={Boolean(cfg.public_support_phone_masked)} defaultValue={cfg.public_support_phone_masked??""}/></label>
          <label>{l("月预算（美分）","Monthly budget (US cents)")}<input name="budget" type="number" min={0} max={100000000} required={cfg.monthly_budget_cents!=null} defaultValue={cfg.monthly_budget_cents??""}/></label>
          <label>{l("每分钟上限","Limit per minute")}<input name="rate" type="number" min={1} max={6000} required defaultValue={cfg.rate_limit_per_minute}/></label>
          <label>{l("供应商核验结果","Provider verification")}<select name="verification" disabled={cfg.enabled} value={verification} onChange={e=>setStatus(e.target.value)}>
            {["unconfigured","pending_verification","verified","suspended"].map(v=><option key={v} value={v}>{label(v,l)}</option>)}</select></label>
        </div>
        <small>{l("更换环境、商户或号码将回到待核验状态并隐藏公开入口。","Changing identity or environment resets verification and hides the public contact.")}</small>
        {verification==="verified" && cfg.verification_status!=="verified" &&
          <label className="check"><input type="checkbox" name="confirmed" required/>{l("已核实当前身份的供应商凭证","Provider verification confirmed for this identity")}</label>}
        <label className="check"><input type="checkbox" name="public" defaultChecked={cfg.public_support_contact_enabled}/>
          {l("公开已核验的脱敏客服号码","Show verified masked support contact publicly")}</label>
      </Form>
    </Panel>
  </>;
}

function Credentials({data,l,demo,done}:ManageProps) {
  const ref=useRef<HTMLInputElement>(null);
  const stamp=useWorkspaceStamp();
  const env=data.config.environment;
  const [kind,select]=useState(secretTypes[0]);
  const find=(name:string)=>data.configured_secrets.find((s:Row)=>s.environment===env && s.secret_name===name);
  return <Panel title={l("当前环境的加密凭证","Encrypted credentials for this environment")}
    badge={<Tag tone="blue">{label(env,l)}</Tag>}
    subtitle={l("仅显示掩码。轮换后新值立即替换旧值，需与供应商配置同步。","Only masked hints are shown. Rotation immediately replaces the existing value. Coordinate with provider settings.")}>
    <Table headers={[l("用途","Purpose"),l("当前凭证","Current credential"),l("录入时间","Stored")]}
      rows={secretTypes.map(n=>[label(n,l),find(n)?.masked_hint ?? l("缺失","Missing"),stamp(find(n)?.created_at)])}/>
    <p className="muted">{l("回调路径","Webhook path")} · /api/v1/webhooks/whatsapp</p>
    <Form key={kind+":"+String(find(kind)?.created_at)} disabled={demo && env==="live"} label={find(kind)?l("轮换凭证","Rotate credential"):l("加密保存","Encrypt & store")}
      run={async f=>{
        const secret_value=text(f,"value");
        if (ref.current) ref.current.value="";
        await request(root+"/secrets","POST",{environment:env,secret_name:kind,secret_value});
        done(label(kind,l)+l("已更新。"," updated."));
      }}>
      <label>{l("凭证类型","Credential type")}<select value={kind} onChange={e=>select(e.target.value)}>
        {secretTypes.map(n=><option key={n} value={n}>{label(n,l)}</option>)}</select></label>
      <label>{l("新凭证","New credential")}<input ref={ref} autoComplete="new-password" type="password" required minLength={4} maxLength={2048} name="value"/></label>
      {find(kind) && <label className="check"><input type="checkbox" required/>{l("确认替换当前凭证","Confirm replacement")}</label>}
    </Form>
  </Panel>;
}

function Templates({data,l,demo,done}:ManageProps) {
  const [id,select]=useState("");
  const template = data.templates.find((t:Row)=>t.id===id);
  const stamp=useWorkspaceStamp();
  return <Panel title={l("同步供应商模板","Record provider templates")}
    subtitle={l("同名模板按语言区分。请录入已核实的外部状态，此操作不会向 Meta 提交审批。","Each language has its own record. Enter the verified external status. This does not submit templates to Meta.")}>
    <Table headers={[l("名称 / 语言","Name / locale"),l("类别","Category"),l("供应商状态","Provider status"),l("上次同步","Last synced"),l("操作","Action")]}
      empty={l("尚未登记模板。","No templates registered.")}
      rows={data.templates.map((t:Row)=>[t.template_name+" · "+t.locale,label(t.category,l),
        <Tag key="state" tone={t.meta_status==="APPROVED"?"green":"yellow"}>{label(t.meta_status,l)}</Tag>,stamp(t.last_synced_at),
        <button key="edit" className="button sm" onClick={()=>select(t.id)}>{l("查看与更新","Review & edit")}</button>])}/>
    <div className="actions"><button className="button sm" onClick={()=>select("")}>{l("登记新模板或语言","Add template or locale")}</button></div>
    <TemplateForm key={template?.id??"new"} {...{data,l,demo,template}} done={message=>{select("");done(message);}}/>
  </Panel>;
}

function TemplateForm({data,l,demo,template,done}:ManageProps & {template?:Row}) {
  const [body,show]=useState<string>(template?.body_preview??"");
  const [status,select]=useState<string>(template?.meta_status??"PENDING");
  return <Form idempotent disabled={demo && data.config.environment==="live"} label={l("保存模板状态","Save template status")} run={async(f,key)=>{
    const name = text(f,"name"), locale = template?.locale ?? text(f,"locale");
    if (!template && data.templates.some((t:Row)=>t.template_name===name && t.locale===locale)) {
      throw new Error(l("此语言已有同名模板，请从上表更新。","This template already exists. Edit it from the list."));
    }
    await request(root+"/templates","POST",{
      template_name:name, locale, meta_status:status, category:text(f,"category"),
      variable_count:Number(text(f,"variables")),body_preview:body,meta_template_id:text(f,"meta")||undefined,
    },key);
    done(name+" · "+locale+l(" 已保存。"," saved."));
  }}>
    <div className="admin-kv-grid">
      <label>{l("模板名称","Template name")}<input required pattern="[a-z0-9_]{2,120}" name="name" readOnly={!!template} defaultValue={template?.template_name??""}/></label>
      <label>{l("语言","Locale")}<select name="locale" disabled={!!template} defaultValue={template?.locale??"en_US"}><option value="en_US">English</option><option value="zh_CN">{l("简体中文","Simplified Chinese")}</option></select></label>
      <label>{l("类别","Category")}<select name="category" defaultValue={template?.category??"UTILITY"}>
        {["UTILITY","AUTHENTICATION","MARKETING"].map(n=><option key={n} value={n}>{label(n,l)}</option>)}</select></label>
      <label>{l("供应商状态","Provider status")}<select name="state" value={status} onChange={e=>select(e.target.value)}>
        {["PENDING","APPROVED","REJECTED","PAUSED","DISABLED"].map(n=><option key={n} value={n}>{label(n,l)}</option>)}</select></label>
      <label>{l("变量数","Variables")}<input type="number" name="variables" required min={0} max={20} defaultValue={template?.variable_count??0}/></label>
      <label>{l("供应商模板 ID","Provider template ID")}<input name="meta" maxLength={120} defaultValue={template?.meta_template_id??""}/></label>
    </div>
    <label>{l("模板正文（用 {{1}} 等表示变量）","Template body (use {{1}} for placeholders)")}
      <textarea rows={4} name="body" minLength={2} maxLength={1024} required value={body} onChange={e=>show(e.target.value)}/></label>
    {body && <div className="notice" style={{whiteSpace:"pre-wrap",overflowWrap:"anywhere"}}>
      <b>{l("合成预览：","Synthetic preview: ")}</b>{body.replace(/\{\{(\d+)\}\}/g, (_,n)=>"["+l("示例","Sample ")+n+"]")}</div>}
    {status==="APPROVED" && <label className="check"><input type="checkbox" name="approved" required/>{l("已核对批准状态、语言及正文","I verified the approval, language and exact text")}</label>}
  </Form>;
}
