"use client";

import Link from "next/link";
import { billingStatementHref } from "./billing-statement-navigation";
import { sampleCodePattern } from "../packages/core/portal-routes";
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
  const { locale } = useLocale();
  const zh = locale === "zh-CN";
  const stamp=useWorkspaceStamp();
  if(!events.length)return <Empty>{zh?"暂无工单记录。":"There are no messages yet."}</Empty>;
  return <ol className="timeline case-conversation">{events.map(entry=>{
    const senderLabel = staff
      ? entry.kind === "internal_note"
        ? `${zh ? "内部备注" : "Internal note"}${entry.actor_name ? ` · ${entry.actor_name}` : ""}`
        : entry.kind === "state_change"
          ? `${zh ? "操作记录" : "Status update"}${entry.actor_name ? ` · ${entry.actor_name}` : ""}`
          : entry.actor_type === "customer"
            ? `${zh ? "客户" : "Customer"}${entry.actor_name ? ` (${entry.actor_name})` : ""}`
            : `${zh ? "客服" : "Support"}${entry.actor_name ? ` (${entry.actor_name})` : ""}`
      : entry.actor_type === "customer"
        ? (zh ? "您" : "You")
        : "QC Warehouse";
    return <li key={entry.id}>
      <div className="row"><strong>{senderLabel}</strong>
        <small>{stamp(entry.created_at)}</small></div><p>{entry.body}</p>
        {entry.media_ids?.length>0&&<div className="actions" style={{marginTop:6}}>
          <MediaButton ids={entry.media_ids} label={zh
            ? `查看附件照片 (${entry.media_ids.length})`
            : `View attached photo${entry.media_ids.length>1?`s (${entry.media_ids.length})`:""}`}/>
        </div>}
    </li>;
  })}</ol>;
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
  const {locale}=useLocale();
  const zh=locale==="zh-CN";
  const say=(en:string,cn:string)=>zh?cn:en;
  const api="/cases/"+id;
  const {data:loaded,error,reload}=useLoad(api+(order?"?"+new URLSearchParams({order}):""));
  const data=error?undefined:loaded;
  const incident=data?.incident;
  const claim=data?.ownership_review;
  const missingResult=data?.state==="resolved"&&data.review_result_required&&!data.review_result_event_id;
  const [sent,setSent]=useState<number>();
  const relatedBillingHref = billingStatementHref(data?.source?.statement_no);
  async function send(path:string,payload:unknown,key?:string) {
    try {
      return await request(api+path,"POST",payload,key);
    } catch(error) {
      if(!zh)throw error;
      const code=(error as {code?:string})?.code;
      if(code==="NETWORK_ERROR")throw new Error(say("Network interrupted. Keep your inputs and retry the same action.","网络连接中断，请保留已填内容并重试同一次操作。"));
      if(code==="FILE_INVALID"||code==="BODY_TOO_LARGE")throw new Error(say("Upload up to 4 photos (max 8 MB each, 25 MB total).","请上传最多四张照片，每张不超过 8 MB，总大小不超过 25 MB。"));
      if(code==="STALE_REVISION"||code==="REVISION_CONFLICT"||code==="INVALID_STATE")throw new Error(say("Case state changed. Refresh before retrying.","工单状态已更新，请刷新后再试。"));
      throw new Error(say("Action did not complete. Check the case state and inputs before retrying.","本次操作未完成，请核对工单状态和填写内容后重试。"));
    }
  }
  useEffect(()=>{
    if(incident?.decision_required&&location.hash==="#incident-decision") {
      document.getElementById("incident-decision")?.scrollIntoView({block:"start"});
    }
  },[id,incident?.decision_required]);
  return <>
    <div className="page-head"><Link href={order?"/orders/"+order:claim?"/parcels?tab=attention":"/support"}>{order?say("← Inspection order","← 返回订单"):claim?say("← Parcel ownership reviews","← 返回包裹认领"):say("← Support","← 返回客服中心")}</Link>
      <h1>{data?.subject??say("Support case","客服工单")}</h1>
      {data&&<div className="actions"><span className="code">{data.public_no}</span><Tag>{claim?(zh?(claim.decision==="approve"?"已确认归属":claim.decision==="reject"?"未确认归属":status[data.state]?.[1]):claimStatus(claim,data.state)):incident?.decision_required?say("Decision required","等待您确认"):missingResult?say("Review result unavailable","缺少公开处理结论"):status[data.state]?.[zh?1:0]}</Tag>
        {data.handling_team&&<Tag tone="outline">{say(data.handling_team,data.handling_team_zh)}{isOpen(data.state)&&(data.assigned?say(" · Assigned"," · 已分配"):say(" · Queued"," · 待分配"))}</Tag>}
        {data.order_instruction&&<Tag tone="blue">{data.order_instruction.decision==="confirmed"?"Instructions shared with the warehouse":data.order_instruction.decision==="declined"?"Instructions could not be applied":"Instructions awaiting review"}</Tag>}
        {isOpen(data.state)&&data.next_action_at&&<Tag tone="gray">{say("Target ","处理期限 ")}{stamp(data.next_action_at)}</Tag>}
        {data.discrepancy_resolution&&<Tag tone="blue">Instruction: {({
          proceed_with_received:"Proceed with received items",
          wait_remaining:"Wait for remaining delivery",
          replace_or_dispute:"Seller replacement / dispute",
        } as Record<string,string>)[data.discrepancy_resolution]??data.discrepancy_resolution}</Tag>}
        {data.order_number&&<Link className="code-btn" href={"/orders/"+data.order_number}>{data.order_number}</Link>}
        {data.parcel&&<Link className="code-btn" href={"/parcels/"+data.parcel.id}>{say("Parcel ","包裹 ")}{data.parcel.tracking_norm??say("details","详情")}</Link>}
        {data.source?.item_code&&(sampleCodePattern.test(data.source.item_code)?
          <Link className="code-btn" href={"/items?item="+encodeURIComponent(data.source.item_code)}>{say("Item: ","实物：")}{data.source.item_code}</Link>:
          <Tag>{say("Item: ","实物：")}{data.source.item_code}</Tag>)}
        {data.source?.shipment&&<Link className="code-btn" href={"/shipments/"+data.source.shipment.id}>
          {say("Shipment: ","发运：")}{data.source.shipment.tracking_norm??stamp(data.source.shipment.shipped_at)}</Link>}
        {data.source?.report_code&&<Tag>{say("Report: ","报告：")}{data.source.report_code}</Tag>}
        {data.source?.report_release&&<Tag>{say("Original release: ","原发布版：")}v{data.source.report_release.fact_version} · {data.source.report_release.release_code}</Tag>}
        {data.source?.report_release?.intent==="evidence_only"&&<Tag>{say("Existing evidence only","仅复核已有证据")}</Tag>}
        {data.source?.report_release?.intent==="reinspection_request"&&<Tag>{say("Single-item reinspection request","单件复检申请")}</Tag>}
        {data.source?.statement_no&&(relatedBillingHref
          ? <Link href={relatedBillingHref} className="code-btn">{say("Bill: ","账单：")}{data.source.statement_no}</Link>
          : <Tag>{say("Bill: ","账单：")}{data.source.statement_no}</Tag>)}
      </div>}</div>
    {data&&data.related_cases?.length>0&&<nav className="actions" aria-label={say("Related cases","关联工单")}>
      {data.related_cases.map((linked:Row)=><Link key={linked.id} className="button sm" href={"/support/cases/"+linked.id}>
        {linked.relation==="parent"?say("Original case","原工单"):linked.relation==="primary"?say("Primary case","主工单"):say("Follow-up","跟进工单")} · {linked.public_no}
      </Link>)}
    </nav>}
    {error&&<><ErrorBlock error={say(error,"此工单暂不可用。请确认当前账户和关联订单，或稍后重试。")}/><button type="button" onClick={reload}>{say("Retry","重试")}</button></>}
    {!error&&!data&&<p role="status">{say("Loading your support case…","正在加载您的客服工单…")}</p>}
    {!error&&data&&<>
      {claim&&<Panel title="Seller parcel">
        <dl className="def"><dt>Seller tracking number</dt><dd className="code">{claim.tracking_no}</dd></dl>
        <div className="actions"><MediaButton ids={[claim.proof_id]} label="View seller shipment proof"/>
          {claim.advice_id&&<Link className="button sm" href={"/parcels/"+claim.advice_id}>Open parcel →</Link>}</div>
      </Panel>}
      <Panel title={say("Messages","公开会话")}>
        {data.state==="waiting_customer"&&data.next_action_at&&<p className="notice">{say("Please reply by ","请在以下期限前回复：")}{stamp(data.next_action_at)}</p>}
        {data.events.length===0?<Empty>{say("There are no messages yet.","暂无公开消息。")}</Empty>:
          <ol className="timeline case-conversation">{data.events.map((entry:Row)=>{
            const delivered=entry.delivered_locale??entry.original_locale;
            const language=delivered==="zh-CN"?say("Chinese","中文"):delivered==="en-US"?say("English","英文"):null;
            return <li key={entry.id}>
              <div className="row"><strong>{entry.actor_type==="customer"?say("You","您"):"QC Warehouse"}</strong>
                <small>{language&&<>{language} · </>}{stamp(entry.created_at)}</small></div>
              {entry.id===data.review_result_event_id&&<strong>{say("Review result","本轮处理结论")}</strong>}
              <p lang={delivered??undefined} style={{whiteSpace:"pre-wrap",overflowWrap:"anywhere"}}>{entry.body}</p>
              {entry.media_ids?.length>0&&<MediaButton ids={entry.media_ids} label={say("View attached photos","查看附件照片")+" ("+entry.media_ids.length+")"}/>}
            </li>;
          })}</ol>}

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
        {isOpen(data.state)&&!data.merged_into_ticket_id&&<Panel title={say("Reply to support","回复客服")}>
          <Form key={sent} label={say("Send reply","发送回复")} idempotent run={async (fields,key)=>{
            const photos=fields.getAll("photo").filter((entry):entry is File=>entry instanceof File&&entry.size>0);
            if(photos.length>4) throw new Error(say("Attach up to 4 evidence photos per reply.","每次回复最多可附四张照片。"));
            const message={revision:data.revision,body:text(fields,"body")};
            const payload=photos.length?fields:message;
            if(payload instanceof FormData)payload.set("revision",String(message.revision));
            const result=await send("/messages",payload,key);
            setSent(result.revision);reload();
          }}><label>{say("Reply","回复内容")}<textarea name="body" required minLength={2} maxLength={2000}/></label>
            <label>{say("Evidence photos (up to 4, optional)","照片证据（选填，最多四张）")}<FileInput name="photo" multiple/></label>
          </Form>
          {sent&&<p role="status">{say("Your reply was sent.","回复已发送。")}</p>}
        </Panel>}
        {data.state==="resolved"&&!data.merged_into_ticket_id&&<Panel title={missingResult?say("Request a review result","请求处理结论"):say("Confirm resolution or reopen","确认解决或重新打开")}>
          {missingResult ? <p role="status">{say("There is no public result for this review. Reopen the case to request one before confirming.",
            "本轮尚无可核实的公开处理结论。可重新打开工单，请客服提供结论后再确认。")}</p> :
          <div className="actions" style={{marginBottom:10}}>
            <Action primary idempotent run={async key=>{
              await send("/confirm-or-reopen",{action:"confirm_resolved",revision:data.revision},key);
              reload();
            }}>{say("Confirm Resolved & Close Case","确认已解决并关闭工单")}</Action>
          </div>}
          <Form label={say("Reopen case with follow-up","提交说明并重新打开工单")} idempotent run={async(fields,key)=>{
            await send("/confirm-or-reopen",{action:"reopen",revision:data.revision,reason:text(fields,"reason")},key);
            reload();
          }}>
            <label>{say("Why this case needs further review","需要再次处理的原因")}<textarea name="reason" required minLength={2} maxLength={1000}/></label>
          </Form>
        </Panel>}
        {data.state==="closed"&&!data.merged_into_ticket_id&&<Panel title={say("Need further help?","还需要帮助？")}>
          <p className="muted">{say("The original case stays closed. A linked case will be opened for your new question.","原工单将保持关闭。提交后会新建关联工单。")}</p>
          <Form label={say("Open linked follow-up case","新建关联工单")} idempotent run={async(fields,key)=>{
            const linked=await send("/confirm-or-reopen",{action:"reopen",revision:data.revision,reason:text(fields,"reason")},key);
            if(linked.follow_up_created&&linked.parent_ticket_id===data.id&&linked.id) {
              location.assign("/support/cases/"+encodeURIComponent(linked.id));
            } else reload();
          }}>
            <label>{say("Follow-up details","补充问题")}<textarea name="reason" required minLength={2} maxLength={1000}/></label>
          </Form>
        </Panel>}
    </>}
  </>;
}

export {StaffTicketQueue, StaffTicket} from "./support-operator";
