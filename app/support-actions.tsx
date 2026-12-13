"use client";

import Link from "next/link";
import {useState} from "react";
import {Action, ErrorBlock, Field, FileInput, Form, MediaButton, Panel, RequestError, Select, request, text, useLoad, useWorkspaceStamp, type Row} from "./ui";

export type Language=(cn:string,en:string)=>string;
type Context={l:Language; data:Row; actor:Row; refresh:()=>void};
type Pair= [string,string,string];
export const options=(l:Language,items:Pair[])=>items.map(([id,cn,en])=>({id,label:l(cn,en)}));
export const titles=(l:Language,items:Pair[],value:string)=>options(l,items).find(x=>x.id===value)?.label ?? value;
export const priorities:Pair[]=[["normal","常规","Normal"],["high","高优","High"],["urgent","紧急","Urgent"],["low","低","Low"]];
export const teams:Pair[]=[["customer_support","客服","Support"],["warehouse_ops","仓库运营","Warehouse"],["qc_qa","质检复核","Quality"],
  ["logistics_billing","物流与账务","Logistics & billing"],["finance","财务","Finance"],["super_admin","主管","Supervisor"]];
const languages:Pair[]=[["zh-CN","简体中文","Simplified Chinese"],["en-US","英语","English"]];
const staff="/staff/support/tickets/";
export const money=(n:number,c:string)=>new Intl.NumberFormat("en-US",{style:"currency",currency:c,currencyDisplay:"code"}).format(n/100);
export const date=(f:FormData,k:string)=>text(f,k)?new Date(text(f,k)).toISOString():undefined;
export const categoryOptions=(l:Language,items:Row[])=>items.filter(c=>c.enabled).map(c=>({id:c.code,label:l(c.name_zh,c.name_en)}));
const fill=(body:string,d:Row)=>body.replaceAll("{case_no}",d.public_no).replaceAll("{order_no}",d.order_number||"");

export function NewCase({l,config,refresh}:{l:Language;config:Row;refresh:()=>void}) {
  const [search,find]=useState(""), [customer,select]=useState<Row>(), [guest,setGuest]=useState(false);
  const [channel,source]=useState("staff_proactive"), [created,done]=useState<Row>();
  const [dispatch,send]=useState(false), [body,type]=useState(""), [confirm,approve]=useState(false);
  const customers=useLoad(!guest && search ? "/staff/admin/customers?status=all&limit=30&page=1&q="+encodeURIComponent(search) : null);
  const account=useLoad(!guest && customer ? "/staff/admin/customers/"+customer.id : null);
  const modes:Pair[]=[["staff_proactive","客服主动跟进","Proactive support"],["email_manual","邮件记录","Email log"],["whatsapp_manual","WhatsApp 记录","WhatsApp log"],["public_inquiry","官网询价","Website inquiry"]];
  const manual=["email_manual","whatsapp_manual"].includes(channel);
  const reset=()=>{approve(false);send(false);type("");};
  if(created) return <div className="notice" role="status">{created.visibility==="public" ? l("首条公开回复已记录。","Public reply recorded.") : l("首条仅内部可见。","Initial note is internal.")}
    <Link href={"/admin/tickets/"+created.id}>{l("接手工单","Open case")} · {created.public_no}</Link>{" "}
    <button className="button sm" onClick={()=>{reset();find("");select(undefined);done(undefined);}}>{l("继续建单","Another case")}</button>
  </div>;
  return <details><summary>{l("主动建单或登记已有沟通","Create a case or log a conversation")}</summary>
    <p>{l("外部沟通只做内部登记，不从此处发送邮件或 WhatsApp。","Log external conversations here. No direct email or WhatsApp is sent from this form.")}</p>
    <div className="actions">{[false,true].map(value=><button key={String(value)} className={"button sm"+(value===guest?" primary":"")} onClick={()=>{reset();select(undefined);setGuest(value);}}>
      {value?l("未绑定访客","Guest"):l("注册客户","Registered customer")}</button>)}</div>
    {!guest && <>
      <Form inline label={l("查找客户","Find customer")} run={async f=>{select(undefined);reset();find(text(f,"lookup"));customers.reload();}}>
        <Field name="lookup" label={l("收件码、订单号、名称或邮箱","Receiving code, order, name or email")}/>
      </Form>
      {(customers.error || account.error) && <ErrorBlock error={customers.error || account.error}/>}
      {customers.data && <div className="form"><label>{l("选择核实过的客户","Select verified customer")}
        <select value={customer?.id||""} onChange={e=>{reset();select(customers.data!.rows.find((r:Row)=>r.id===e.target.value));}}>
          <option value="">{customers.data.rows.length?l("请选择客户","Choose customer"):l("没有匹配客户","No matches")}</option>
          {customers.data.rows.map((r:Row)=><option key={r.id} value={r.id}>{[r.receiving_code,r.display_name,r.email].filter(Boolean).join(" · ")}</option>)}
        </select>
      </label></div>}
    </>}
    {(guest || (customer && account.data && !account.error)) && <Form key={customer?.id || "guest"} label={l("创建工单","Create case")} idempotent
      submitDisabled={dispatch && !confirm}
      run={async (f,key)=>{
        const result=await request("/staff/support/tickets","POST",{
          customer_user_id:customer?.id,contact_email:guest ? text(f,"email") : undefined,
          order_id:text(f,"order")||undefined,source_channel:channel,taxonomy_code:text(f,"taxonomy_code"),priority:text(f,"priority"),
          actual_communicated_at:manual?date(f,"when"):undefined,actual_communicated_at_unknown:manual&&!text(f,"when"),
          external_reference:text(f,"external")||undefined,subject:text(f,"subject"),body,
          send_initial_public_reply:dispatch && !guest && !manual,confirm_high_risk:dispatch && confirm,
        },key);
        done(result);refresh();
      }}>
      {guest ? <Field name="email" type="email" label={l("访客联系邮箱","Guest contact email")}/> :
        <Select name="order" label={l("关联订单（可选）","Related order (optional)")} required={false}
          choices={account.data!.orders.map((r:Row)=>({id:r.id,label:r.public_no+" · "+(r.service_title||r.state)}))}/>}
      <div className="grid">
        <label>{l("来源","Source")}<select name="source" value={channel} onChange={e=>{source(e.target.value);send(false);approve(false);}}>
          {options(l,modes).map(o=><option key={o.id} value={o.id}>{o.label}</option>)}</select></label>
        <Select name="taxonomy_code" label={l("分类","Category")} choices={categoryOptions(l,config.categories)}/>
        <Select name="priority" label={l("优先级","Priority")} value="normal" choices={options(l,priorities)}/>
      </div>
      {manual && <div className="grid"><Field name="when" type="datetime-local" required={false}
        label={l("沟通时间（本机时区，留空标记未知）","When (local time, blank if unknown)")}/>
        <Field name="external" required={false} label={l("外部参考号","External reference")}/></div>}
      <Field name="subject" label={l("工单主题（客户可见）","Subject (customer visible)")}/>
      {!guest && !manual && <label className="check"><input type="checkbox" name="dispatch" checked={dispatch}
        onChange={e=>{send(e.target.checked);approve(false);type("");}}/>{l("改为公开首条回复（切换会清空正文）","Post a public first reply (switching clears text)")}</label>}
      <label>{dispatch?l("向客户公开发送","Public reply"):l("内部记录，不发送","Internal note, not sent")}
        <textarea name="body" minLength={2} maxLength={2000} value={body} onChange={e=>{type(e.target.value);approve(false);}} required/></label>
      {dispatch && <><p className="notice">{customer?.receiving_code} · {body}</p>
        <label className="check"><input type="checkbox" name="approval" checked={confirm} required onChange={e=>approve(e.target.checked)}/>
          {l("已核对客户、公开正文及金额、规格和承诺","I verified the recipient, final message, amounts, specifications and commitments.")}</label></>}
    </Form>}
  </details>;
}

export function EventHistory({l,data,refresh}:Context) {
  const stamp=useWorkspaceStamp();
  const states:Pair[]=[["manual_only","需人工翻译","Manual translation needed"],["machine_ready","待复核","Awaiting review"],
    ["pending","排队中","Queued"],["human_confirmed","人工已核实","Verified"],["failed","翻译失败","Failed"]];
  return <Panel title={l("对话与处理记录","Conversation and activity")}>
    <ol className="timeline case-conversation">{data.events.map((e:Row)=>{
      const internal=e.visibility!=="public" || e.kind!=="message";
      const target=e.original_locale==="en-US"?"zh-CN":"en-US";
      return <li key={e.id}>
        <div className="row"><strong>{e.kind==="state_change"?l("状态变更","Status change"):internal?l("内部备注 · 客户不可见","Internal · private"):
          e.actor_type==="customer"?l("客户","Customer"):e.id===data.review_result_event_id?l("本轮公开处理结论","Public review result"):l("公开回复","Public reply")} {e.actor_name}</strong><small>{stamp(e.created_at)}</small></div>
        <p style={{whiteSpace:"pre-wrap",overflowWrap:"anywhere"}}>{e.body}</p>
        {e.external_reference && <small>{e.external_reference} · {e.actual_communicated_at_unknown?l("沟通时间未知","Time unknown"):stamp(e.actual_communicated_at)}</small>}
        {e.media_ids?.length>0 && <MediaButton ids={e.media_ids} label={l("查看附件","View attachments")+" ("+e.media_ids.length+")"}/>}
        {!internal && e.translations.map((t:Row)=><div className="cell-stack" key={t.id}>
          {t.direction==="outbound_staff" && t.source_text_snapshot!==e.body && <p>{l("员工原文","Staff original")} · {t.source_text_snapshot}</p>}
          <small>{t.target_locale} · {titles(l,states,t.translation_status)} {t.frozen_at && l("（已锁定）","(locked)")}</small>
          {!t.frozen_at && <p>{t.effective_translation || t.machine_translation}</p>}
        </div>)}
        {!internal && e.actor_type==="customer" && <details>
          <summary>{l("译文与人工复核","Translation and review")}</summary>
          <Action idempotent run={async key=>{
            await request(staff+data.id+"/events/"+e.id+"/translate","POST",{target_locale:target},key);
            refresh();
          }}>{l("请求对照译文","Request translation")}</Action>
          <Form label={l("确认人工译文","Confirm translation")} idempotent run={async (f,key)=>{
            await request(staff+data.id+"/events/"+e.id+"/translate","POST",{
              target_locale:target,trigger_ai:false,human_revised_translation:text(f,"manual"),confirm_translation:true
            },key);refresh();
          }}>
            <label>{target}<textarea name="manual" maxLength={4000} required/></label>
          </Form>
        </details>}
      </li>;
    })}</ol>
  </Panel>;
}

export function Composer({l,data,refresh}:Context) {
  const draft=data.draft;
  const localOnly=!data.org_id || data.inquiry?.portal_reply===false;
  const [internal,selectMode]=useState(localOnly || draft?.mode==="internal_note");
  const [note,writeNote]=useState(draft?.mode==="internal_note"?draft.body:"");
  const pub=draft?.mode==="public_reply" ? draft : null;
  const [source,write]=useState<string>(pub?.body || "");
  const [translation,translate]=useState<string>(pub?.translated_preview || "");
  const [target,changeTarget]=useState<string>(pub?.target_locale || (data.original_locale==="zh-CN"?"zh-CN":"en-US"));
  const [template,choose]=useState<Row>();
  const [confirmedRevision,approve]=useState<string|null>(null), [revision,clearFiles]=useState(0);
  const [resultRevision,selectResult]=useState<number|null>(null);
  const markResult=(value:boolean)=>selectResult(value?data.revision:null);
  const reviewResult=resultRevision===data.revision && !data.review_result_pending;
  const confirmationKey=String(data.revision)+":"+Boolean(data.review_result_pending);
  const confirmed=confirmedRevision===confirmationKey;
  const confirm=(value:boolean)=>approve(value?confirmationKey:null);
  const [notice,notify]=useState("");
  const [attachments,setFiles]=useState<string[]>([]);
  const sourceLanguage=/[\u4e00-\u9fff]/.test(source)?"zh-CN":"en-US";
  const cross=sourceLanguage!==target;
  const outgoing=(cross ? translation : source).trim();
  const mode=internal?"internal_note":"public_reply";
  const clear=()=>{confirm(false);markResult(false);setFiles([]);clearFiles(n=>n+1);};
  const switchTo=(toNote:boolean)=>{if(toNote!==internal){selectMode(toNote);clear();notify("");}};
  return <Panel title={internal ? l("内部备注","Internal note") : l("公开回复客户","Public reply")}>
    <div className="actions">
      {!localOnly && <button type="button" className={"button sm"+(!internal?" primary":"")} onClick={()=>switchTo(false)}>{l("公开回复","Reply")}</button>}
      <button type="button" className={"button sm"+(internal?" primary":"")} onClick={()=>switchTo(true)}>{l("内部备注","Internal note")}</button>
      <Action run={async()=>{
        const saved=await request(staff+data.id+"/draft","PUT",internal ? {mode,body:note} :
          {mode,body:source,target_locale:target,translated_preview:cross?translation:null});
        if(saved.mode!==mode) throw new Error(l("未能核实草稿。","Draft not verified."));
        notify(internal?l("已保存私人备注草稿。","Private draft saved."):l("已保存回复草稿。","Reply draft saved."));refresh();
      }}>{l("保存草稿","Save draft")}</Action>
    </div>
    <p className="muted">{l("每位员工每单仅保留一份文字草稿，附件不会暂存或随模式切换。","One text draft per staff member on this case. Attachments are not saved or transferred between modes.")}</p>
    {localOnly && <p>{l("访客没有客户账户，只能记录已发生的沟通。","Guests have no portal account. Log past correspondence only.")}</p>}
    {notice && <p role="status" className="notice">{notice}</p>}
    <Form key={mode+revision} idempotent label={internal?l("保存内部备注","Record internal note"):
      reviewResult?l("发送本轮公开处理结论","Send public review result"):l("确认并发出公开回复","Send public reply")}
      submitDisabled={internal ? note.trim().length<2 : !confirmed || outgoing.length<2 || source.trim().length<2 || /\{[\w_]+\}/.test(outgoing)}
      run={async(f,key)=>{
        const files=f.getAll("photo").filter((x):x is File=>x instanceof File && x.size>0);
        if(files.length>4 || files.some(file=>file.size>8000000) || files.reduce((total,file)=>total+file.size,0)>24900000)
          throw new Error(l("最多 4 张照片，单张不超过 8 MB，合计不超过 24.9 MB。","Attach up to 4 photos, 8 MB each and 24.9 MB combined."));
        const payload:Row=internal ? {kind:"internal_note",revision:data.revision,body:note} :
          {revision:data.revision,source_body:source,target_locale:target,translated_body:cross ? translation:undefined,
            confirm_high_risk:confirmed,reply_by:date(f,"deadline"),...(reviewResult?{review_result:true}:{}),
            quick_reply_code:template?.code,quick_reply_version:template?.version};
        if(files.length){
          const form=new FormData();
          for(const [name,value] of Object.entries(payload)) if(value!==undefined) form.set(name,String(value));
          files.forEach(file=>form.append("photo",file));
          await request(staff+data.id+(internal?"/internal-note":"/reply-translated"),"POST",form,key);
        } else {
          await request(internal?"/staff/tickets/"+data.id+"/events":staff+data.id+"/reply-translated","POST",payload,key);
        }
        if(internal) writeNote(""); else { write("");translate("");choose(undefined); }
        clear();notify(internal?l("内部备注已保存，仅员工可见。","Private note recorded."):l("已发送所确认的公开内容。","Reviewed public reply sent."));
        refresh();
      }}>
      {internal ? <label>{l("仅员工可见，不对外发送或翻译","Staff only. Never sent or translated.")}
        <textarea required name="note" maxLength={2000} minLength={2} value={note} onChange={e=>{writeNote(e.target.value);notify("");}}/></label> :
        <>
          <label>{l("客户目标语言","Customer language")}<select name="target" value={target} onChange={e=>{
            changeTarget(e.target.value);confirm(false);translate("");choose(undefined);notify("");
          }}>{options(l,languages).map(r=><option key={r.id} value={r.id}>{r.label}</option>)}</select></label>
          <label>{l("快捷回复","Quick reply")}<select name="template" value={template?.code || ""} onChange={e=>{
            const selected=data.quick_replies.find((r:Row)=>r.code===e.target.value);
            choose(selected);confirm(false);notify("");
            if(selected){write(fill(selected.body_zh,data));translate(fill(selected.body_en,data));}
          }}><option value="">{l("手工输入","Write manually")}</option>
            {data.quick_replies.map((r:Row)=><option key={r.id} value={r.code}>{l(r.title_zh,r.title_en)} · v{r.version}</option>)}
          </select></label>
          <label>{l("员工输入原文","Staff original")}
            <textarea name="source" minLength={2} maxLength={2000} value={source} required onChange={e=>{
              write(e.target.value);confirm(false);translate("");notify("");
            }}/></label>
          {cross && <label>{l("拟发送译文（修改原文后须重新核实）","Final translation (review again if the source changes)")}
            <textarea name="translation" minLength={2} maxLength={2000} value={translation} required onChange={e=>{translate(e.target.value);confirm(false);notify("");}}/></label>}
          {data.review_result_pending ? <p className="notice" role="status">{l(
            "复检尚无正式处理结果。可发送进度或追问，暂不能作为本轮结论。",
            "The reinspection decision is pending. You can send an update or a question, but not a final result."
          )}</p> : data.review_result_required&&<label className="check">
            <input type="checkbox" name="review_result" checked={reviewResult} onChange={e=>{markResult(e.target.checked);confirm(false);}}/>
            {l("作为本轮公开处理结论发送。请说明所核实的依据、结果、无法复测的限制及可行后续。普通询问或进度更新请勿勾选。",
              "Send as this round’s review result. Explain the evidence, outcome, any retest limits and next steps. Leave unchecked for questions and updates.")}
          </label>}
          {!reviewResult&&<label>{l("客户回复截止时间（本机时区，可选）","Reply deadline (local time, optional)")}
            <input type="datetime-local" name="deadline" onChange={()=>confirm(false)}/></label>}
        </>}
      <label>{internal?l("内部附件","Private photos"):l("公开附件","Public photos")}
        <span onChange={e=>{
          const input=e.target as HTMLInputElement; setFiles(Array.from(input.files||[]).map(f=>f.name));confirm(false);
        }}><FileInput multiple/></span>
      </label>
      {!internal && <>
        <div className="notice">
          <strong>{reviewResult&&l("本轮处理结论 · ","Review result · ")}{l("发给","To")} {data.customer?.receiving_code || data.public_no} · {target}</strong>
          <p style={{whiteSpace:"pre-wrap",overflowWrap:"anywhere"}}>{outgoing}</p>
          {attachments.length>0 && <p>{attachments.join(" · ")}</p>}
        </div>
        {template?.high_risk && <p className="notice warning">{l("该快捷回复已标记高风险，须逐项复核。","High-risk template. Review every claim.")}</p>}
        <label className="check"><input name="review" required type="checkbox" checked={confirmed} onChange={e=>confirm(e.target.checked)}/>
          {l("已核对客户、最终正文、附件及金额、测量结论和授权承诺","I verified the recipient, final text, attachments, amounts, measurement conclusions and commitments.")}</label>
      </>}
    </Form>
  </Panel>;
}

const kinds:Pair[]=[
  ["warehouse_verification","仓库实物核验","Warehouse verification"],["reinspection_retest","实物复测","Physical retest"],
  ["report_correction","报告更正","Report correction"],["scope_supplement_quote","追加服务报价","Supplemental quote"],
  ["refund_request","申请二次款退款","Secondary refund request"],["finance_check","财务核实","Finance check"],
  ["outbound_limitation_review","已出库限制","Outbound limitation"],["general_internal","内部协同","Internal review"],
];
const roles:Pair[]=[["warehouse_admin","仓库主管","Warehouse manager"],["inspector","质检员","Inspector"],["reviewer","复核员","Reviewer"],
  ["support","客服","Support"],["finance","财务","Finance"],["super_admin","超级管理员","Administrator"]];
const outcome:Pair[]=[["completed","已完成","Completed"],["blocked","受阻","Blocked"],["cancelled","已取消","Cancelled"]];
const resultNames:Pair[]=[...outcome,["requested","待审批","Pending approval"],["approved","已批准","Approved"],["succeeded","已退款","Refunded"],
  ["paid","已支付","Paid"],["open","待处理","Open"],["in_progress","处理中","In progress"],["reinspection_in_progress","复测中","Retesting"],
  ["closed_with_limitations","受限结案","Closed with limitations"],["review_required","需复核","Review required"]];
function PickupCancellationEvidence({review,l}:{review:Row;l:Language}) {
  const stamp=useWorkspaceStamp();
  const labels:Pair[]=[
    ["packing_handling","包装及操作费","Packing and handling"],
    ["domestic_freight","国内运费","Domestic freight"],
    ["seller_return","退货运费","Seller return freight"],
    ["overdue_storage","超期保管","Storage"],
  ];
  return <section style={{overflowWrap:"anywhere"}} aria-label={l("取件取消核查","Pickup cancellation review")}>
    <h3>{l("取件取消核查","Pickup cancellation review")}</h3>
    {review.verified ? <>
      <p><strong>{review.job_code}</strong> · {stamp(review.recorded_at)}</p>
      <p>{l("已撤回未取件商品","Uncollected items cancelled")}: <strong>{review.removed_count}</strong>
        {" · "}{l("已交接商品","Items handed over")}: <strong>{review.handed_count}</strong>
        {" · "}{l("已交接箱数","Cartons handed over")}: {review.handed_shipments}</p>
      <p style={{whiteSpace:"pre-wrap"}}>{l("取消原因（原文）","Original cancellation reason")}: {review.reason}</p>
      <p className="notice warning">{review.handed_count>0
        ?l("已交接的商品不在本次取消范围，不能按整笔付款退款。","Items already collected are excluded. Do not refund the entire payment.")
        :l("尚未交接不等于包装等服务未发生。","No collection does not mean packing or other work was not performed.")}</p>
      {review.finance===null&&<p role="status" className="notice warning">{l(
        "无法核全原账单、收款和分摊，须先对账。","The original statement, payment and allocations could not be reconciled. Verify them first.")}</p>}
      {review.finance&&<>
        <strong>{l("原收款分摊（不是可退金额）","Original allocations, not refundable amounts")}</strong>
        {review.finance.charges.map((c:Row)=><div className="card small" key={c.obligation_no} style={{padding:10,marginTop:6}}>
          <strong>{c.statement_no} · {c.obligation_no}</strong>
          <p>{l("原收款编号","Original payment ID")}: <span className="code">{c.payment_intent_id}</span></p>
          <p>{labels.some(a=>a[0]===c.purpose)?titles(l,labels,c.purpose):l("原应收","Original receivable")} · {money(c.allocated_cents,c.currency)}</p>
          <p>{l("退款申请已占用","Reserved for refunds")}: {money(c.reserved_cents,c.currency)} · {l("已退","Refunded")}: {money(c.refunded_cents,c.currency)}</p>
          {c.shared_payment&&<p>{l("此收款还涉及其他费用，不得以整笔金额处理。","This payment covers multiple charges. Review separately.")}</p>}
          {c.reconciliation_required&&<p>{l("有争议或对账差异，须先核实。","Reconcile disputes or discrepancies first.")}</p>}
        </div>)}
      </>}
    </> : <p role="status" className="notice warning">{l(
      "原取消记录与交接证据尚未核实。请核对来源，不要以工单标题或同一客户的其他收款代替。",
      "The cancellation and handoff evidence could not be verified. Do not substitute another payment from this customer.")}</p>}
    <p>{l("请发起财务核实，核对未取商品对应的实际收费和适用规则。此工单不能直接补收、发起通用退款或批准退款。",
      "Request a finance check of the cancelled items, actual charges and applicable policy. This case cannot issue a new bill, request a generic refund or approve one.")}</p>
  </section>;
}

function pickupReviewError(cause:unknown,l:Language) {
  const code=cause instanceof RequestError?cause.code:undefined;
  if (code==="PICKUP_FINANCE_REVIEW_PENDING") return l("已有待核财务任务，请刷新查看。","A finance check is already pending. Refresh this case.");
  if (code==="PICKUP_FINANCE_REVIEW_INVALID") return l("请选择未来的财务核实截止时间，不要提交金额。","Choose a future finance review deadline without entering an amount.");
  if (code==="NETWORK_ERROR") return l("保存结果不确定。保留原内容重试。","Save not confirmed. Retry with the same details.");
  if (code==="FORBIDDEN") return l("请先确认当前权限及工单负责人。","Check your access and case assignment.");
  return l("未能登记核实任务，请刷新后核对当前工单。","Unable to record the review. Refresh and check the current case.");
}

export function Collaboration({data,actor,l,refresh,canWork}:Context & {canWork:boolean}) {
  const stamp=useWorkspaceStamp();
  const pickup=data.pickup_cancellation_review;
  const [requested,setKind]=useState(pickup?"finance_check":"warehouse_verification"), [intent,select]=useState("");
  const allowed=pickup?["finance_check","warehouse_verification","general_internal"]:null;
  const kind=allowed&&!allowed.includes(requested)?"finance_check":requested;
  const checking=!!pickup&&kind==="finance_check";
  const pending=!!pickup&&data.collaborations.some((r:Row)=>r.collab_type==="finance_check"&&!["completed","cancelled"].includes(r.status));
  const [result,show]=useState(""), [release,chooseRelease]=useState("");
  const charge=kind==="scope_supplement_quote", refund=kind==="refund_request";
  const report=["reinspection_retest","report_correction"].includes(kind);
  const pi=data.eligible_refunds.find((p:Row)=>p.id===intent);
  const progress:Pair[]=[
    ["approval_required","已受理，待独立核准","Accepted, awaiting independent authorization"],
    ["source_required","待核对原报告及测点，尚未派工","Verify the report and measured points before dispatch"],
    ["scope_required","尚未派工，须正式范围确认、到账及编译","Not dispatched: requires scope approval, settlement and compilation"],
    ["reinspection_in_progress","已派工","Dispatched"],["awaiting_qa_revision","待独立复核","Awaiting independent review"],
    ["outbound_review","已出库不可实测，待复核替代处理","Out of custody: review alternatives to physical work"],
    ["closed_with_limitations","已记录限制并结案","Closed with limitations"],
    ["published","修订版已发布，待核实处理结果","Amendment published, awaiting closure"],
    ["superseded","已修订结案","Correction complete"],["revoked","已撤销","Revoked"],
  ];
  const evidenceOnly=data.source?.report_release?.intent==="evidence_only";
  const mustVerify=data.follow_up_requires_reinspection_approval!==false;
  const retestBlocked=evidenceOnly||mustVerify;
  const published=(data.eligible_reports as Row[]).filter(r=>r.affected_release_id && r.release_status!=="revoked");
  const releaseStates:Pair[]=[["published","已发布","Published"],["under_revision","修订中","Under revision"],
    ["superseded_by_revision","已替代","Superseded"],["revoked","已撤销","Revoked"]];
  const disabled=(checking&&pending) || (retestBlocked&&kind==="reinspection_retest") || (report&&!published.length) || (refund&&!pi) || ((charge || refund || report)&&!data.org_id);
  const join=(op:string)=>staff+data.id+"/collaborations"+op;
  return <Panel title={l("跨部门协作","Cross-team work")} subtitle={l("协作进展与实际业务状态分别记录。备注不会执行退款或放行实物。","Coordination is distinct from actual business status. Notes cannot refund or release items.")}>
    {pickup&&<PickupCancellationEvidence review={pickup} l={l}/>}
    {pending&&<p role="status" className="notice">{l("财务核实进行中，请跟进现有任务。","Finance review pending. Follow the existing task.")}</p>}
    {canWork && <details>
      <summary>{pickup?l("发起取件核实协作","Request pickup review"):l("发起协作","Request action")}</summary>
      {!pickup&&mustVerify&&!evidenceOnly&&<p className="notice" role="status">{l(
        "原实物复检申请或样品范围无法核实。可继续处理一般咨询，复检须另行确认授权。",
        "We cannot verify the original retest request or its sample scope. Continue support here, but obtain a separate authorization for a physical retest."
      )}</p>}
      <label className="form">{l("业务操作","Business action")}<select value={kind} name="collab_type" onChange={e=>{setKind(e.target.value);select("");chooseRelease("");show("");}}>
        {options(l,kinds.filter(([id])=>(!allowed||allowed.includes(id))&&id!=="outbound_limitation_review"&&(!retestBlocked||id!=="reinspection_retest"))).map(o=><option key={o.id} value={o.id}>{o.label}</option>)}
      </select></label>
      <Form key={data.id+kind+data.revision} formatError={pickup?e=>pickupReviewError(e,l):undefined}
        label={checking?l("提交财务核实","Request finance check"):charge?l("生成补款账单","Issue bill"):refund?l("提交退款申请","Request refund"):l("提交协作","Create request")}
        idempotent submitDisabled={disabled} run={async(f,key)=>{
          const amount=Math.round(Number(text(f,"amount"))*100);
          const selected=report?published.find(r=>r.affected_release_id===text(f,"report")):undefined;
          if(report&&!selected) throw new Error(l("请选择工单对应的已发布版本。","Select the published version for this case."));
          const saved=await request(join(""),"POST",{
            title:text(f,"title"),instructions:text(f,"instructions"),collab_type:kind,assigned_role:text(f,"assigned_role"),
            business_report_id:selected?.id,affected_release_id:selected?.affected_release_id,due_at:date(f,"due"),
            correction_kind:kind==="report_correction"?text(f,"correction"):undefined,
            severity:report?text(f,"severity"):undefined,responsibility:report?text(f,"responsibility"):undefined,
            supplement_amount_cents:charge?amount:undefined,supplement_currency:charge?text(f,"currency"):undefined,
            payment_intent_id:refund?intent:undefined,refund_amount_cents:refund?amount:undefined,
          },key);
          chooseRelease("");show(titles(l,kinds,saved.collab_type)+" · "+l("已登记","Recorded"));refresh();
        }}>
        {report && <>
          {published.length ? <label>{l("工单对应的已发布版本","Published version for this case")}
            <select name="report" required value={release} onChange={e=>chooseRelease(e.target.value)} style={{maxWidth:"100%",minWidth:0}}>
              <option value="">{l("请选择并核对原版本","Select the original version")}</option>
              {data.eligible_reports.map((r:Row)=><option key={r.affected_release_id} value={r.affected_release_id}
                disabled={r.release_status==="revoked"}>{r.order_no} · {r.report_code} · v{r.current_fact_version} · {titles(l,releaseStates,r.release_status)}</option>)}
            </select>
            {published.filter(r=>r.affected_release_id===release).map(r=><small key={r.affected_release_id} style={{overflowWrap:"anywhere"}}>
              {r.order_no} · {r.report_code} · v{r.current_fact_version} · {r.release_code} · {titles(l,releaseStates,r.release_status)}
            </small>)}
          </label> :
            <p>{l("没有可核实的已发布版本。请先与客户确认原报告及样品。","No verified release is available. Confirm the original report and samples with the customer.")}</p>}
          {kind==="report_correction" && <Select name="correction" label={l("更正类型","Correction")}
            choices={options(l,[["editorial_errata","文字勘误","Editorial"],["major_factual_error","重大事实错误","Major factual error"],
              ["wrong_identity_binding","实物错误","Incorrect item"],["wrong_media_or_leak","媒体错配或泄露","Incorrect or disclosed media"]])}/>}
          <Select name="severity" label={l("严重度","Severity")} choices={options(l,[["minor","轻微","Minor"],["major","重大","Major"],["critical","紧急","Critical"]])}/>
          <Select name="responsibility" label={l("责任依据","Responsibility")} choices={options(l,[["platform_error","平台错误","Platform error"],["customer_requested","客户请求","Customer request"],["external_change","外部变化","External change"]])}/>
          <p>{l("已出库实物不得虚报复测。受限结案须有复核权限。","Never claim retesting after handoff. Closing with limitations requires QA authority.")}</p>
        </>}
        {refund && <>{data.eligible_refunds.length ? <label>{l("对应实付账单与剩余额度","Settled bill and remaining amount")}
          <select name="intent" value={intent} onChange={e=>select(e.target.value)} required>
            <option value="">{l("选择收款","Choose payment")}</option>
            {data.eligible_refunds.map((r:Row)=><option key={r.id} value={r.id}>{r.statement_no+" · "+money(r.available_cents,r.currency)+" · "+stamp(r.created_at)}</option>)}
          </select></label> : <p>{l("暂无符合条件的已分摊二次收款。","No eligible allocated secondary payments.")}</p>}</>}
        {charge && <Select name="currency" label={l("账单币种","Billing currency")} choices={["USD","CNY"].map(id=>({id,label:id}))}/>}
        {(charge || refund) && <>
          <p className="notice warning">{!data.org_id ? l("访客未绑定客户，禁止账务操作。","Unverified guest. Billing unavailable.") :
            charge?l("将产生真实待付应收，须有客户依据，不等同收款。","Creates an unpaid receivable, not a payment. Verify customer authorization.") :
              l("仅登记正式退款申请，须另行审批，不表示钱已退回。","Requests approval, not a completed refund.")}</p>
          <Field type="number" name="amount" step="0.01" min={0.01} max={pi?pi.available_cents/100:500000} label={l("金额","Amount")+" "+(pi?.currency || "")}/>
        </>}
        {checking?<p>{l("负责岗位：财务（只核实，不发起退款）","Assigned to finance for verification only. No refund request.")}<input type="hidden" name="assigned_role" value="finance"/></p>:
          <Select name="assigned_role" label={l("负责岗位","Team role")} choices={options(l,roles)} value={report?"reviewer":charge || refund || kind==="finance_check"?"finance":"warehouse_admin"}/>}
        <Field name="due" type="datetime-local" label={l("截止时间（本机时区）","Deadline (local time)")} required={checking}/>
        <label>{l("任务标题","Task title")}<input name="title" minLength={2} maxLength={160} required/></label>
        <label>{l("处理要求与依据","Instructions and grounds")}<textarea name="instructions" minLength={2} maxLength={refund ? 400:1000} required/></label>
        {(charge || refund || report) && <label className="check"><input key={report?release:""} type="checkbox" required/>{l("已核实对象、客户依据和本次操作影响","I verified the item, customer authorization and effect of this action.")}</label>}
      </Form>
    </details>}
    {result && <p className="notice" role="status">{result}</p>}
    {data.collaborations.map((r:Row)=><article key={r.id} className="card" style={{padding:12,marginTop:10}}>
      <strong>{titles(l,kinds,r.collab_type)} · {r.title}</strong>
      <p>{r.instructions}</p>
      <p>{l("协作","Task")} · {titles(l,resultNames,r.status)} · {r.assigned_user_name || titles(l,roles,r.assigned_role) || "—"} · {stamp(r.due_at)}</p>
      {r.linked_code && <p className="notice">{r.linked_code} · {r.reinspection&&["reinspection_retest","outbound_limitation_review"].includes(r.collab_type)
        ?titles(l,progress,r.reinspection.stage):titles(l,resultNames,r.linked_state)}
        {r.linked_amount_cents!=null && " · "+money(r.linked_amount_cents,r.linked_currency)}</p>}
      {r.reinspection?.jobs?.map((j:Row)=><p key={j.id}>
        {actor.roles.some((role:string)=>["inspector","reviewer","warehouse_admin","super_admin"].includes(role))
          ? <Link href={"/wh/task/"+j.id}>{l("复测任务","Reinspection")} · {j.item_code}</Link>
          : <strong>{l("复测任务","Reinspection")} · {j.item_code}</strong>} · {titles(l,[
          ["READY","待领取","Ready"],["IN_PROGRESS","实测中","In progress"],["SUBMITTED","已提交","Submitted"],
          ["QA_APPROVED","复核通过","Reviewed"],["VOID","已取消","Cancelled"],
        ],j.state)} · {l("已录入","Readings")} {j.recorded}/{j.points} · {l("照片","Photos")} {j.evidence}
        {j.outcome?.map((reading:Row)=><span key={reading.label} className="small" style={{display:"block"}}>
          {l("已独立复核","Independently reviewed")} · {l(reading.label_zh,reading.label)}: {reading.value} {reading.unit}
        </span>)}
      </p>)}
      {r.reinspection?.release_code&&<p>{l("修订交付","Amended delivery")} · {r.reinspection.release_code}</p>}
      {r.outcome_summary && <p>{r.outcome_summary}</p>}
      {canWork && !["completed","cancelled"].includes(r.status) &&
        (actor.roles.includes("super_admin") || r.assigned_user_id===actor.id || (!r.assigned_user_id&&actor.roles.includes(r.assigned_role))) &&
        <details><summary>{l("记录协作反馈","Log work outcome")}</summary>
          <Form idempotent label={l("保存反馈","Save outcome")} run={async(f,key)=>{
            await request(join("/"+r.id+"/complete"),"POST",{status:text(f,"status"),outcome_summary:text(f,"outcome")},key);refresh();
          }}>
            <Select name="status" label={l("协作结果","Task outcome")} choices={options(l,outcome)}/>
            <Field name="outcome" label={l("处理说明（不变更关联业务）","Outcome (not a business action)")}/>
          </Form>
        </details>}
    </article>)}
  </Panel>;
}
