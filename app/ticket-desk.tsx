"use client";

import Link from "next/link";
import { useLocale } from "./locale-context";
import { useEffect, useRef, useState } from "react";
import { Action, Empty, ErrorBlock, Field, FileInput, Form, MediaButton, Panel, Photo, request, Select, stamp, useWorkspaceStamp, Table, Tag, text, usd, useLoad, type Row } from "./ui";
import {
  BizTag,
  CopyId,
  INCIDENT_KIND_ZH,
  INCIDENT_STATE_ZH,
  ORDER_STATE_ZH,
  SlaCountdownBadge,
  TICKET_CATEGORY_ZH,
  TICKET_STATE_ZH,
} from "./admin-labels";

const status:Record<string,[string,string]>={
  open:["Open","待处理"],waiting_customer:["Awaiting your reply","待客户回复"],
  waiting_internal:["With support","待内部处理"],resolved:["Resolved","已解决"],closed:["Closed","已关闭"],
};
const categories:Record<string,string>={
  identity_unclear:"包裹认领",receipt_mismatch:"实物不符",measurement_dispute:"质检异议",
  return_info_incomplete:"退货资料",damage_or_loss:"丢损",payment_refund:"付款与退款",
  privacy_share:"隐私与分享",non_standard_quote:"非标咨询",
};
const isOpen=(state:string)=>state!=="resolved"&&state!=="closed";
const claimStatus=(claim:Row,state:string)=>claim.decision==="approve"?"Ownership confirmed":claim.decision==="reject"?
  "Ownership unverified":state==="waiting_customer"?"Awaiting your reply":isOpen(state)?"Under review":"Review closed";
const customerIncidentStatus:Record<string,string>={
  approved_awaiting_customer:"Decision required",awaiting_payout:"Payout pending",
  customer_rejected:"Further review requested",resolved:"Resolved",closed:"Closed",
};
const customerIncidentKind:Record<string,string>={damage:"Damage",loss:"Missing item",wrong_inspection:"Inspection issue"};

function incidentMoney(cents:number,currency:string) {
  return /^[A-Z]{3}$/.test(currency)?new Intl.NumberFormat("en-US",{style:"currency",currency}).format(cents/100):
    `${(cents/100).toFixed(2)} ${currency}`;
}

function Conversation({events,staff=false}:{events:Row[];staff?:boolean}) {
  const stamp=useWorkspaceStamp();
  if(!events.length)return <Empty>{staff?"暂无工单记录。":"There are no messages yet."}</Empty>;
  return <ol className="timeline case-conversation">{events.map(entry=><li key={entry.id}>
    <div className="row"><strong>{staff?entry.kind==="internal_note"?`内部备注${entry.actor_name?` · ${entry.actor_name}`:""}`:entry.kind==="state_change"?`操作记录${entry.actor_name?` · ${entry.actor_name}`:""}`:
      entry.actor_type==="customer"?`客户${entry.actor_name?` (${entry.actor_name})`:""}`:`客服${entry.actor_name?` (${entry.actor_name})`:""}`:entry.actor_type==="customer"?"You":"QC Warehouse"}</strong>
      <small>{stamp(entry.created_at)}</small></div><p>{entry.body}</p>
      {entry.media_ids?.length>0&&<div className="actions" style={{marginTop:6}}>
        <MediaButton ids={entry.media_ids} label={staff?`查看附件照片 (${entry.media_ids.length})`:`View attached photo${entry.media_ids.length>1?`s (${entry.media_ids.length})`:""}`}/>
      </div>}
  </li>)}</ol>;
}
export function ParcelOwnershipReviews({carriers,carrierError,onReloadCarriers,page}:{
  carriers?:Row[];carrierError:string;onReloadCarriers:()=>void;page:number;
}) {
  const claims=useLoad("/me/intake-claims?page="+page);
  const [submitted,setSubmitted]=useState<Row>();
  const formSection=useRef<HTMLDetailsElement>(null);
  const href=(target:number)=>"/parcels?tab=attention"+(target>1?"&claim_page="+target:"");
  return <Panel title="Parcel ownership reviews">
    {carrierError?<><ErrorBlock error={carrierError}/><button type="button" onClick={onReloadCarriers}>Retry review carriers</button></>:
      !carriers?<p role="status">Loading review carriers…</p>:<details className="card" ref={formSection}>
      <summary>Find a missing parcel</summary>
      <p className="muted">Enter the seller’s tracking number for the missing parcel and attach their shipment proof. Our team will verify ownership against the warehouse record.</p>
      <Form key={submitted?.public_no} label="Request ownership review" idempotent run={async (fields,key)=>{
        try {
          const result=await request("/me/intake-claims","POST",fields,key);
          setSubmitted(result);
          if(formSection.current)formSection.current.open=false;
        } finally {claims.reload();}
      }}>
        <Field name="tracking_no" label="Seller’s tracking number"/>
        <Select name="carrier_code" label="Carrier" choices={carriers.map(carrier=>({id:carrier.code,label:carrier.labels.en}))}/>
        <Photo label="Seller shipment proof"/>
      </Form>
    </details>}
    {submitted&&<p role="status">Review request {submitted.id?<Link href={"/support/cases/"+submitted.id}>{submitted.public_no}</Link>:submitted.public_no} is with support.</p>}
    {claims.error&&<><ErrorBlock error={claims.error}/><button className="button sm" onClick={claims.reload}>Retry reviews</button></>}
    {!claims.data&&!claims.error&&<p role="status">Loading ownership reviews…</p>}
    {claims.data&&<>
      <Table headers={["Case","Seller tracking number","Review status","Parcel"]} rows={claims.data.rows.map((claim:Row)=>[
        <Link className="code" href={"/support/cases/"+claim.id}>{claim.public_no}</Link>,
        <span className="code">{claim.tracking_no}</span>,
        <Tag>{claimStatus(claim,claim.state)}</Tag>,
        claim.advice_id?<Link href={"/parcels/"+claim.advice_id}>Open parcel →</Link>:"—",
      ])} empty="You have no ownership review requests on this page."/>
      {(page>1||claims.data.has_more)&&<nav className="actions" aria-label="Ownership review pages">
        {page>1&&<Link className="button" href={href(page-1)}>Previous page</Link>}
        <span>Page {page}</span>
        {claims.data.has_more&&<Link className="button" href={href(page+1)}>Next page</Link>}
      </nav>}
    </>}
  </Panel>;
}
export function CustomerCase({id,order}:{id:string;order?:string}) {
  const stamp=useWorkspaceStamp();
  const api="/cases/"+id;
  const {data,error,reload}=useLoad(api+(order?"?"+new URLSearchParams({order}):""));
  const incident=data?.incident;
  const claim=data?.ownership_review;
  const [sent,setSent]=useState<number>();
  useEffect(()=>{
    if(incident?.decision_required&&location.hash==="#incident-decision") {
      document.getElementById("incident-decision")?.scrollIntoView({block:"start"});
    }
  },[id,incident?.decision_required]);
  return <>
    <div className="page-head"><Link href={order?"/orders/"+order:claim?"/parcels?tab=attention":"/support"}>{order?"← Inspection order":claim?"← Parcel ownership reviews":"← Support"}</Link>
      <h1>{data?.subject??"Support case"}</h1>
      {data&&<div className="actions"><span className="code">{data.public_no}</span><Tag>{claim?claimStatus(claim,data.state):incident?.decision_required?"Decision required":status[data.state]?.[0]}</Tag>
        {data.handling_team&&<Tag tone="outline">{data.handling_team}{data.assigned?" · Assigned":" · Queued"}</Tag>}
        {data.order_instruction&&<Tag tone="blue">{data.order_instruction.decision==="confirmed"?"Instructions shared with the warehouse":data.order_instruction.decision==="declined"?"Instructions could not be applied":"Instructions awaiting review"}</Tag>}
        {data.next_action_at&&<Tag tone="gray">Target {stamp(data.next_action_at)}</Tag>}
        {data.discrepancy_resolution&&<Tag tone="blue">Instruction: {({
          proceed_with_received:"Proceed with received items",
          wait_remaining:"Wait for remaining delivery",
          replace_or_dispute:"Seller replacement / dispute",
        } as Record<string,string>)[data.discrepancy_resolution]??data.discrepancy_resolution}</Tag>}
        {data.order_number&&<Link className="code-btn" href={"/orders/"+data.order_number}>{data.order_number}</Link>}
        {data.parcel&&<Link className="code-btn" href={"/parcels/"+data.parcel.id}>Parcel {data.parcel.tracking_norm??"details"}</Link>}
      </div>}</div>
    {error&&<><ErrorBlock error={error}/><button type="button" onClick={reload}>Retry</button></>}
    {!error&&!data&&<p role="status">Loading your support case…</p>}
    {!error&&data&&<>
      {claim&&<Panel title="Seller parcel">
        <dl className="def"><dt>Seller tracking number</dt><dd className="code">{claim.tracking_no}</dd></dl>
        <div className="actions"><MediaButton ids={[claim.proof_id]} label="View seller shipment proof"/>
          {claim.advice_id&&<Link className="button sm" href={"/parcels/"+claim.advice_id}>Open parcel →</Link>}</div>
      </Panel>}
      <Panel title="Messages">
        {data.state==="waiting_customer"&&data.next_action_at&&<p className="notice">Please reply by {stamp(data.next_action_at)}.</p>}
        <Conversation events={data.events}/>
      </Panel>
      {incident&&<div id="incident-decision" style={{scrollMarginTop:88}}><Panel title="Incident resolution">
        <dl className="location-facts">
          <div><dt>Incident type</dt><dd>{customerIncidentKind[incident.kind]??"Warehouse incident"}</dd></div>
          <div><dt>Status</dt><dd><Tag>{incident.paid?"Payout recorded":customerIncidentStatus[incident.status]??"Under review"}</Tag></dd></div>
          {incident.proposal_visible&&incident.service_refund_cents>0&&<div><dt>Service fee refund in proposal</dt><dd>{incidentMoney(incident.service_refund_cents,incident.currency)}</dd></div>}
          {incident.proposal_visible&&incident.compensation_cents>0&&<div><dt>Merchandise compensation</dt><dd>{incidentMoney(incident.compensation_cents,incident.currency)}</dd></div>}
        </dl>
        {incident.proposal_summary_en&&<p>{incident.proposal_summary_en}</p>}
        {incident.customer_decision&&<p role="status">{incident.customer_decision==="accept"?"You accepted this proposal.":"You requested further review."}</p>}
        {incident.paid&&incident.payout_reference&&<p className="muted">Payout reference <span className="code">{incident.payout_reference}</span></p>}
        {incident.decision_required&&<Form label="Submit compensation decision" idempotent run={async (fields,key)=>{
          await request("/me/incidents/"+incident.id+"/response","POST",{
            decision:text(fields,"decision"),
            note:text(fields,"note")||undefined,
          },key);
          reload();
        }}>
          <div className="field"><label htmlFor="incident-decision-choice">Decision</label><select id="incident-decision-choice" name="decision" required defaultValue="">
            <option value="">Choose a decision</option>
            <option value="accept">Accept compensation proposal</option>
            <option value="reject">Reject and request further review</option>
          </select></div>
          <Field name="note" label="Response note (optional)" required={false}/>
        </Form>}
      </Panel></div>}
        {isOpen(data.state)&&<Panel title="Reply to support">
          <Form key={sent} label="Send reply" idempotent run={async (fields,key)=>{
            const photos=fields.getAll("photo").filter((entry):entry is File=>entry instanceof File&&entry.size>0);
            if(photos.length>4) throw new Error("Attach up to 4 evidence photos per reply.");
            const message={revision:data.revision,body:text(fields,"body")};
            const payload=photos.length?fields:message;
            if(payload instanceof FormData)payload.set("revision",String(message.revision));
            const result=await request(api+"/messages","POST",payload,key);
            setSent(result.revision);reload();
          }}><label>Reply<textarea name="body" required minLength={2} maxLength={2000}/></label>
            <label>Evidence photos (up to 4, optional)<FileInput name="photo" multiple/></label>
          </Form>
          {sent&&<p role="status">Your reply was sent.</p>}
        </Panel>}
        {data.state==="resolved"&&!data.merged_into_ticket_id&&<Panel title="Confirm resolution or reopen">
          <div className="actions" style={{marginBottom:10}}>
            <Action primary run={async()=>{
              await request(`${api}/confirm-or-reopen`,"POST",{action:"confirm_resolved",revision:data.revision});
              reload();
            }}>Confirm Resolved & Close Case</Action>
          </div>
          <Form label="Reopen case with follow-up" idempotent run={async(fields,key)=>{
            await request(`${api}/confirm-or-reopen`,"POST",{action:"reopen",revision:data.revision,reason:text(fields,"reason")},key);
            reload();
          }}>
            <label>Why this case needs further review<textarea name="reason" required minLength={2} maxLength={1000}/></label>
          </Form>
        </Panel>}
        {data.state==="closed"&&!data.merged_into_ticket_id&&<Panel title="Need further help?">
          <Form label="Open linked follow-up case" idempotent run={async(fields,key)=>{
            await request(`${api}/confirm-or-reopen`,"POST",{action:"reopen",revision:data.revision,reason:text(fields,"reason")},key);
            reload();
          }}>
            <label>Follow-up details<textarea name="reason" required minLength={2} maxLength={1000}/></label>
          </Form>
        </Panel>}
    </>}
  </>;
}

const PRIORITY_ZH:Record<string,{label:string;tone:"red"|"yellow"|"gray"}>={
  urgent:{label:"紧急",tone:"red"},
  high:{label:"高优",tone:"yellow"},
  normal:{label:"常规",tone:"gray"},
};

export function StaffTicketQueue() {
  const {locale} = useLocale();
  const [tab,setTab]=useState("all");
  const [state,setState]=useState("");
  const [category,setCategory]=useState("");
  const [priority,setPriority]=useState("");
  const [reference,setReference]=useState("");
  const [selectedIds,setSelectedIds]=useState<string[]>([]);
  const [batchMessage,setBatchMessage]=useState<string>("");
  const params=new URLSearchParams({tab});
  if(state)params.set("state",state);
  if(category)params.set("category",category);
  if(priority)params.set("priority",priority);
  if(reference)params.set("q",reference);
  const {data,error,reload}=useLoad("/staff/support/queue?"+params);
  const overview=useLoad("/staff/support/overview");
  const cfg=useLoad("/staff/support/config");
  const kpis=overview.data?.kpis;
  const rows:Row[]=data?.rows??[];
  return <>
    <div className="page-head row">
      <div>
        <h1>客服中心 · 异步工单工作台</h1>
        <p className="muted">三栏异步客服队列、内部协作流转（真实复测/QA/修订/账务）、双语译文与高风险预览确认。</p>
      </div>
      <div className="head-actions">
        <Link className="button sm" href="/admin/customers">客户 360 目录</Link>
        <Link className="button sm" href="/admin/privacy">隐私请求与关户</Link>
        <Link className="button sm" href="/admin/golden-samples">{locale==="zh-CN"?"确认样与保管合同":"Golden samples and custody"}</Link>
        <Link className="button sm" href="/admin/notifications">通知中心</Link>
        <button type="button" className="button sm" onClick={()=>{reload();overview.reload();}}>刷新工作台</button>
      </div>
    </div>
    {kpis&&<div className="admin-kv-grid" style={{marginBottom:12}}>
      <div className="kv-card"><span className="k">总开放工单</span><strong>{kpis.total_open}</strong></div>
      <div className="kv-card"><span className="k">待认领 / 待分配</span><strong>{kpis.unassigned_count}</strong></div>
      <div className="kv-card"><span className="k">我的工单</span><strong>{kpis.my_open_count}</strong></div>
      <div className="kv-card"><span className="k">等待客户 / 内部</span><strong>{kpis.waiting_customer_count} / {kpis.waiting_internal_count}</strong></div>
      <div className="kv-card"><span className="k">超时 SLA</span><strong>{kpis.overdue_count}</strong></div>
      <div className="kv-card"><span className="k">首次人工回复均时</span><strong>{kpis.avg_first_human_reply_minutes!==null?`${kpis.avg_first_human_reply_minutes} 分钟`:"未知"}</strong></div>
    </div>}
    <Panel title="主动建单 / 外部 Email 或 WhatsApp 人工沟通登记">
      <details>
        <summary>新建客服工单或人工登记外部来信</summary>
        <Form label="创建异步客服工单" idempotent run={async(fields,key)=>{
          await request("/staff/support/tickets","POST",{
            source_channel:text(fields,"source_channel")||"staff_proactive",
            org_id:text(fields,"org_id")||undefined,
            contact_email:text(fields,"contact_email")||undefined,
            order_id:text(fields,"order_id")||undefined,
            taxonomy_code:text(fields,"taxonomy_code")||"presales",
            priority:text(fields,"priority")||"normal",
            subject:text(fields,"subject"),
            body:text(fields,"body"),
            external_reference:text(fields,"external_reference")||undefined,
            send_initial_public_reply:fields.get("send_initial_public_reply")==="on",
          },key);
          reload();overview.reload();
        }}>
          <div className="admin-toolbar">
            <label>来源渠道<select name="source_channel" defaultValue="staff_proactive">
              <option value="staff_proactive">客服主动发起</option>
              <option value="email_manual">外部 Email 人工登记</option>
              <option value="whatsapp_manual">外部 WhatsApp 人工登记</option>
              <option value="public_inquiry">匿名官网询价</option>
            </select></label>
            <label>业务分类<select name="taxonomy_code" defaultValue="presales">
              {(cfg.data?.categories??[]).map((c:Row)=><option key={c.code} value={c.code}>{c.name_zh}</option>)}
            </select></label>
            <label>优先级<select name="priority" defaultValue="normal">
              <option value="normal">常规</option><option value="high">高优</option><option value="urgent">紧急</option><option value="low">低</option>
            </select></label>
          </div>
          <Field name="org_id" label="客户组织 ID (可选，与访客邮箱二选一)" required={false}/>
          <Field name="contact_email" label="访客/客户邮箱 (可选)" required={false}/>
          <Field name="order_id" label="关联订单 UUID (可选)" required={false}/>
          <Field name="external_reference" label="外部邮件/WhatsApp 参考编号 (可选)" required={false}/>
          <Field name="subject" label="工单主题"/>
          <label>首条沟通正文 / 内部记录<textarea name="body" required minLength={2} maxLength={2000}/></label>
          <label className="check"><input type="checkbox" name="send_initial_public_reply"/> 同步向客户发送首条公开回复（外部手工登记默认仅存内部记录）</label>
        </Form>
      </details>
    </Panel>
    <Panel title="多维筛选客服队列">
      <div className="actions" style={{marginBottom:10}}>
        {[
          ["all","全部工单"],["mine","我的工单"],["unassigned","待认领/待分配"],
          ["waiting_customer","等待客户"],["waiting_internal","内部协作"],["overdue","已超时"],["resolved","已解决"],
        ].map(([k,lbl])=><button key={k} type="button" className={"button sm"+(tab===k?" primary":"")} onClick={()=>setTab(k)}>{lbl}</button>)}
      </div>
      <div className="admin-toolbar">
        <label>工单状态<select value={state} onChange={e=>setState(e.target.value)}>
          <option value="">全部状态</option>{Object.entries(status).map(([value,names])=><option key={value} value={value}>{names[1]}</option>)}
        </select></label>
        <label>业务分类<select value={category} onChange={e=>setCategory(e.target.value)}>
          <option value="">全部分类</option>{Object.entries(categories).map(([value,labelText])=><option key={value} value={value}>{labelText}</option>)}
        </select></label>
        <label>优先级<select value={priority} onChange={e=>setPriority(e.target.value)}>
          <option value="">全部优先级</option><option value="urgent">紧急</option><option value="high">高优</option><option value="normal">常规</option><option value="low">低</option>
        </select></label>
        <div className="actions">
          {(state||category||priority||reference)&&<button type="button" className="button sm" onClick={()=>{setState("");setCategory("");setPriority("");setReference("");}}>重置筛选</button>}
        </div>
      </div>
      <Form inline label="按单号、客户码、主题或沟通关键词检索" run={async fields=>setReference(text(fields,"reference"))}>
        <Field name="reference" label="工单号 / QW订单号 / 客户码 / 关键词" required={false}/>
      </Form>
      {selectedIds.length>0&&<div className="actions" style={{margin:"8px 0"}}>
        <span>已选 {selectedIds.length} 条工单</span>
        <Action run={async()=>{
          const res=await request("/staff/support/tickets/batch-assign","POST",{ticket_ids:selectedIds,assignee_id:null});
          setBatchMessage(`已释放指派 ${res.updated_ids.length} 条`);setSelectedIds([]);reload();
        }}>批量释放待分配</Action>
        {batchMessage&&<small className="muted">{batchMessage}</small>}
      </div>}
      {error&&<ErrorBlock error={error}/>}
      {!data&&!error&&<p role="status">正在读取工单队列…</p>}
      {data&&!error&&<Table headers={["选择","工单与最新消息","所属客户","业务分类 / 协作组","优先级 / 状态","关联订单","负责人","响应时限 / 详情"]} rows={rows.map((entry:Row)=>[
        <input key="sel" type="checkbox" checked={selectedIds.includes(entry.id)} onChange={e=>setSelectedIds(prev=>e.target.checked?[...prev,entry.id]:prev.filter(x=>x!==entry.id))}/>,
        <div key="t" className="cell-stack">
          <Link className="case-queue-link" href={"/admin/tickets/"+entry.id}><strong className="code">{entry.public_no}</strong> · {entry.subject}</Link>
          {entry.latest_message&&<small className="muted">{entry.latest_message}</small>}
        </div>,
        <div key="c" className="cell-stack">
          {entry.receiving_code&&entry.customer_user_id?<Link className="code nowrap" href={`/admin/customers/${entry.customer_user_id}`}>{entry.receiving_code}</Link>:<span className="muted">访客/未绑定</span>}
          {entry.customer_name&&<small className="muted">{entry.customer_name}</small>}
        </div>,
        <div key="cat" className="cell-stack"><Tag tone="blue">{TICKET_CATEGORY_ZH[entry.category]??entry.category}</Tag><small className="muted">{entry.support_team}</small></div>,
        <div key="st" className="cell-stack">
          <BizTag dict={TICKET_STATE_ZH} value={entry.state}/>
          {entry.priority&&<BizTag dict={PRIORITY_ZH} value={entry.priority}/>}
        </div>,
        entry.order_number?<div key="o" className="cell-stack">
          <Link className="code nowrap" href={`/admin/orders/${entry.order_number}`}>{entry.order_number}</Link>
          {entry.order_state&&<BizTag dict={ORDER_STATE_ZH} value={entry.order_state}/>}
        </div>:"—",
        entry.assignee??<Tag tone="yellow">未领取</Tag>,
        <div key="op" className="cell-stack">
          <div className="actions">
            <SlaCountdownBadge dueAt={entry.next_action_at} active={isOpen(entry.state)}/>
            <Link className="button sm nowrap" href={`/admin/tickets/${entry.id}`}>进入三栏工作台 →</Link>
          </div>
          <small>{entry.next_action_at?`截止 ${stamp(entry.next_action_at)}`:`创建 ${stamp(entry.created_at,true)}`}</small>
        </div>,
      ])} empty="当前筛选条件下暂无工单，可点击上方随时主动新建或登记外部沟通。"/>}
    </Panel>
  </>;
}

export function StaffTicket({id,actor}:{id:string;actor:Row}) {
  const {data,error,reload}=useLoad("/staff/support/tickets/"+id);
  const queue=useLoad("/staff/support/queue?tab=all");
  const [saved,setSaved]=useState<number>();
  const [composerMode,setComposerMode]=useState<"public_reply"|"internal_note">("public_reply");
  const [sourceBody,setSourceBody]=useState("");
  const [translatedBody,setTranslatedBody]=useState("");
  const [targetLocale,setTargetLocale]=useState<"en-US"|"zh-CN">("en-US");
  const [confirmHighRisk,setConfirmHighRisk]=useState(false);
  const [replyError,setReplyError]=useState("");
  async function update(body:Row,key?:string) {
    const result=await request("/staff/tickets/"+id+"/events","POST",{revision:data?.revision,...body},key);
    setSaved(result.revision);reload();
  }
  useEffect(()=>{
    if(data?.draft) {
      setComposerMode(data.draft.mode==="internal_note"?"internal_note":"public_reply");
      if(data.draft.body)setSourceBody(data.draft.body);
      if(data.draft.translated_preview)setTranslatedBody(data.draft.translated_preview);
      if(data.draft.target_locale)setTargetLocale(data.draft.target_locale);
    } else if(data?.original_locale) {
      setTargetLocale(data.original_locale==="zh-CN"?"zh-CN":"en-US");
    }
  },[id,Boolean(data)]);
  const open=data&&isOpen(data.state);
  const canWork=open&&(data.assignee_id===actor.id||actor.roles.includes("super_admin"));
  return <>
    <div className="page-head row">
      <div>
        <Link href="/admin/tickets">← 返回客服工作台</Link>
        <h1 style={{marginTop:6}}>{data?.subject??"三栏异步客服工作台"}</h1>
        {data&&<div className="actions" style={{marginTop:6}}>
          <CopyId value={data.public_no} short={false}/>
          <Tag tone="blue">{TICKET_CATEGORY_ZH[data.category]??data.category}</Tag>
          <BizTag dict={TICKET_STATE_ZH} value={data.state}/>
          {data.priority&&<BizTag dict={PRIORITY_ZH} value={data.priority}/>}
          <SlaCountdownBadge dueAt={data.next_action_at} active={isOpen(data.state)}/>
        </div>}
      </div>
      <div className="head-actions">
        {data?.customer?.user_id&&<Link className="button sm" href={`/admin/customers/${data.customer.user_id}`}>客户档案 {data.customer.receiving_code} →</Link>}
        {data?.order_number&&<Link className="button sm" href={`/admin/orders/${data.order_number}`}>订单 {data.order_number} →</Link>}
        {data?.linked_payment_id&&<Link className="button sm" href={`/admin/payments/${data.linked_payment_id}`}>查看关联付款 →</Link>}
        {data?.incident?.id&&<Link className="button sm" href={`/admin/incidents/${data.incident.id}`}>查看事故详情 →</Link>}
      </div>
    </div>
    {error&&<><ErrorBlock error={error}/><button type="button" onClick={reload}>重试</button></>}
    {!error&&!data&&<p role="status">正在读取三栏工单完整上下文…</p>}
    {data&&!error&&<div className="grid" style={{gridTemplateColumns:"minmax(220px,1fr) minmax(360px,2fr) minmax(260px,1.2fr)",gap:14,alignItems:"start"}}>
      <Panel title="左侧队列切换">
        <div className="cell-stack">
          {(queue.data?.rows??[]).slice(0,15).map((qRow:Row)=><Link key={qRow.id} className={"card"+(qRow.id===id?" notice":"")} style={{padding:8,display:"block"}} href={"/admin/tickets/"+qRow.id}>
            <div className="row"><strong className="code">{qRow.public_no}</strong><small>{TICKET_STATE_ZH[qRow.state]?.label??qRow.state}</small></div>
            <div className="small">{qRow.subject}</div>
          </Link>)}
        </div>
      </Panel>
      <div>
        <Panel title="对话时间线 · 原文与双语译文">
          <ol className="timeline case-conversation">{(data.events??[]).map((entry:Row)=><li key={entry.id}>
            <div className="row">
              <strong>{entry.kind==="internal_note"||entry.visibility==="internal"?`内部备注（客户不可见）${entry.actor_name?` · ${entry.actor_name}`:""}`:
                entry.kind==="state_change"?`状态变更${entry.actor_name?` · ${entry.actor_name}`:""}`:
                entry.actor_type==="customer"?`客户 (${entry.original_locale??"en-US"})`:`客服${entry.actor_name?` · ${entry.actor_name}`:""}`}</strong>
              <small>{stamp(entry.created_at)}</small>
            </div>
            <p>{entry.body}</p>
            {(entry.translations??[]).map((tr:Row)=><p key={tr.id} className="muted small">
              译文 [{tr.target_locale} · {tr.translation_status}]: {tr.frozen_sent_snapshot??tr.effective_translation??tr.machine_translation??"待人工翻译"}
            </p>)}
            {entry.kind==="message"&&entry.visibility!=="internal"&&<div className="actions" style={{marginTop:4}}>
              <button type="button" className="button sm" onClick={async()=>{
                await request(`/staff/support/tickets/${id}/events/${entry.id}/translate`,"POST",{target_locale:entry.original_locale==="zh-CN"?"en-US":"zh-CN"});
                reload();
              }}>生成/刷新对照译文</button>
            </div>}
            {entry.media_ids?.length>0&&<div className="actions" style={{marginTop:6}}>
              <MediaButton ids={entry.media_ids} label={`查看附件照片 (${entry.media_ids.length})`}/>
            </div>}
          </li>)}</ol>
        </Panel>
        {canWork&&<Panel title="回复与内部备注（严格互斥隔离）">
          <div className="actions" style={{marginBottom:10}}>
            <button type="button" className={"button sm"+(composerMode==="public_reply"?" primary":"")} onClick={()=>setComposerMode("public_reply")}>公开回复客户（将对外通知）</button>
            <button type="button" className={"button sm"+(composerMode==="internal_note"?" primary":"")} onClick={()=>setComposerMode("internal_note")}>内部备注（仅内部员工可见）</button>
            <button type="button" className="button sm" onClick={async()=>{
              await request(`/staff/support/tickets/${id}/draft`,"PUT",{mode:composerMode,body:sourceBody,target_locale:targetLocale,translated_preview:translatedBody||null});
            }}>保存草稿</button>
          </div>
          {composerMode==="public_reply"?<div className="cell-stack">
            {data.inquiry?.portal_reply===false?<p>请通过咨询邮箱联系访客，并切换“内部备注”登记沟通记录。</p>:<>
              <label>快捷模板<select onChange={e=>{
                const qr=(data.quick_replies??[]).find((x:Row)=>x.code===e.target.value);
                if(qr){
                  const bodyTpl=targetLocale==="zh-CN"?qr.body_zh:qr.body_en;
                  setSourceBody(qr.body_zh);
                  setTranslatedBody(bodyTpl.replaceAll("{case_no}",data.public_no).replaceAll("{order_no}",data.order_number??""));
                }
              }} defaultValue="">
                <option value="">选择快捷回复模板…</option>
                {(data.quick_replies??[]).map((qr:Row)=><option key={qr.id} value={qr.code}>{qr.title_zh} ({qr.code})</option>)}
              </select></label>
              <label>客户目标语言<select value={targetLocale} onChange={e=>setTargetLocale(e.target.value as "en-US"|"zh-CN")}>
                <option value="en-US">English (en-US)</option>
                <option value="zh-CN">简体中文 (zh-CN)</option>
              </select></label>
              <label>员工输入原文<textarea value={sourceBody} onChange={e=>setSourceBody(e.target.value)} maxLength={2000}/></label>
              <label>拟向客户发送的内容 / 译文终稿（目标语言 {targetLocale}）<textarea value={translatedBody} onChange={e=>setTranslatedBody(e.target.value)} maxLength={2000}/></label>
              <label className="check"><input type="checkbox" checked={confirmHighRisk} onChange={e=>setConfirmHighRisk(e.target.checked)}/> 我已预览核对上述发送译文；若涉及金额、尺寸/复测结论或授权承诺，确认由本人担责发出</label>
              {replyError&&<ErrorBlock error={replyError}/>}
              <Action primary run={async()=>{
                setReplyError("");
                try {
                  const res=await request(`/staff/support/tickets/${id}/reply-translated`,"POST",{
                    revision:data.revision,
                    source_body:sourceBody,
                    target_locale:targetLocale,
                    translated_body:translatedBody||undefined,
                    confirm_high_risk:confirmHighRisk,
                  });
                  setSaved(res.revision);setSourceBody("");setTranslatedBody("");setConfirmHighRisk(false);reload();
                } catch(e:unknown) {
                  setReplyError(e instanceof Error?e.message:"发送失败");
                }
              }}>确认并发出公开回复</Action>
            </>}
          </div>:<Form key={"note-"+saved} label="保存内部备注" run={async f=>{await update({kind:"internal_note",body:text(f,"body")});}}>
            <label>内部备注内容（严禁外部下发或自动译出）<textarea name="body" required minLength={2} maxLength={2000}/></label>
          </Form>}
        </Panel>}
        {data.account_recovery&&<Panel title="账号恢复与双人审批">
          <dl className="location-facts">
            <div><dt>恢复状态</dt><dd><Tag>{data.account_recovery.state}</Tag></dd></div>
            <div><dt>专属收件码</dt><dd className="code">{data.account_recovery.receiving_code??"—"}</dd></div>
            <div><dt>账号状态</dt><dd>{data.account_recovery.user_status??"—"}</dd></div>
            <div><dt>可最终执行时间</dt><dd>{stamp(data.account_recovery.executable_after)}</dd></div>
          </dl>
          {["pending_review","awaiting_approval"].includes(data.account_recovery.state)&&<Form label={data.account_recovery.state==="pending_review"?"客服初审通过并提交超管审批":"超管独立复核批准"} run={async f=>{
            const decision=text(f,"decision");
            await request("/staff/account-recoveries/"+data.account_recovery.id+"/"+decision,"POST",{
              reason:text(f,"reason"),
              ...(f.get("emergency")==="on"?{emergency:true}:{}),
            });
            reload();
          }}>
            <label>审批结论<select name="decision" defaultValue="approve"><option value="approve">通过</option><option value="reject">驳回</option></select></label>
            <Field name="reason" label="核验依据与审批说明"/>
            {actor.roles.includes("super_admin")&&data.account_recovery.state==="awaiting_approval"&&
              <label className="check"><input type="checkbox" name="emergency"/> 紧急跳过 24 小时冷静期（仅超管经核实后勾选）</label>}
          </Form>}
          {data.account_recovery.state==="approved"&&actor.roles.includes("super_admin")&&
            <Action primary run={async()=>{await request("/staff/account-recoveries/"+data.account_recovery.id+"/execute","POST",{});reload();}}>执行账号恢复换绑并撤销旧会话</Action>}
        </Panel>}
      </div>
      <div>
        <Panel title="右侧客户 360 · 权限与业务协作">
          <div className="cell-stack" style={{marginBottom:12}}>
            <div><strong>客户档案</strong>：{data.customer?<Link href={`/admin/customers/${data.customer.user_id}`}>{data.customer.receiving_code} · {data.customer.display_name??data.customer.email??"—"}</Link>:"访客"}</div>
            {data.customer_360?.whatsapp&&<div><strong>WhatsApp</strong>：{data.customer_360.whatsapp.masked_phone} ({data.customer_360.whatsapp.verification_status} / {data.customer_360.whatsapp.consent_status})</div>}
            <div><strong>在库实物</strong>：{data.customer_360?.active_items_count??0} 件 · <strong>最近订单</strong>：{(data.customer_360?.recent_orders??[]).slice(0,2).map((o:Row)=>o.public_no).join(", ")||"无"}</div>
            <div><strong>负责人</strong>：{data.assignee??"未领取"} · <strong>团队</strong>：{data.support_team}</div>
          </div>
          {open&&!data.assignee_id&&<div className="actions"><Action primary run={()=>update({kind:"claim"})}>领取并接手本工单</Action></div>}
          {open&&(data.staff_candidates?.length??0)>0&&<Form inline label="转派负责人" run={async f=>{
            const target=text(f,"assignee_id");
            await update({kind:"assign",assignee_id:target||null,body:text(f,"body")||undefined});
          }}>
            <label>负责人<select name="assignee_id" defaultValue={data.assignee_id??""}>
              <option value="">未领取</option>
              {data.staff_candidates.map((c:Row)=><option key={c.id} value={c.id}>{c.display_name}</option>)}
            </select></label>
            <Field name="body" label="转派说明" required={false}/>
          </Form>}
          {canWork&&<Form label="发起真实内部协作（复测 / 修订 / 补款 / 退款）" idempotent run={async(fields,key)=>{
            await request(`/staff/support/tickets/${id}/collaborations`,"POST",{
              collab_type:text(fields,"collab_type"),
              title:text(fields,"title"),
              instructions:text(fields,"instructions"),
              assigned_role:text(fields,"assigned_role")||undefined,
            },key);
            reload();
          }}>
            <label>协作类型<select name="collab_type" defaultValue="warehouse_verification">
              <option value="warehouse_verification">仓库实物核验</option>
              <option value="reinspection_retest">真实复测 → 独立QA → 报告修订</option>
              <option value="report_correction">发布后报告勘误</option>
              <option value="general_internal">常规内部协同</option>
            </select></label>
            <label>协作角色<select name="assigned_role" defaultValue="warehouse_admin">
              <option value="warehouse_admin">warehouse_admin</option><option value="inspector">inspector</option><option value="reviewer">reviewer</option><option value="finance">finance</option>
            </select></label>
            <Field name="title" label="协作任务标题"/>
            <label>执行要求<textarea name="instructions" required minLength={2} maxLength={1000}/></label>
          </Form>}
          <div className="cell-stack" style={{marginTop:10}}>
            <strong>内部协作记录 ({(data.collaborations??[]).length})</strong>
            {(data.collaborations??[]).map((cb:Row)=><div key={cb.id} className="card" style={{padding:8}}>
              <div className="row"><Tag>{cb.collab_type}</Tag><small>{cb.status}</small></div>
              <div>{cb.title}</div>
              {cb.linked_entity_type&&<small className="muted">关联真实对象：{cb.linked_entity_type} · {cb.linked_entity_id}</small>}
            </div>)}
          </div>
          {canWork&&data.category!=="identity_unclear"&&!data.order_instruction&&<Form label="解决工单" run={async f=>update({kind:"resolve",body:text(f,"body")})}>
            <label>解决说明<textarea name="body" required minLength={2} maxLength={2000}/></label>
          </Form>}
          {!open&&!data.merged_into_ticket_id&&<Action run={async()=>{
            await request(`/staff/support/tickets/${id}/reopen`,"POST",{reason:"员工受控重开工单继续处置"});
            reload();
          }}>受控重开本工单</Action>}
        </Panel>
      </div>
    </div>}
    {saved&&<p className="notice" role="status">工单操作已保存。</p>}
  </>;
}
