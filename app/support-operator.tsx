"use client";

import Link from "next/link";
import {inquiryHref} from "./inquiry-reference";
import {useState} from "react";
import {BilingualEntityPanel} from "./bilingual-editor";
import {useLocale} from "./locale-context";
import {Action, ErrorBlock, Field, Form, Panel, Select, Table, Tag, checked, request, text, useLoad, useWorkspaceStamp, type Row} from "./ui";
import {CopyId, SlaCountdownBadge} from "./admin-labels";
import {Collaboration, Composer, EventHistory, NewCase, categoryOptions, date, money, options, priorities, teams, titles, type Language} from "./support-actions";

const states:[string,string,string][]=[
  ["open","开放","Open"],["waiting_customer","等待客户","Waiting for customer"],["waiting_internal","内部跟进","Waiting for staff"],
  ["resolved","已解决","Resolved"],["closed","已关闭","Closed"],
];
const categories:[string,string,string][]=[
  ["identity_unclear","包裹认领","Identification"],["receipt_mismatch","实物不符","Receipt mismatch"],
  ["measurement_dispute","质检异议","Inspection dispute"],["return_info_incomplete","退货资料","Return details"],
  ["damage_or_loss","丢损","Damage or loss"],["payment_refund","付款与退款","Billing"],
  ["privacy_share","隐私与分享","Privacy"],["non_standard_quote","非标咨询","Inquiry"],
  ["recovery","账号恢复","Recovery"],["delivery_issue","运送问题","Delivery"],["tracking_exception","物流异常","Tracking"],["disposal","处置","Disposition"],
];
const channels:[string,string,string][]=[["portal","客户中心","Portal"],["staff_proactive","主动跟进","Proactive"],
  ["whatsapp_manual","WhatsApp 人工登记","WhatsApp log"],["email_manual","邮件登记","Email log"],
  ["system_exception","系统异常","System exception"],["public_inquiry","公开询价","Public inquiry"]];
const support="/staff/support";
const ticket=(id:string)=>support+"/tickets/"+id;
const isOpen=(state:string)=>!["resolved","closed"].includes(state);
const status=(l:Language,state:string)=><Tag key={state}>{titles(l,states,state)}</Tag>;
const priority=(l:Language,level:string)=><Tag tone={level==="urgent"?"red":level==="high"?"yellow":"gray"}>{titles(l,priorities,level)}</Tag>;
const link=(id:string)=>"/admin/tickets/"+id;
const staffOptions=(people:Row[])=>people.map(p=>({id:p.id,label:p.display_name}));
function useWords():Language {
  const {locale}=useLocale();
  return (zh,en)=>locale==="zh-CN"?zh:en;
}

export function StaffTicketQueue({actor}:{actor?:Row}={}) {
  const l=useWords(), stamp=useWorkspaceStamp();
  const [filters,filter]=useState({tab:"all",q:"",state:"",priority:"",taxonomy_code:"",page:1});
  const [ids,select]=useState<string[]>([]), [message,notice]=useState("");
  const params=new URLSearchParams(Object.entries(filters).filter(([,v])=>v!=="").map(([k,v])=>[k,String(v)]));
  const list=useLoad(support+"/queue?"+params), overview=useLoad(support+"/overview"), cfg=useLoad(support+"/config");
  const k=overview.data?.kpis;
  const refresh=()=>{list.reload();overview.reload();cfg.reload();};
  const change=(next:Partial<typeof filters>)=>{filter({...filters,page:1,...next});select([]);notice("");};
  const tabs=[["all",l("全部","All")],["mine",l("我的","Mine")],["unassigned",l("待分配","Unassigned")],["waiting_customer",l("等待客户","Waiting for customer")],
    ["waiting_internal",l("内部跟进","Waiting for staff")],["overdue",l("已超时","Overdue")],["resolved",l("已解决","Resolved")]];
  const stats=k?[[l("开放工单","Open"),k.total_open],[l("待分配","Unassigned"),k.unassigned_count],[l("我在处理","Mine"),k.my_open_count],
    [l("等客户 / 等内部","Customer / staff"),k.waiting_customer_count+" / "+k.waiting_internal_count],[l("已超时","Overdue"),k.overdue_count],
    [l("首次人工回复均时（分钟）","First reply (min)"),k.avg_first_human_reply_minutes??"—"]]:[];
  return <>
    <div className="page-head row"><div><h1>{l("客服中心","Support center")}</h1>
      <p>{l("先处理超时和未认领工单，再跟进客户回复与内部协作。","Start with overdue and unassigned cases, then follow up with customers and teams.")}</p></div>
      <div className="actions">
        <Link className="button sm" href="/admin/customers">{l("客户目录","Customers")}</Link>
        <Link className="button sm" href="/admin/privacy">{l("隐私请求与关户","Privacy and closure")}</Link>
        <Link className="button sm" href="/admin/golden-samples">{l("确认样与保管合同","Golden samples and custody")}</Link>
        <Link className="button sm" href="/admin/notifications">{l("通知中心","Notifications")}</Link>
        <button className="button sm" onClick={refresh}>{l("刷新工作台","Refresh")}</button>
      </div>
    </div>
    {(overview.error||cfg.error)&&<ErrorBlock error={overview.error||cfg.error}/>}
    <dl className="admin-kv-grid">{stats.map(([name,value])=><div className="admin-kv-item" key={name}><dt>{name}</dt><dd>{value}</dd></div>)}</dl>
    {cfg.data && !cfg.error && <Panel title={l("客户沟通","Customer communication")}>
      <NewCase l={l} config={cfg.data} refresh={refresh}/>
      <SupportConfig l={l} config={cfg.data} refresh={refresh} actor={actor}/>
    </Panel>}
    <Panel title={l("工单队列","Case queue")}>
      <div className="actions">{tabs.map(([id,name])=><button type="button" key={id} className={"button sm"+(filters.tab===id?" primary":"")}
        onClick={()=>change({tab:id,state:""})}>{name}</button>)}</div>
      <Form inline key={filters.tab} label={l("搜索","Find cases")} run={async f=>change({q:text(f,"q"),state:text(f,"state"),priority:text(f,"priority"),taxonomy_code:text(f,"category")})}>
        <label>{l("单号、客户码、主题或关键词","Case, order, customer code or keyword")}<input name="q" type="search" maxLength={100} defaultValue={filters.q}/></label>
        <Select name="category" label={l("分类","Category")} choices={categoryOptions(l,cfg.data?.categories||[])} value={filters.taxonomy_code} required={false}/>
        <Select name="state" label={l("状态","Status")} choices={options(l,states)} value={filters.state} required={false}/>
        <Select name="priority" label={l("优先级","Priority")} choices={options(l,priorities)} value={filters.priority} required={false}/>
      </Form>
      {message&&<p className="notice" role="status">{message}</p>}
      {ids.length>0 && cfg.data && !list.error && <Form idempotent inline label={l("批量更新","Batch update")+" · "+ids.length} run={async(f,key)=>{
        const r=await request(support+"/tickets/batch-assign","POST",{ticket_ids:ids,assignee_id:text(f,"owner")==="release"?null:text(f,"owner"),reason:text(f,"reason")},key);
        notice(l("已更新 ","Updated ")+r.updated_ids.length+l("，已跳过 ",", skipped ")+r.skipped_ids.length);select([]);refresh();
      }}>
        <label>{l("转派或释放","Assign or release")}<select name="owner" required defaultValue=""><option value="">{l("请选择","Choose")}</option>
          <option value="release">{l("释放待分配","Release to queue")}</option>{staffOptions(cfg.data.assignees).map(p=><option key={p.id} value={p.id}>{p.label}</option>)}</select></label>
        <Field name="reason" label={l("交接说明","Reason")}/>
      </Form>}
      {list.error && <ErrorBlock error={list.error}/>}
      {!list.data && !list.error && <p role="status">{l("正在读取工单…","Loading cases…")}</p>}
      {list.data && !list.error && <>
        <Table headers={[l("选择","Select"),l("工单与最新消息","Case and latest message"),l("客户 · 订单","Customer · order"),l("分类 · 协作组","Category · team"),
          l("优先级 · 状态","Priority · state"),l("负责人","Assignee"),l("响应时限","Due")]}
          rows={list.data.rows.map((r:Row)=>[
            <input key="select" type="checkbox" aria-label={r.public_no} disabled={!isOpen(r.state)} checked={ids.includes(r.id)}
              onChange={e=>select(e.target.checked?[...ids,r.id]:ids.filter(id=>id!==r.id))}/>,
            <div className="cell-stack" key="open"><Link href={link(r.id)}><strong>{r.public_no}</strong> · {r.subject}</Link>
              <small>{r.latest_message || titles(l,channels,r.source_channel)}</small></div>,
            <div className="cell-stack" key="customer">{r.receiving_code && r.customer_user_id ? <Link href={"/admin/customers/"+r.customer_user_id}>{r.receiving_code} · {r.customer_name}</Link> : l("访客","Guest")}
              {r.order_number && <Link href={"/admin/orders/"+r.order_number}>{r.order_number}</Link>}</div>,
            <div className="cell-stack" key="cat">{titles(l,categories,r.category)}<small>{titles(l,teams,r.support_team)}</small></div>,
            <div key="status" className="cell-stack">{priority(l,r.priority)}{status(l,r.state)}</div>,
            r.assignee||(isOpen(r.state)?l("待认领","Unassigned"):"—"),<div key="due" className="cell-stack">{r.is_overdue&&<Tag tone="red">{l("已超时","Overdue")}</Tag>}
              <small>{isOpen(r.state)?stamp(r.next_action_at):"—"}</small><Link href={link(r.id)}>{isOpen(r.state)?l("处理工单","Open case"):l("查看工单","View case")}</Link></div>
          ])} empty={l("当前筛选条件下暂无工单。","No matching cases.")}/>
        <div className="actions">{filters.page>1&&<button className="button" onClick={()=>change({page:filters.page-1})}>{l("上一页","Previous")}</button>}
          {list.data.has_more&&<button className="button" onClick={()=>change({page:filters.page+1})}>{l("下一页","Next")}</button>}</div>
      </>}
    </Panel>
  </>;
}

function SupportConfig({l,config,refresh,actor}:{l:Language;config:Row;refresh:()=>void;actor?:Row}) {
  const [mode,setMode]=useState("category"), [selected,select]=useState(""), [notice,show]=useState("");
  const category=mode==="category";
  const records:Row[]=category ? config.categories : config.quick_replies;
  const record=records.find(r=>r.id===selected);
  const lang=(field:string,labelText:string)=><div className="grid">
    {["zh","en"].map(s=>{
      const name=field+"_"+s;
      return <label key={name}>{labelText} · {s==="zh"?l("中文","Chinese"):"English"}
        {field==="body"?<textarea name={name} required minLength={4} maxLength={2000} defaultValue={record?.[name]}/> :
          <input name={name} required minLength={2} maxLength={category?80:120} defaultValue={record?.[name]}/>}</label>;
    })}
  </div>;
  return <details><summary>{l("分类、响应时限与快捷回复","Categories, response times and quick replies")}</summary>
    <div className="form">
      <label>{l("配置项","Settings")}<select value={mode} onChange={e=>{setMode(e.target.value);select("");show("");}}>
        <option value="category">{l("分类与时限","Category & SLA")}</option>
        <option value="template">{l("快捷回复","Quick replies")}</option></select></label>
      <label>{l("现有记录","Existing settings")}<select value={selected} onChange={e=>{select(e.target.value);show("");}}>
        <option value="">{l("新建","New")}</option>
        {records.map(r=><option key={r.id} value={r.id}>{r.code} · {category?l(r.name_zh,r.name_en):l(r.title_zh,r.title_en)+" v"+r.version}
          {!r.enabled&&l("（停用）"," (disabled)")}</option>)}
      </select></label>
    </div>
    {notice&&<p className="notice" role="status">{notice}</p>}
    <Form key={mode+selected} label={category?l("保存分类","Save category"):l("发布新版快捷回复","Publish reply version")} idempotent
      run={async(f,key)=>{
        const body=category ? {legacy_category:text(f,"legacy"),default_priority:text(f,"priority"),default_team:text(f,"team"),
          response_sla_minutes:Number(text(f,"minutes")),sort_order:record?.sort_order??100,name_en:text(f,"name_en"),name_zh:text(f,"name_zh")} :
          {title_zh:text(f,"title_zh"),title_en:text(f,"title_en"),body_zh:text(f,"body_zh"),body_en:text(f,"body_en"),
            category_code:text(f,"category")||null,high_risk:checked(f,"risk"),variables:record?.variables || []};
        const saved=await request(support+(category?"/categories":"/quick-replies"),"POST",{...body,code:text(f,"code"),enabled:checked(f,"enabled")},key);
        show(l("已保存，刷新后可在业务表单核对。","Saved. Verify in the refreshed form."));refresh();select(saved.id);
      }}>
      <label>{l("业务编码","Code")}<input name="code" value={record?.code} readOnly={Boolean(record)} required
        placeholder={category?"support_case":"SUPPORT.CASE"} pattern={category?"[a-z0-9_]{2,48}":"[A-Z0-9._\\-]{3,48}"}/></label>
      {category ? <>
        {lang("name",l("分类名称","Name"))}
        <Select name="legacy" label={l("业务领域","Business area")} choices={options(l,categories)} value={record?.legacy_category}/>
        <Select name="priority" label={l("默认优先级","Priority")} choices={options(l,priorities)} value={record?.default_priority || "normal"}/>
        <Select name="team" label={l("责任组","Team")} choices={options(l,teams)} value={record?.default_team || "customer_support"}/>
        <Field name="minutes" type="number" min={15} max={43200} value={record?.response_sla_minutes??1440} label={l("首次响应时限（分钟）","First response (minutes)")}/>
      </> : <>
        <Select name="category" label={l("适用分类","Category")} choices={categoryOptions(l,config.categories)} required={false} value={record?.category_code}/>
        {lang("title",l("标题","Title"))}{lang("body",l("正文","Body"))}
        <label className="check"><input name="risk" type="checkbox" defaultChecked={record?.high_risk}/>{l("按高风险回复复核","Require high-risk review")}</label>
      </>}
      <label className="check"><input type="checkbox" name="enabled" defaultChecked={record?.enabled??true}/>{l("启用","Enabled")}</label>
      <label className="check"><input type="checkbox" required/>{l("已核对以上设置，保存后用于新工单或回复","I verified these settings for future cases or replies.")}</label>
    </Form>
    {record && (
      <div style={{marginTop:12}}>
        <BilingualEntityPanel
          key={`${mode}:${String(record.id)}`}
          entityType={category ? "support_category" : "support_macro"}
          entityId={String(record.id)}
          entityLabel={category
            ? `${String(record.code ?? "")} · ${String(record.name_zh ?? record.name_en ?? "")}`
            : `${String(record.code ?? "")} · ${String(record.title_zh ?? record.title_en ?? "")}`}
          purposeCode="KNOWLEDGE_TRANSLATION_DRAFT"
          actor={actor}
          fields={category
            ? [{
                field_key: "name",
                label: l("分类名称","Category name"),
                source_text: String(record.name_zh ?? ""),
              }]
            : [
                {
                  field_key: "title",
                  label: l("回复标题","Reply title"),
                  source_text: String(record.title_zh ?? ""),
                },
                {
                  field_key: "body",
                  label: l("回复正文","Reply body"),
                  source_text: String(record.body_zh ?? ""),
                },
              ]}
        />
      </div>
    )}
  </details>;
}

function localInput(d:string|null) {
  if(!d) return "";
  const time=new Date(d);
  return new Date(time.getTime()-time.getTimezoneOffset()*60000).toISOString().slice(0,16);
}
// Compare local minute inputs to what was rendered, never to a lossy
// round-trip of the server's timestamp. Omitted fields remain untouched.
export function followUpChanges(d:Row,f:FormData) {
  const patch:Row={};
  const category=text(f,"category"),escalation=text(f,"escalation");
  if(category&&category!==d.taxonomy_code)patch.taxonomy_code=category;
  if(escalation&&escalation!==d.escalation_user_id)patch.escalation_user_id=escalation==="clear"?null:escalation;
  if(f.has("priority")&&text(f,"priority")!==d.priority)patch.priority=text(f,"priority");
  if(f.has("team")&&text(f,"team")!==d.support_team)patch.support_team=text(f,"team");
  if(f.has("reason")&&text(f,"reason")!==(d.waiting_reason??"").trim())patch.waiting_reason=text(f,"reason")||null;
  if(f.has("next")&&text(f,"next")!==localInput(d.next_follow_up_at))patch.next_follow_up_at=date(f,"next")??null;
  if(f.has("due")&&text(f,"due")!==localInput(d.next_action_at))patch.next_action_at=date(f,"due")??null;
  return patch;
}
function Governance({data:d,l,refresh}:{data:Row;l:Language;refresh:()=>void}) {
  const [message,setMessage]=useState("");
  const category=d.categories.find((c:Row)=>c.code===d.taxonomy_code&&c.legacy_category===d.category&&c.enabled);
  const categoryLabel=category?l(category.name_zh,category.name_en):titles(l,categories,d.category)+l("（原分类）"," (original category)");
  const owner=d.staff_candidates.find((p:Row)=>p.id===d.escalation_user_id);
  return <>
    <details><summary>{l("时限、责任组与升级","Deadline, team and escalation")}</summary>
      {message && <p role="status">{message}</p>}
      <Form key={d.revision} label={l("更新跟进安排","Update follow-up")} idempotent run={async(f,key)=>{
        const changes=followUpChanges(d,f);
        if(!Object.keys(changes).length){setMessage(l("跟进安排没有更改。","No follow-up changes to save."));return;}
        await request(ticket(d.id)+"/metadata","PATCH",{revision:d.revision,...changes},key);
        setMessage(l("跟进安排已保存","Follow-up saved"));refresh();
      }}>
        <Select name="priority" label={l("优先级","Priority")} choices={options(l,priorities)} value={d.priority}/>
        <Select name="team" label={l("责任组","Team")} choices={options(l,teams)} value={d.support_team}/>
        <label>{l("业务分类","Category")}<select name="category" defaultValue="">
          <option value="">{l("保留：","Keep: ")}{categoryLabel}</option>
          {categoryOptions(l,d.categories).filter(c=>c.id!==d.taxonomy_code).map(c=><option key={c.id} value={c.id}>{c.label}</option>)}
        </select></label>
        <label>{l("升级负责人","Escalate to")}<select name="escalation" defaultValue="">
          <option value="">{l("保留：","Keep: ")}{owner?.display_name??(d.escalation_user_id?l("现有负责人","Existing owner"):l("未指定","None"))}</option>
          {d.escalation_user_id&&<option value="clear">{l("取消指定","Remove owner")}</option>}
          {staffOptions(d.staff_candidates).filter(p=>p.id!==d.escalation_user_id).map(p=><option key={p.id} value={p.id}>{p.label}</option>)}
        </select></label>
        <label>{l("等待原因","Waiting reason")}<input name="reason" maxLength={200} defaultValue={d.waiting_reason || ""}/></label>
        <label>{l("下次跟进（本机时区）","Follow-up (local time)")}<input name="next" type="datetime-local" defaultValue={localInput(d.next_follow_up_at)}/></label>
        <label>{l("响应截止（本机时区）","Due (local time)")}<input name="due" type="datetime-local" defaultValue={localInput(d.next_action_at)}/></label>
      </Form>
    </details>
    {d.duplicate_candidates.length>0 && <details><summary>{l("合并本客户重复工单","Merge duplicate case")}</summary>
      <Form idempotent label={l("合并本单","Merge this case")} run={async(f,key)=>{
        await request(ticket(d.id)+"/merge","POST",{target_ticket_id:text(f,"primary"),reason:text(f,"reason")},key);refresh();
      }}>
        <Select name="primary" label={l("保留的主工单","Keep this case")} choices={d.duplicate_candidates.map((r:Row)=>({id:r.id,label:r.public_no+" · "+r.subject}))}/>
        <Field name="reason" label={l("确认重复的依据","Reason")}/>
        <label className="check"><input type="checkbox" required/>{l("已确认本单重复，合并后保留历史且不再重开","I verified this duplicate. Its history remains; it cannot reopen.")}</label>
      </Form>
    </details>}
  </>;
}

function CustomerContext({data,l}:{data:Row;l:Language}) {
  const stamp=useWorkspaceStamp();
  const ctx=data.customer_360;
  const inquiryLink=data.inquiry && inquiryHref(data.public_no,data.id);
  return <Panel title={l("客户与关联业务","Customer and related work")}>
    {data.customer?.user_id ? <Link href={"/admin/customers/"+data.customer.user_id}>
      {data.customer.receiving_code} · {data.customer.display_name||data.customer.email}</Link> :
      <p>{l("访客","Guest")} · {data.inquiry?.contact_email || l("尚未绑定客户账户","No customer account")}</p>}
    {data.order_number && <p><Link href={"/admin/orders/"+data.order_number}>{l("本单","Linked order")} · {data.order_number}</Link> · {data.order_state}</p>}
    {data.parcel?.tracking_norm && <p>{l("关联包裹","Linked parcel")} · {data.parcel.tracking_norm}</p>}
    {data.source?.item_code && <p>{l("关联实物","Linked item")} · {data.source.item_code}</p>}
    {data.source?.shipment && <p>{l("关联发运","Linked shipment")} · {data.source.shipment.tracking_norm??stamp(data.source.shipment.shipped_at)}</p>}
    {data.source?.report_code && <p>{l("关联报告","Linked report")} · {data.source.report_code}</p>}
    {data.source?.report_release && <p>{l("原发布版","Original release")} · v{data.source.report_release.fact_version} · {data.source.report_release.release_code}</p>}
    {data.source?.report_release?.intent==="evidence_only" && <p className="notice">
      {l("仅复核已有证据。即使实物重新入库，也不得将本申请升级为实物复测。","Evidence only. Returning the item to stock does not authorize a physical retest on this case.")}
    </p>}
    {data.source?.report_release?.intent==="reinspection_request" && <p>{l("客户申请单件复检，须单独审核。","One-sample reinspection requested. Independent approval is required.")}</p>}
    {data.source?.statement_no && <p>{l("关联账单","Linked bill")} · {data.source.statement_no}</p>}
    {data.incident?.id && <p><Link href={"/admin/incidents/"+data.incident.id}>{l("库存事故","Incident")} · {data.incident.item_code}</Link> · {data.incident.status}</p>}
    {data.order_instruction && <p><Link href="/admin/instructions">{l("追加指令与授权","Additional instructions")} · {data.linked_instruction?.public_no}</Link> {data.linked_instruction?.status}</p>}
    {data.inquiry && <p>{inquiryLink ? <Link href={inquiryLink}>{l("咨询与报价","Inquiries and quotes")}</Link>
      : l("无法确认关联咨询。","The linked inquiry could not be verified.")}</p>}
    {ctx && <>
      {ctx.whatsapp && <p>WhatsApp · {ctx.whatsapp.masked_phone} ({ctx.whatsapp.verification_status} / {ctx.whatsapp.consent_status})</p>}
      <p>{l("在库实物","In custody")} · {ctx.active_items_count}</p>
      <details><summary>{l("最近订单、账单、报告与发运","Recent orders, bills, reports and shipments")}</summary>
        <ul>
          {ctx.recent_orders.map((o:Row)=><li key={o.id}><Link href={"/admin/orders/"+o.public_no}>{o.public_no}</Link> · {o.state}</li>)}
          {ctx.open_statements.map((s:Row)=><li key={s.id}>{s.statement_no} · {money(s.total_cents,s.currency)} · {s.state}</li>)}
          {ctx.recent_reports.map((r:Row)=><li key={r.id}>{r.report_code} · v{r.current_fact_version}</li>)}
          {ctx.recent_shipments.map((s:Row)=><li key={s.id}>{s.tracking_norm||l("待填运单","Tracking pending")} · {s.state}</li>)}
        </ul>
      </details>
    </>}
  </Panel>;
}

export function StaffTicket({id,actor}:{id:string;actor:Row}) {
  const l=useWords(), stamp=useWorkspaceStamp();
  const {data,error,reload}=useLoad(ticket(id)), queue=useLoad(support+"/queue?tab=all");
  const refresh=()=>{reload();queue.reload();};
  if(error) return <><ErrorBlock error={error}/><button className="button" onClick={refresh}>{l("重试","Retry")}</button></>;
  if(!data || data.id!==id) return <p role="status">{l("正在读取工单…","Opening case…")}</p>;
  const open=isOpen(data.state), canWork=open&&(data.assignee_id===actor.id || actor.roles.includes("super_admin"));
  const ctx={l,data,actor,refresh};
  const publishedResult=data.events.find((e:Row)=>e.id===data.review_result_event_id)?.delivered_body_snapshot;
  const update=async(body:Row,key?:string)=>{
    await request("/staff/tickets/"+id+"/events","POST",{revision:data.revision,...body},key);
    refresh();
  };
  return <>
    <div className="page-head row">
      <div style={{overflowWrap:"anywhere"}}>
        <Link href="/admin/tickets">← {l("客服工作台","Support center")}</Link>
        <h1>{data.subject}</h1>
        <div className="actions">
          <CopyId value={data.public_no} short={false}/><Tag tone="blue">{titles(l,categories,data.category)}</Tag>
          {status(l,data.state)}{priority(l,data.priority)}
          <SlaCountdownBadge dueAt={data.next_action_at} active={open}/>
        </div>
      </div>
      <div className="actions">
        {data.linked_payment_id && actor.roles.some((role:string)=>["finance","super_admin"].includes(role)) &&
          <Link className="button" href={"/admin/payments/"+data.linked_payment_id}>{l("关联付款","Payment details")}</Link>}
        <button className="button" onClick={refresh}>{l("刷新工单","Refresh case")}</button>
      </div>
    </div>
    <div style={{display:"flex",flexWrap:"wrap",gap:14,alignItems:"flex-start",overflowWrap:"anywhere"}}>
      <aside style={{flex:"1 1 190px",minWidth:0}}>
        <Panel title={l("切换工单","Switch case")}>
          <small>{l("切换前请先保存文字草稿，附件不会保留。","Save drafts before switching cases. Files will not be kept.")}</small>
          {queue.error && <ErrorBlock error={queue.error}/>}
          <div className="cell-stack" style={{maxHeight:"min(32vh,360px)",overflowY:"auto",marginTop:10}}>
            {(queue.data?.rows||[]).map((r:Row)=><Link key={r.id} href={link(r.id)}
              aria-current={id===r.id?"page":undefined} className={id===r.id?"notice":"card"} style={{padding:8}}>
              <strong>{r.public_no}</strong>
              <div>{r.subject}</div>
              <small>{isOpen(r.state)&&(r.assignee || l("待分配","Unassigned"))+" · "}{titles(l,states,r.state)}</small>
            </Link>)}
          </div>
        </Panel>
      </aside>
      <section style={{flex:"2 1 350px",minWidth:0}}>
        <EventHistory {...ctx}/>
        {canWork ? <Composer key={id} {...ctx}/> : open && <p role="status">{data.assignee ?
          l("当前由以下员工跟进，转派后可继续：","Assigned to: ")+data.assignee : l("请先领取工单。","Claim this case to reply.")}</p>}
        {data.account_recovery&&<Panel title={l("账号恢复与双人审批","Account recovery and independent approval")}>
          <dl className="location-facts">
            <div><dt>{l("恢复状态","Recovery status")}</dt><dd><Tag>{data.account_recovery.state}</Tag></dd></div>
            <div><dt>{l("专属收件码","Receiving code")}</dt><dd className="code">{data.account_recovery.receiving_code??"—"}</dd></div>
            <div><dt>{l("账号状态","Account status")}</dt><dd>{data.account_recovery.user_status??"—"}</dd></div>
            <div><dt>{l("可最终执行时间","Earliest execution")}</dt><dd>{stamp(data.account_recovery.executable_after)}</dd></div>
          </dl>
          {(data.account_recovery.state==="pending_review" || (actor.roles.includes("super_admin")&&data.account_recovery.state==="awaiting_approval"))&&<Form label={data.account_recovery.state==="pending_review"?l("客服初审通过并提交超管审批","Submit support review"):l("超管独立复核批准","Submit administrator review")} run={async f=>{
            const decision=text(f,"decision");
            await request("/staff/account-recoveries/"+data.account_recovery.id+"/"+decision,"POST",{
              reason:text(f,"reason"),
              ...(f.get("emergency")==="on"?{emergency:true}:{}),
            });
            refresh();
          }}>
            <label>{l("审批结论","Decision")}<select name="decision" defaultValue="approve"><option value="approve">{l("通过","Approve")}</option><option value="reject">{l("驳回","Reject")}</option></select></label>
            <Field name="reason" label={l("核验依据与审批说明","Review evidence and grounds")}/>
            {actor.roles.includes("super_admin")&&data.account_recovery.state==="awaiting_approval"&&
              <label className="check"><input type="checkbox" name="emergency"/> {l("紧急跳过 24 小时冷静期（仅超管经核实后勾选）","Emergency only: bypass the 24-hour waiting period after administrator verification")}</label>}
          </Form>}
          {data.account_recovery.state==="approved"&&actor.roles.includes("super_admin")&&
            <Action primary run={async()=>{await request("/staff/account-recoveries/"+data.account_recovery.id+"/execute","POST",{});refresh();}}>{l("执行账号恢复换绑并撤销旧会话","Recover account and revoke old sessions")}</Action>}
        </Panel>}
      </section>
      <aside style={{flex:"1.3 1 255px",minWidth:0}}>
        <CustomerContext data={data} l={l}/>
        <Panel title={l("跟进安排","Ownership and follow-up")}>
          <p>{data.assignee||(open?l("待领取","Unassigned"):titles(l,states,data.state))} · {titles(l,teams,data.support_team)}</p>
          {open&&!data.assignee_id && <Action primary idempotent run={key=>update({kind:"claim"},key)}>{l("领取工单","Claim case")}</Action>}
          {open&&data.staff_candidates.length>0 && <details><summary>{l("转派或释放","Reassign or release")}</summary>
            <Form key={data.revision} idempotent label={l("保存交接","Save handoff")} run={(f,key)=>
              update({kind:"assign",assignee_id:text(f,"owner")||null,body:text(f,"reason")||undefined},key)}>
              <label>{l("负责人","Assignee")}<select name="owner" defaultValue={data.assignee_id||""}>
                <option value="">{l("释放待分配","Release to queue")}</option>
                {staffOptions(data.staff_candidates).map(c=><option key={c.id} value={c.id}>{c.label}</option>)}
              </select></label>
              <Field name="reason" label={l("交接说明","Reason for reassignment")}/>
            </Form>
          </details>}
          {open&&<p>{l("下一次跟进","Next follow-up")} · {stamp(data.next_follow_up_at)}<br/>{l("响应截止","Due")} · {stamp(data.next_action_at)}</p>}
          {open&&data.waiting_reason && <p>{data.waiting_reason}</p>}
          {canWork && <Governance data={data} l={l} refresh={refresh}/>}
          {data.merged_into_ticket_id && <p><Link href={link(data.merged_into_ticket_id)}>{l("已合并至主工单","Merged into primary case")}</Link></p>}
          {data.merged_children.map((c:Row)=><p key={c.id}><Link href={link(c.id)}>{c.public_no}</Link> · {c.reason}</p>)}
          <details><summary>{l("变更记录","Change log")} ({data.lifecycle_history.length})</summary>
            <ol>{data.lifecycle_history.map((e:Row)=><li key={e.id}>{stamp(e.created_at)} · {e.actor_name} · {e.event_type}</li>)}</ol>
          </details>
        </Panel>
        <Collaboration {...ctx} canWork={canWork}/>
        {canWork && data.category!=="identity_unclear" && !data.order_instruction && <Panel title={l("结案","Resolution")}>
          {data.review_result_pending ?
            <p role="status">{l("请核对原工单每件样品的独立复核与报告修订结案，或已确认的出库限制。协作备注不能替代业务结果。",
              "Check the independent review and correction closure or verified outbound limitation for each original sample. A work note is not the decision.")}</p> :
            data.review_result_required&&!publishedResult ?
            <p role="status">{l("请先通过公开回复发送本轮处理结论。内部备注、普通询问和上轮答复不能作为解决依据。",
              "Send this round’s result in a public reply before resolving. Private notes, questions and previous replies do not count.")}</p> :
            <>
              {publishedResult&&<div className="notice"><strong>{l("客户已可查看的本轮结论","Result visible to the customer")}</strong>
                <p style={{whiteSpace:"pre-wrap",overflowWrap:"anywhere"}}>{publishedResult}</p></div>}
              <Form label={l("解决工单","Resolve case")} idempotent run={(f,key)=>update({kind:"resolve",body:text(f,"reason")},key)}>
                <label>{publishedResult?l("内部解决说明（不会发送给客户）","Internal summary (not shared with the customer)"):
                  l("内部解决说明，请先单独向客户发送公开结论","Internal summary. Send the customer a public reply first.")}
                  <textarea name="reason" required minLength={2} maxLength={2000}/></label>
              </Form>
            </>}
        </Panel>}
        {!open && !data.merged_into_ticket_id && <Panel title={l("重开工单","Reopen")}>
          <Form label={l("重开并继续跟进","Reopen for follow-up")} idempotent run={async(f,key)=>{
            await request(ticket(id)+"/reopen","POST",{reason:text(f,"reason")},key);refresh();
          }}><Field name="reason" label={l("重开依据","Reason for reopening")}/></Form>
        </Panel>}
      </aside>
    </div>
  </>;
}
