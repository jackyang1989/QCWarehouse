"use client";

import Link from "next/link";
import {approvedAddress,commonChannels,enteredSeller,exitChannel,reviewedDisposition} from "./customer-delivery-options";
import {deliveryNotes,initialSellerReturn,SellerReturnInputs} from "./seller-return-inputs";
import { useEffect, useState } from "react";
import { useLocale } from "./locale-context";
import { Action, ErrorBlock, Panel, Tag, request, stamp, useLoad, type Row } from "./ui";

const labels:Record<string,[string,string]>={
  wrong_item:["收到错货","Wrong item"],
  cancelled_before_inspection:["开检前已取消","Cancelled before inspection"],
  uncommissioned_extra:["额外未委托实物","Extra uncommissioned items"],
  cannot_inspect:["无法检查","Cannot inspect"],
  scope_change_declined:["已拒绝新增范围并选择退出","Additional scope declined, exit requested"],
  seller_return_deadline:["退货期限临近，待核实","Return deadline approaching, review needed"],
  return_to_seller:["退回卖家","Return to seller"],
  forward_domestic:["转寄其他国内地址","Forward within mainland China"],
  to_forwarder:["寄往集运仓","Send to a freight forwarder"],
  hold_uncommissioned:["暂存未委托实物","Hold uncommissioned items"],
  pending_warehouse_review:["待仓库主管核实","Awaiting warehouse review"],
  approved_for_exit:["审核通过","Approved"],
  rejected:["已退回申请","Declined"],
  withdrawn:["已撤回","Withdrawn"],
  superseded:["已被新申请替代","Replaced"],
  cancelled:["已取消","Cancelled"],
  awaiting_combination:["已登记，待选择合并寄件","Saved for a combined shipment"],
  packing:["发运处理中","Shipment in progress"],
  completed:["已全部交接","All cartons handed over"],
  needs_review:["请按实物重新申请","Select actual items and submit again"],
};
function useExitCopy(){
  const zh=useLocale().locale==="zh-CN";
  const say=(cn:string,en:string)=>zh?cn:en;
  return {zh,say,label:(value:string)=>labels[value]?.[zh?0:1]??say("待核实","Needs review")};
}
const reasons:Record<string,string>={
  wrong_item:"wrong_item_received",uncommissioned_extra:"uncommissioned_item",
  cancelled_before_inspection:"cancelled_before_inspection",cannot_inspect:"uninspectable_item",scope_change_declined:"scope_change_declined",
};
function Fees({entries}:{entries:Row[]}) {
  const {say,zh}=useExitCopy();
  return <>
    {entries.map(fee=><p key={fee.obligation_no} className="small">
      {fee.obligation_no} · {say("本项应收","Charge")} {new Intl.NumberFormat(zh?"zh-CN":"en-US",
        {style:"currency",currency:fee.currency}).format(fee.amount_cents/100)}
      {fee.paid_cents>0&&<> · {say("已付","Paid")} {fee.currency} {(fee.paid_cents/100).toFixed(2)}</>}
      {fee.waived_cents>0&&<> · {say("减免","Waived")} {fee.currency} {(fee.waived_cents/100).toFixed(2)}</>}
      {fee.refunded_cents>0&&<> · {say("已退","Refunded")} {fee.currency} {(fee.refunded_cents/100).toFixed(2)}</>}
    </p>)}
    <p className="small muted">{say("运费与包装费按实际打包报价，核款或正式减免后方可交接。退款另行核实。","Shipping and packing are quoted after packing. Handover requires payment or an approved waiver. Refunds are reviewed separately.")}</p>
  </>;
}

function CustomerExit({row,orderId,refresh,busy}:{row:Row;orderId:string;refresh:()=>void;busy:boolean}) {
  const {say,label,zh}=useExitCopy();
  const [withdraw,setWithdraw]=useState("");
  const dest=row.destination_snapshot;
  const [details,setDetails]=useState(initialSellerReturn);
  const [agreed,setAgreed]=useState(false);
  const reviewed=row.status==="approved_for_exit" && row.item_ids?.length>0 && dest && reasons[row.reason];
  const eligible=reviewed&&commonChannels([row]).includes(exitChannel(row.exit_action));
  const seller=row.exit_action==="return_to_seller";
  const mayWithdraw=row.can_withdraw && ["approved_for_exit","pending_warehouse_review","needs_review"].includes(row.status);
  const combine=eligible&&row.can_withdraw&&row.reason==="cancelled_before_inspection"&&row.item_ids.length===1;
  const terms=useLoad(combine?"/public/terms":null);
  const termsId=terms.error||terms.denied?null:terms.data?.terms?.find((t:Row)=>t.kind==="terms")?.id;
  const instruction=combine&&termsId?reviewedDisposition(row,orderId,termsId):null;
  return <article className="card flat" style={{overflowWrap:"anywhere"}}>
    <Tag tone={row.status==="completed"?"green":row.status==="rejected"?"red":"outline"}>{label(row.status)}</Tag>
    <p>{label(row.exit_action)} · {label(row.reason)} · {stamp(row.created_at,zh)}</p>
    <p className="code">{row.item_codes?.join(" · ")}</p>
    {dest&&<p translate="no">{dest.recipient} · {dest.phone} · {dest.address}</p>}
    {seller&&<p translate="no">{[row.seller_identity?.seller_name,row.seller_identity?.seller_id].filter(Boolean).join(" · ")}</p>}
    {reviewed&&!eligible&&<p role="status">{say("原寄送方式目前不可用，请联系支持核对。","The reviewed delivery method is unavailable. Ask support to check it.")}</p>}
    {row.return_deadline_at&&<p>{say("卖家退货截止","Seller deadline")} {stamp(row.return_deadline_at,zh,"Asia/Shanghai")} UTC+8</p>}
    {row.review_note&&<p>{say("仓库答复","Warehouse reply")}: <span translate="no">{row.review_note}</span></p>}
    {eligible&&<>
      {seller&&<SellerReturnInputs draft={details} change={patch=>{setDetails(old=>({...old,...patch}));setAgreed(false);}}/>}
      <Action key={JSON.stringify(details)} sm primary idempotent disabled={busy} run={async key=>{
        const additional=deliveryNotes(details,seller,say);
        if(additional.prepaid_label_info&&row.return_deadline_at&&
          Date.parse(additional.prepaid_label_info.return_deadline_at)>Date.parse(row.return_deadline_at))
          throw new Error(say("面单截止时间晚于已确认的退货期限，请先核实。","The label deadline is later than the reviewed seller deadline. Confirm it first."));
        await request("/me/dispatch/consolidate","POST",{
          exit_request_id:row.id,item_ids:row.item_ids,pre_report_exit_reason:reasons[row.reason],
          exit_channel:exitChannel(row.exit_action),...approvedAddress(dest),...additional,
        },key);
        refresh();
      }}>{say("按审核范围申请打包报价","Request packing and quote for approved items")}</Action>
      {combine&&!Object.values(details).some(Boolean)&&<details>
        <summary>{say("与其他订单合并寄件","Combine with other orders")}</summary>
        <p>{say("每件实物须单独获批，收件信息须一致。合并退货还须核对同一卖家。请在实物列表选择待合并指令。","Each item needs its own approval and matching address. Returns must be to the same verified seller. Select saved instructions in Items.")}</p>
        {terms.error&&<ErrorBlock error={terms.error}/>}
        <label className="check"><input type="checkbox" checked={agreed} onChange={e=>setAgreed(e.target.checked)}/>
          {say("我确认按当前条款使用已审核地址并承担寄送费用，不使用预付面单。","I agree to the current terms, reviewed address and shipping charges without a prepaid label.")}</label>
        <Action key={termsId} sm idempotent disabled={busy||!agreed||!instruction||terms.refreshing} run={async key=>{
          if(!instruction)return;
          const {order_id,...body}=instruction;
          if(dest.address_snapshot_id)await request("/me/dispositions","POST",instruction,key);
          else await request("/orders/"+order_id+"/dispositions","POST",body,key);
          refresh();
        }}>{say("保存到待合并指令","Save for combined shipping")}</Action>
      </details>}
    </>}
    {row.status==="awaiting_combination"&&<Link href="/items">{say("去实物列表合并寄件","Combine in Items")}</Link>}
    {mayWithdraw&&<details><summary>{say("撤回申请","Withdraw request")}</summary>
      <label>{say("撤回原因","Why are you withdrawing?")}<input maxLength={500} value={withdraw} onChange={e=>setWithdraw(e.target.value)}/></label>
      <Action key={withdraw} sm idempotent disabled={busy||withdraw.trim().length<2} run={async key=>{
        await request("/me/exit-requests/"+row.id+"/withdraw","POST",{reason:withdraw.trim()},key);refresh();
      }}>{say("确认撤回","Confirm withdrawal")}</Action>
    </details>}
    {row.batch_id&&<Link href="/shipments">{say("查看发运与账单","View shipments and billing")}</Link>}
  </article>;
}

export function CustomerEarlyExit({orderId,units,fees,requests,refresh,busy,focusCode}:{
  orderId:string;units:Row[];fees:Row[];requests:Row[];refresh:()=>void;busy:boolean;focusCode?:string;
}) {
  const {zh,say,label}=useExitCopy();
  const addresses=useLoad("/me/addresses",{clearOnDenied:true});
  const [chosenAction,setAction]=useState("return_to_seller");
  const [sellerName,setSellerName]=useState("");
  const [sellerId,setSellerId]=useState("");
  const [reason,setReason]=useState("");
  const [selection,setSelection]=useState<string[]>([]);
  const [book,setBook]=useState("");
  const [recipient,setRecipient]=useState("");
  const [phone,setPhone]=useState("");
  const [address,setAddress]=useState("");
  const [note,setNote]=useState("");
  const [deadline,setDeadline]=useState("");
  const [receipt,setReceipt]=useState("");
  const [ack,setAck]=useState(false);
  const initial=units.find(u=>u.code===focusCode);
  const initialId=initial?.item_id,initialReason=initial?.reason_keys[0];
  useEffect(()=>{
    if(initialId && initialReason){setReason(initialReason);setSelection([initialId]);setAck(false);}
    if(focusCode || window.location.hash==="#early-exit")document.getElementById("early-exit")?.scrollIntoView();
  },[focusCode,initialId,initialReason]);
  const candidates=units.filter(u=>u.reason_keys.includes(reason));
  const chosen=candidates.filter(u=>selection.includes(u.item_id));
  const actions=["return_to_seller","forward_domestic","to_forwarder"].filter(a=>
    chosen.length?commonChannels(chosen).includes(exitChannel(a)):
      (initial&&initialReason===reason?[initial]:reason?candidates:units).some(u=>commonChannels([u]).includes(exitChannel(a))));
  const action=chosenAction==="hold_uncommissioned"||actions.includes(chosenAction)?chosenAction:"";
  const available:Row[]=addresses.error||addresses.denied?[]:(addresses.data?.items??[]).filter((a:Row)=>
    a.market_scope==="cn_mainland"&&a.domestic_deliverable&&a.status==="active"&&
    a.address_type===(action==="return_to_seller"?"supplier_return":action==="to_forwarder"?"freight_forwarder":"other_domestic"));
  const addressEntry=available.find(a=>a.latest_snapshot_id===book);
  const known=chosen.flatMap(u=>u.declared_deadline?[Date.parse(u.declared_deadline)]:[]);
  const cutoff=deadline?new Date(deadline+":00+08:00").getTime():known.length?Math.min(...known):null;
  const shipping=!!action&&action!=="hold_uncommissioned";
  const seller=action==="return_to_seller";
  const identity=enteredSeller(sellerId,sellerName);
  const form={reason,exit_action:action,customer_note:note.trim(),
    ...(seller&&Object.keys(identity).length?{seller_identity:identity}:{}),
    ...(chosen.length?{item_ids:chosen.map(u=>u.item_id)}:{}),
    ...(shipping?(book?{address_book_id:addressEntry?.id,address_snapshot_id:book}:
      {destination:{recipient:recipient.trim(),phone:phone.trim(),address:address.trim()}}):{}),
    ...(seller&&deadline&&cutoff&&Number.isFinite(cutoff)?{return_deadline_at:new Date(cutoff).toISOString()}:{}),
  };
  const knownDeadline=!!(cutoff&&Number.isFinite(cutoff));
  const valid=!!action && !!reason && note.trim().length>=2 && chosen.length===selection.length &&
    (!shipping || (chosen.length>0 && chosen.length<=100 && ack &&
      (book?!!addressEntry&&!addresses.refreshing:recipient.trim()&&phone.trim()&&address.trim()))) &&
    (!seller || !deadline || knownDeadline);
  return <section id="early-exit" className="card" style={{padding:12,scrollMarginTop:80,overflowWrap:"anywhere"}}>
    <h3>{say("报告前退回或转寄","Return or forward before the report")}</h3>
    <p className="small">{say("仅处理已核实的实物，其他商品继续履约。若尚未核实归属或取消范围，请先联系支持。","Only verified items are affected. Other items continue as planned. If ownership or cancellation is unclear, contact support first.")}</p>
    {focusCode&&!initial&&<p role="status" className="notice">{say("这件实物暂无符合条件的退出记录。","This item does not currently qualify for early exit.")}</p>}
    <div className="form">
      <label>{say("处置方式","Action")}
        <select value={action} onChange={e=>{setAction(e.target.value);setBook("");setAck(false);}}>
          <option value="">{say("请选择当前可用方式","Choose an available option")}</option>
          {[...actions,"hold_uncommissioned"].map(k=><option value={k} key={k}>{label(k)}</option>)}
        </select>
      </label>
      <label>{say("申请原因","Reason")}<select value={reason} onChange={e=>{setReason(e.target.value);setSelection([]);setAck(false);}}>
        <option value="">{say("请选择已核实的原因","Choose a verified reason")}</option>
        {Object.keys(reasons).filter(k=>!shipping||units.some(u=>u.reason_keys.includes(k))).map(k=><option key={k} value={k}>{label(k)}</option>)}
      </select></label>
      {units.length>0&&!actions.length&&<p className="notice">{say("暂无共同可用的寄送方式，请核对仓库或分开选择。","No shared delivery method. Check the warehouse or select items separately.")}</p>}
      {!units.length&&<p className="notice">{say("还没有可退寄的实物。请核对收货异常或委托取消状态。","No eligible items yet. Check receipt exceptions or the cancellation decision.")}</p>}
      {candidates.length>0&&<fieldset><legend>{say("本次实物范围","Items in this request")} ({chosen.length})</legend>
        {candidates.map(u=><label key={u.item_id} className="check"><input type="checkbox" checked={selection.includes(u.item_id)}
          onChange={e=>{setSelection(e.target.checked?[...selection,u.item_id]:selection.filter(id=>id!==u.item_id));setAck(false);}}/>
          <span className="code">{u.code} · {u.package_code}</span>
        </label>)}
      </fieldset>}
      {shipping&&<>
        <label>{say("收件地址","Delivery address")}<select value={book} onChange={e=>{setBook(e.target.value);setAck(false);}}>
          <option value="">{say("手动填写","Enter manually")}</option>
          {available.map(a=><option key={a.latest_snapshot_id} value={a.latest_snapshot_id}>{a.nickname} · {a.recipient_name} · {a.address_summary}</option>)}
        </select></label>
        {addresses.error&&<ErrorBlock error={addresses.error}/>}
        {action==="to_forwarder"&&<p className="small">{say("请将集运仓会员识别信息写在收件人或地址内。","Include forwarder identification in the recipient or address.")}</p>}
        {!book&&<>
          <label>{say("收件人","Recipient")}<input value={recipient} maxLength={120} onChange={e=>{setRecipient(e.target.value);setAck(false);}}/></label>
          <label>{say("联系电话","Phone")}<input type="tel" maxLength={40} value={phone} onChange={e=>{setPhone(e.target.value);setAck(false);}}/></label>
          <label>{say("中国大陆收件地址","Mainland China address")}<textarea maxLength={500} value={address} onChange={e=>{setAddress(e.target.value);setAck(false);}}/></label>
        </>}
        {seller&&<>
          <p className="small">{say("如需与其他订单合并退货，请为每件实物单独申请并填写同一卖家的店铺信息，提交后由主管核对。","To combine returns across orders, submit each item separately with the same seller details for review.")}</p>
          <label>{say("卖家店铺名称（选填）","Seller’s shop name (optional)")}<input name="seller_name" maxLength={120} value={sellerName} onChange={e=>{setSellerName(e.target.value);setAck(false);}}/></label>
          <label>{say("卖家店铺编号（选填）","Seller’s shop ID (optional)")}<input name="seller_id" maxLength={120} value={sellerId} onChange={e=>{setSellerId(e.target.value);setAck(false);}}/></label>
          <label>{say("卖家退货截止时间（选填，UTC+8）","Seller deadline (optional, UTC+8)")}
          <input type="datetime-local" value={deadline} onChange={e=>{setDeadline(e.target.value);setAck(false);}}/></label>
          {knownDeadline&&<p>{say("本次截止时间","Deadline for this request")}: {stamp(new Date(cutoff!).toISOString(),zh,"Asia/Shanghai")} UTC+8</p>}
          {knownDeadline && cutoff!<=Date.now()&&<p className="notice">{say("已过截止时间，请先向卖家确认延期。","Deadline passed. Confirm an extension with your seller first.")}</p>}
        </>}
        <Fees entries={fees.filter(f=>!f.warehouse_item_id||selection.includes(f.warehouse_item_id))}/>
        <label className="check"><input type="checkbox" checked={ack} onChange={e=>setAck(e.target.checked)}/>
          {seller?say("我已向卖家申请退货并核实地址。仓库仅代寄，不保证签收或退款。","I requested a return with my seller and checked the address. Shipping does not guarantee delivery or a refund."):
            action==="to_forwarder"?say("我已核对完整收件信息，确认集运仓接受第三方寄件。","I checked the full delivery details and confirmed this forwarder accepts third-party shipments."):
              say("我已核对所选实物与国内收件地址。","I checked the selected items and domestic delivery address.")}</label>
      </>}
      <label>{say("说明","Explanation")}<textarea value={note} maxLength={1000} onChange={e=>setNote(e.target.value)}/></label>
      <Action key={JSON.stringify(form)} primary sm idempotent disabled={busy||!valid||(seller&&knownDeadline&&cutoff!<=Date.now())} run={async key=>{
        const res=await request("/orders/"+orderId+"/send-items/exit-request","POST",form,key);
        setReceipt(res.ticket_public_no);setNote("");setSelection([]);setAck(false);refresh();
      }}>{say("提交仓库主管审核","Submit for warehouse review")}</Action>
      {receipt&&<p className="notice ok" role="status">{say("已提交审核","Submitted for review")}: {receipt}</p>}
    </div>
    {requests.length>0&&<h4>{say("已提交的申请","Submitted requests")}</h4>}
    {requests.map(row=><CustomerExit key={row.id+row.status} orderId={orderId} row={row} refresh={refresh} busy={busy}/>)}
  </section>;
}

export function EarlyExitReviewQueue() {
  const {say,zh,label}=useExitCopy();
  const queue=useLoad("/staff/exit-requests",{clearOnDenied:true});
  const [notes,setNotes]=useState<Record<string,string>>({});
  const [checked,setChecked]=useState<Record<string,boolean>>({});
  const rows:Row[]=queue.error||queue.denied?[]:queue.data?.items??[];
  return <Panel title={say("报告前退寄审核","Early return and forwarding reviews")}>
    <button type="button" className="button sm" onClick={queue.reload}>{say("刷新审核队列","Refresh reviews")}</button>
    {queue.error?<ErrorBlock error={queue.error}/>:(!queue.data?<p role="status">{say("加载中…","Loading…")}</p>:!rows.length&&
      <p className="small muted">{say("暂无待审核申请","No requests awaiting review")}</p>)}
    {rows.map(row=>{
      const note=notes[row.id]??"";
      const canApprove=!!row.unit_evidence?.length||row.exit_action==="hold_uncommissioned";
      return <article key={row.id} className="card flat" style={{overflowWrap:"anywhere"}}>
        <h3>{row.public_no} · {label(row.exit_action)}</h3>
        <p>{label(row.reason)} · {stamp(row.created_at,zh)}</p>
        {row.unit_evidence?.map((u:Row)=><p className="code" key={u.item_id}>{u.code} · {u.package_code??u.package_id}</p>)}
        {!canApprove&&<p className="notice">{say("缺少实物范围，须退回补充。","Missing physical scope. Return the request for clarification.")}</p>}
        {row.return_deadline_at&&<p>{say("卖家截止时间","Seller deadline")}: {stamp(row.return_deadline_at,zh,"Asia/Shanghai")} UTC+8</p>}
        {row.seller_identity?.seller_name&&<p translate="no">{row.seller_identity.seller_name}</p>}
        {row.seller_identity?.seller_id&&<p translate="no">{row.seller_identity.seller_id}</p>}
        <p translate="no">{row.customer_note}</p>
        <Fees entries={row.fee_obligations??[]}/>
        <label className="check"><input type="checkbox" checked={!!checked[row.id]} disabled={!canApprove}
          onChange={e=>setChecked({...checked,[row.id]:e.target.checked})}/>
          {say("已核实实际归属、受影响范围和退出依据","I verified ownership, affected scope and the reason for exit.")}</label>
        <label>{say("给客户的审核说明","Review note visible to customer")}
          <textarea value={note} maxLength={1000} onChange={e=>setNotes({...notes,[row.id]:e.target.value})}/></label>
        <div className="actions">{["approve","reject"].map(decision=><Action sm idempotent key={decision+note} primary={decision==="approve"}
          disabled={queue.refreshing||note.trim().length<2||(decision==="approve"&&(!canApprove||!checked[row.id]))}
          run={async key=>{await request("/staff/exit-requests/"+row.id+"/review","POST",{decision,note},key);queue.reload();}}>
          {decision==="approve"?say("通过审核","Approve"):say("退回申请","Decline")}
        </Action>)}</div>
      </article>;
    })}
  </Panel>;
}
