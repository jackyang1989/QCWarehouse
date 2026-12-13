"use client";

import Link from "next/link";
import { useState } from "react";
import { localizeErrorCode } from "../packages/core/i18n/messages";
import { useLocale } from "./i18n-client";
import { Action, ErrorBlock, Panel, Tag, request, RequestError, useLoad, useWorkspaceStamp, type Row } from "./ui";
import styles from "./customer-shipments.module.css";

const channels:Record<string,readonly [string,string]>={
  to_forwarder:["寄集运仓","Forward to consolidator"], to_domestic_address:["寄国内地址","Ship to a domestic address"],
  return_to_seller:["退回商家","Return to seller"], customer_courier_pickup:["客户安排快递取件","Customer-arranged courier"],
  forwarder_pickup:["集运商取件","Consolidator pickup"], customer_self_pickup:["客户自提","Customer pickup"],
};
const jobs:Record<string,readonly [string,string]>={
  pick_queued:["待拣货","Awaiting picking"], picking:["拣货中","Picking"], packing:["打包中","Packing"],
  weighed_ready_for_quote:["已称重，待报价","Weighed, awaiting quote"],
  quoted_pending_payment:["报价已签发","Quote issued"], repack_required:["需重新打包","Repacking required"],
  cancelled:["已取消","Cancelled"], superseded:["已被新方案替代","Replaced"],
};
const cartonsStatus:Record<string,readonly [string,string]>={
  draft:["未封箱","Not sealed"], open:["装箱中","Packing carton"], sealed:["已封箱","Sealed"], voided:["已作废","Voided"],
};
const delivery:Record<string,readonly [string,string]>={
  booking_pending:["待登记运单","Awaiting waybill"], booked:["已登记运单","Waybill recorded"],
  awaiting_waybill:["待登记运单","Awaiting waybill"], awaiting_handover:["待仓库交寄","Awaiting warehouse handover"],
  handed_over:["仓库已交寄","Handed over by warehouse"], delivery_exception:["运输异常","Delivery exception"],
  return_received:["退件已回仓","Returned to warehouse"], booking_cancelled:["运单已取消","Waybill cancelled"],
};
const feeKinds:Record<string,readonly [string,string]>={
  domestic_freight:["国内运费","Domestic freight"], seller_return:["退商运费","Seller return freight"],
  packing_handling:["打包与作业费","Packing and handling"], overdue_storage:["逾期仓储费","Overdue storage"],
};
const feeStates:Record<string,readonly [string,string]>={
  pending_confirmation:["待确认","Pending confirmation"], open:["待支付","Awaiting payment"], processing:["处理中","Processing"],
  partially_paid:["部分已付","Partially paid"], paid:["已结清","Settled"], failed:["未支付成功","Payment failed"],
  expired:["已过期","Expired"], voided:["已作废","Voided"], cancelled:["已取消","Cancelled"],
  superseded:["已替代","Replaced"], refunding:["退款中","Refund pending"], partially_refunded:["部分退款","Partially refunded"],
  refunded:["已退款","Refunded"], disputed:["争议处理中","Disputed"],
};


type Copy=(zh:string,en:string)=>string;
const destinationTypes={
  to_forwarder:"freight_forwarder",to_domestic_address:"other_domestic",return_to_seller:"supplier_return",
} as const;
type DispatchRoute=keyof typeof destinationTypes;
const inventoryPath=(page:number)=>"/me/inventory?filter=in_warehouse&page="+page;
const initialDelivery={route:"" as DispatchRoute|"",book:"",snapshot:"",prepaid:false,carrier:"",waybill:"",reference:"",deadline:"",note:""};
type DispatchChoice={id:string;code:string;order:string;page:number;revision:number};
type ShipmentReceipt={id:string;code:string;prepaid:boolean};
type Submission={key:string;body:{item_ids:string[];address_book_id:string;address_snapshot_id:string;exit_channel:DispatchRoute;
  customer_note?:string;prepaid_label_info?:{carrier_code:string;waybill_no:string;return_deadline_at:string;seller_return_ref?:string}}};

// These are only visible prerequisites, never a release decision. The server
// locks the items and verifies warehouse, channel, holds and financial status.
function dispatchBlock(item:Row,l:Copy) {
  if(item.active_batch_id||item.active_disposition||item.instructions?.length)
    return l("已有处置指令或出库批次","Already assigned to a batch or handling request");
  if(item.handling_hold||item.reference_sample?.in_use||item.reference_sample?.state==="pending_safe_storage"||
    (item.reference_sample?.state==="active"&&item.reference_sample.expired!==true))
    return l("实物冻结或确认样保管中","On hold or in reference sample custody");
  if(!item.item_id||!item.code||!item.order_no||!Number.isSafeInteger(item.revision)||!["stored","received"].includes(item.custody_state)||
    item.identity_state!=="identified"||item.inspection_stage!=="inspected"||
    !["report_ready","action_pending","closed"].includes(item.order_state)||
    !Array.isArray(item.allowed_actions)||!item.allowed_actions.includes("request_disposition"))
    return l("待核实身份、质检报告或出库资格","Identity, published report or dispatch eligibility not confirmed");
  return "";
}
function matchesDestination(a:Row,route:DispatchRoute|"") {
  return !!route&&a.status==="active"&&a.address_type===destinationTypes[route]&&a.market_scope==="cn_mainland"&&
    a.domestic_deliverable===true&&!!a.id&&!!a.latest_snapshot_id;
}
// Use the offset at the seller's actual deadline, not today's offset. Reject
// nonexistent wall times and repeated local times instead of guessing one.
function deadlineWithOffset(value:string) {
  if(!/^\d{4}-\d\d-\d\dT\d\d:\d\d$/.test(value))return null;
  const date=new Date(value);
  const two=(v:number)=>String(v).padStart(2,"0");
  const wall=(d:Date)=>`${d.getFullYear()}-${two(d.getMonth()+1)}-${two(d.getDate())}T${two(d.getHours())}:${two(d.getMinutes())}`;
  if(!Number.isFinite(date.getTime())||wall(date)!==value)return null;
  const tomorrow=new Date(date);
  tomorrow.setDate(date.getDate()+1);
  const overlap=tomorrow.getTimezoneOffset()-date.getTimezoneOffset();
  if(overlap>0&&wall(new Date(date.getTime()+overlap*60000))===value)return null;
  const offset=-date.getTimezoneOffset(),minutes=Math.abs(offset);
  return `${value}:00${offset<0?"-":"+"}${two(Math.floor(minutes/60))}:${two(minutes%60)}`;
}

function buildSubmission(key:string,items:DispatchChoice[],draft:typeof initialDelivery,l:Copy):Submission {
  const {route,book,snapshot,prepaid}=draft;
  if(!route||!book||!snapshot||!items.length||items.length>100||new Set(items.map(i=>i.id)).size!==items.length)
    throw new Error(l("请核对实物、寄送方式和地址。","Check the items, shipping method and address."));
  const body:Submission["body"]={item_ids:items.map(i=>i.id),exit_channel:route,address_book_id:book,address_snapshot_id:snapshot};
  const notes:string[]=[];
  if(route==="return_to_seller") {
    const carrier=draft.carrier.trim(),waybill=draft.waybill.trim(),ref=draft.reference.trim();
    const deadline=deadlineWithOffset(draft.deadline);
    if((draft.deadline||prepaid)&&!deadline)
      throw new Error(l("请填写卖家确认的、在本地时区唯一有效的截止时间。","Enter the seller's confirmed deadline as an unambiguous local time."));
    if(deadline&&Date.parse(deadline)<=Date.now())
      throw new Error(l("退货截止时间已过，请先向卖家确认延期。","The return deadline has passed. Ask the seller for an extension first."));
    if(prepaid) {
      if(!carrier||waybill.length<3||!deadline)
        throw new Error(l("请填写预付面单的承运商代码、运单号和退货截止时间。","Enter the prepaid carrier code, waybill number and return deadline."));
      body.prepaid_label_info={carrier_code:carrier,waybill_no:waybill,return_deadline_at:deadline,...(ref?{seller_return_ref:ref}:{})};
    } else {
      // Ordinary returns have no prepaid label. Keep explicit instructions in
      // the supported customer note, not a synthetic waybill or verified flag.
      if(ref)notes.push("退货编号 / Return reference: "+ref);
      if(carrier)notes.push("指定承运商 / Carrier: "+carrier);
      if(deadline)notes.push("退货截止 / Deadline: "+deadline);
    }
  }
  if(draft.note.trim())notes.push(draft.note.trim());
  const note=notes.join("\n");
  if(note.length>600)throw new Error(l("退货说明与备注合计不能超过 600 个字符，请缩短后重试。","Return details and notes must fit within 600 characters. Shorten the note and try again."));
  if(note)body.customer_note=note;
  return {key,body};
}
function shipmentRequestError(error:unknown,locale:"zh-CN"|"en-US",l:Copy) {
  const fallback=l("无法提交申请，请核对实物及地址后重试。","Check the items and address, then retry the request.");
  if(!(error instanceof RequestError))return fallback;
  switch(error.code) {
    case "RETURN_DEADLINE_EXPIRED":return l("退货截止时间已过，请先向卖家确认延期。","The return deadline has passed. Ask the seller for an extension first.");
    case "NOT_FOUND":case "INVALID_STATE":return l("实物或地址已失效，请刷新并重新选择。","An item or address is no longer available. Refresh and select again.");
    case "INVALID_REQUEST":return l("请确认所有实物在同一仓库，并核对地址及退货资料。","Check that all items are in the same warehouse and verify the address and return details.");
    case "IDEMPOTENCY_CONFLICT":return l("该请求与前次提交不一致，请先核对发运进度。","The request differs from a previous submission. Review shipments before proceeding.");
    default:return localizeErrorCode(error.code,locale,error.status===401||error.status===403
      ?l("请核对登录状态和出库权限。","Check your sign-in and shipment permissions."):fallback);
  }
}

function ShipmentRequest({accepted}:{accepted:(receipt:ShipmentReceipt)=>void}) {
  const {locale}=useLocale();
  const l:Copy=(zh,en)=>locale==="zh-CN"?zh:en;
  const [page,setPage]=useState(1);
  const [chosen,setChosen]=useState<DispatchChoice[]>([]);
  const [draft,setDraft]=useState(initialDelivery);
  const [confirmed,setConfirmed]=useState(false);
  const [edit,setEdit]=useState(0);
  const [busy,setBusy]=useState(false);
  const [unresolved,setUnresolved]=useState<Submission|null>(null);
  const inventory=useLoad(inventoryPath(page));
  const addresses=useLoad("/me/addresses");
  const seller=draft.route==="return_to_seller";
  const carriers=useLoad(seller?"/carriers":null);
  const items:Row[]=inventory.error||inventory.denied?[]:inventory.data?.rows??[];
  const books:Row[]=addresses.error||addresses.denied?[]:addresses.data?.items??[];
  const addressesForRoute=books.filter(a=>matchesDestination(a,draft.route));
  const destination=addressesForRoute.find(a=>a.id===draft.book&&a.latest_snapshot_id===draft.snapshot);
  const failed=!!(inventory.error||addresses.error||inventory.denied||addresses.denied);
  const loading=inventory.refreshing||addresses.refreshing;
  const frozen=!!unresolved||busy;
  function change(update:Partial<typeof initialDelivery>={}) {
    setDraft(old=>({...old,...update}));
    setConfirmed(false);
    setEdit(i=>i+1);
  }
  function remove(id:string) {
    setChosen(old=>old.filter(i=>i.id!==id));
    change();
  }
  function refresh() {
    inventory.reload();addresses.reload();setConfirmed(false);
  }
  async function submit(key?:string) {
    if(!key)return;
    setBusy(true);
    try {
      let submission=unresolved;
      if(!submission) {
        if(!confirmed||failed||loading||!destination)
          throw new Error(l("请先核对并确认实物和地址。","Check the items and address, then confirm."));
        submission=buildSubmission(key,chosen,draft,l);
        // Check the exact snapshot and each selected page again. Do not
        // silently drop a moved item, or replace its destination with a newer one.
        let freshBooks:Row[],freshItems:Row[];
        try {
          freshBooks=(await request("/me/addresses")).items;
          const pages=[...new Set(chosen.map(c=>c.page))];
          freshItems=[];
          for(const n of pages)freshItems.push(...(await request(inventoryPath(n))).rows);
        } catch {
          throw new Error(l("未能复核库存或地址，尚未提交。请刷新后重试。","Could not recheck inventory or addresses. Nothing submitted. Refresh and retry."));
        }
        if(!freshBooks?.some(a=>matchesDestination(a,draft.route)&&a.id===draft.book&&a.latest_snapshot_id===draft.snapshot)) {
          addresses.reload();setConfirmed(false);
          throw new Error(l("地址已变更或停用，尚未提交。请重新选择当前地址。","The address changed or is inactive. Nothing submitted. Select the current address."));
        }
        if(!chosen.every(i=>freshItems.some(r=>r.item_id===i.id&&r.code===i.code&&r.order_no===i.order&&
          r.revision===i.revision&&!dispatchBlock(r,l)))) {
          inventory.reload();setConfirmed(false);
          throw new Error(l("库存或出库资格有变化，尚未提交。请移除并重新选择相关实物。","Inventory or eligibility changed. Nothing submitted. Remove and reselect the affected items."));
        }
      }
      const {body,key:requestKey}=submission;
      let result:Row;
      try {
        result=await request("/me/dispatch/consolidate","POST",body,requestKey);
        if(!result?.job?.id||!result.job.job_code||!result.dispatch_batch_id||result.job.exit_channel!==body.exit_channel||
          result.job.address_snapshot_id!==body.address_snapshot_id||!Array.isArray(result.pick_list)||
          result.pick_list.length!==body.item_ids.length||!body.item_ids.every(id=>result.pick_list.some((p:Row)=>p.item_id===id)))
          throw new Error("Incomplete receipt");
      } catch(error) {
        if(error instanceof RequestError&&error.status!==undefined&&error.status<500) {
          setUnresolved(null);
          throw new Error(shipmentRequestError(error,locale,l));
        }
        // A lost response is not a rejection. Keep the exact input and key;
        // a deliberate retry replays this request rather than creating another.
        setUnresolved(submission);
        throw new Error(l("未能确认结果。请先查看进度，或使用原申请重试。","Result unconfirmed. Check progress or retry the original request."));
      }
      setUnresolved(null);setChosen([]);setDraft(initialDelivery);setConfirmed(false);
      setPage(1);inventory.reload();addresses.reload();
      accepted({id:result.job.id,code:result.job.job_code,prepaid:!!body.prepaid_label_info});
    } finally {setBusy(false);}
  }

  return <Panel title={l("提交出库 / 合箱","Request shipment or consolidation")}
    subtitle={l("请选择同一仓库、已出正式报告的实物。可跨订单寄往一个地址。渠道、实物锁定与费用由仓库系统复核。",
      "Choose inspected items with published reports from one warehouse. Items across orders may share a destination. The warehouse checks the channel, holds and charges.")}>
    <form className="form" onSubmit={e=>e.preventDefault()}>
      <fieldset disabled={frozen} style={{border:0,padding:0,margin:0,minWidth:0}}>
        <div className={styles.columns}>
          <section>
            <div className="row"><h3>{l("1. 选择在库实物","1. Select warehouse items")}</h3>
              <button className="button sm" type="button" onClick={refresh} disabled={loading}>{l("刷新库存和地址","Refresh items and addresses")}</button></div>
            {inventory.error||inventory.denied?<ErrorBlock error={l("无法读取库存，请刷新后重试。","Could not load inventory. Refresh and try again.")}/>:
              inventory.refreshing?<p role="status">{l("正在读取库存…","Loading inventory…")}</p>:
              !items.length?<p>{l("本页没有在库实物。","No warehouse items on this page.")}</p>:
              <ul className={styles.list}>{items.map(row=>{
                const selected=chosen.some(i=>i.id===row.item_id);
                const block=dispatchBlock(row,l);
                return <li key={row.item_id} className={styles.line}>
                  <label className="check">
                    <input type="checkbox" name="item_ids" value={row.item_id} checked={selected}
                      disabled={!selected&&(!!block||chosen.length>=100)} onChange={e=>{
                        if(!e.target.checked)return remove(row.item_id);
                        if(block||selected||chosen.length>=100)return;
                        setChosen(prev=>[...prev,{id:row.item_id,code:row.code,order:row.order_no,page,revision:row.revision}]);change();
                      }}/>
                    <span><strong>{row.code}</strong> · {row.order_no??l("未关联订单","No order")}</span>
                  </label>
                  {(row.sku_code||row.product_name)&&<small>{[row.sku_code,row.product_name].filter(Boolean).join(" · ")}</small>}
                  {block&&<small className="muted">{block}</small>}
                </li>;
              })}</ul>}
            {!inventory.denied&&!inventory.error&&(page>1||inventory.data?.has_more)&&<nav className="actions" aria-label={l("在库实物分页","Warehouse item pages")}>
              <button type="button" className="button sm" disabled={page<=1||loading} onClick={()=>setPage(page-1)}>{l("上一页","Previous page")}</button>
              <span>{l(`第 ${page} 页`,`Page ${page}`)}</span>
              <button type="button" className="button sm" disabled={!inventory.data?.has_more||loading||!!inventory.error} onClick={()=>setPage(page+1)}>{l("下一页","Next page")}</button>
            </nav>}
          </section>
          <section className="stack">
            <h3>{l("2. 选择寄送方式和地址","2. Choose shipping and address")}</h3>
            <label>{l("寄送方式","Shipping method")}
              <select name="exit_channel" value={draft.route} onChange={e=>change({...initialDelivery,route:e.target.value as DispatchRoute|"",note:draft.note})}>
                <option value="">{l("请选择寄送方式","Select a method")}</option>
                {Object.keys(destinationTypes).map(k=><option key={k} value={k}>{l(...channels[k])}</option>)}
              </select>
            </label>
            {addresses.error||addresses.denied?<ErrorBlock error={l("无法读取地址簿，请刷新后重试。","Could not load addresses. Refresh and try again.")}/>:
              addresses.refreshing?<p role="status">{l("正在读取地址簿…","Loading addresses…")}</p>:
              draft.route&&<><label>{seller?l("商家退货地址","Seller return address"):l("收件地址","Destination")}
                <select name="address_book_id" value={destination?.id??""} onChange={e=>{
                  const selected=addressesForRoute.find(a=>a.id===e.target.value);
                  change({book:selected?.id??"",snapshot:selected?.latest_snapshot_id??""});
                }}>
                  <option value="">{l("请选择已确认的中国大陆地址","Select a confirmed mainland China address")}</option>
                  {addressesForRoute.map(a=><option key={a.id} value={a.id}>{a.nickname} · {a.recipient_name} · {a.address_summary}</option>)}
                </select>
              </label>
              {destination?<p className="small">{destination.recipient_name} · {destination.phone_masked} · {destination.address_summary}</p>:
                !addressesForRoute.length&&<p>{l("没有可用的同类型大陆地址，请先在地址簿添加并确认。","Add and confirm a matching mainland China address in your address book.")}</p>}</>}
            <Link href="/addresses">{l("管理地址簿","Manage addresses")}</Link>

            {seller&&<>
              <p className="small">{l("请先与卖家确认退货和退款条件，仓库只负责寄回实物。","Arrange returns and refunds with the seller. The warehouse only ships the items back.")}</p>
              <label>{l("退货申请或卖家订单号","Return reference or seller order number")}
                <input name="seller_return_ref" maxLength={120} value={draft.reference} onChange={e=>change({reference:e.target.value})}/></label>
              <label className="check"><input type="checkbox" name="seller_prepaid" checked={draft.prepaid}
                onChange={e=>change({prepaid:e.target.checked,waybill:""})}/>
                {l("卖家已提供预付面单","Seller supplied a prepaid label")}</label>
              <label>{l("指定承运商代码","Requested carrier code")}
                <input name="carrier_code" list="shipment-carriers" maxLength={40} required={draft.prepaid}
                  value={draft.carrier} onChange={e=>change({carrier:e.target.value})}/></label>
              <datalist id="shipment-carriers">{(carriers.data?.carriers??[]).map((c:Row)=>
                <option key={c.code} value={c.code}>{c.labels?.[locale]??l(c.name_zh,c.name_en)??c.code}</option>)}</datalist>
              {draft.prepaid&&<>
                <label>{l("预付面单运单号","Prepaid waybill number")}
                  <input name="waybill_no" minLength={3} maxLength={80} required value={draft.waybill} onChange={e=>change({waybill:e.target.value})}/></label>
                <p className="small">{l("须填写面单承运商、运单号和卖家截止时间。面单须经仓库核验，不代表已免除其他费用。",
                  "Carrier, waybill and seller deadline are required. The warehouse verifies the label; other charges may still apply.")}</p>
              </>}
              <label>{l("退货截止时间（浏览器本地时区）","Return deadline (browser local time)")}
                <input type="datetime-local" name="return_deadline_at" required={draft.prepaid} value={draft.deadline}
                  onChange={e=>change({deadline:e.target.value})}/></label>
              {draft.deadline&&<small>{deadlineWithOffset(draft.deadline)??l("请核对本地时间。","Check the local time.")}</small>}
              {!draft.prepaid&&<small className="muted">{l("退货编号、指定承运商和截止时间会随备注交给仓库，不代表自动预约或保证按期交寄。",
                "Return details go to the warehouse as instructions. They do not schedule or guarantee handover by the deadline.")}</small>}
            </>}
            <label>{l("商品要求和客户备注（选填）","Item instructions and customer note (optional)")}
              <textarea name="customer_note" maxLength={600} value={draft.note} onChange={e=>change({note:e.target.value})}/></label>
            <h3>{l("3. 确认申请","3. Confirm the request")}</h3>
            <strong>{l(`已选 ${chosen.length} / 100 件`,`Selected ${chosen.length} / 100 items`)}</strong>
            {chosen.length>0&&<div className="actions">{chosen.map(item=><button type="button" className="button sm"
              key={item.id} onClick={()=>remove(item.id)} aria-label={l("移除 ","Remove ")+item.code}>{item.code} ×</button>)}</div>}
            <label className="check"><input type="checkbox" name="dispatch_confirmed" checked={confirmed}
              disabled={!chosen.length||!destination||failed||loading} onChange={e=>setConfirmed(e.target.checked)}/>
              {l("我已核对所选实物、寄送方式和收件地址，授权仓库拣货打包并报价。","I checked the items, method and address and authorize picking, packing and a quote.")}</label>
          </section>
        </div>
      </fieldset>
      {unresolved&&<p className="notice warning">{l("提交结果待确认。重试将原样提交同一申请，可能首次生效，请勿另建重复申请。",
        "The result is unknown. Retrying the same request may apply it for the first time. Do not create a duplicate.")}</p>}
      <div className="actions">
        <Action primary idempotent key={edit} disabled={busy||(!unresolved&&(!confirmed||failed||loading||!chosen.length||!destination))}
          run={submit}>{unresolved?l("重试原申请","Retry original request"):l("提交出库申请","Submit shipment request")}</Action>
      </div>
    </form>
  </Panel>;
}

export function CustomerShipmentsDesk() {
  const { locale }=useLocale();
  const stamp=useWorkspaceStamp();
  const l=(zh:string,en:string)=>locale==="zh-CN"?zh:en;
  const state=(map:Record<string,readonly [string,string]>,status:unknown)=>{
    const key=typeof status==="string"&&Object.hasOwn(map,status)?status:"";
    return key?l(...map[key]):l("状态待确认","Status not confirmed");
  };
  const money=(cents:unknown,currency:unknown)=>{
    if(typeof cents!=="number"||!Number.isSafeInteger(cents)) return "—";
    return new Intl.NumberFormat(locale,{style:"currency",currency:currency==="CNY"?"CNY":"USD"}).format(cents/100);
  };
  const positive=(v:unknown)=>v!==null&&v!==undefined&&Number.isFinite(Number(v))&&Number(v)>0;
  const { data,error,reload,refreshing,denied }=useLoad("/me/outbound-shipments");
  const [receipt,setReceipt]=useState<ShipmentReceipt|null>(null);
  const rows:Row[]=error||denied||refreshing?[]:data?.items??[];

  return <div className="stack">
    <div className="page-head row">
      <div>
        <h1>{l("发运与合箱进度","Shipments and consolidation")}</h1>
        <p className="muted">{l("查看封箱、称重、签发报价和每箱实际交寄。运单登记和仓库实际交寄是两件事。",
          "Follow packing, weighing, quotes and each carton's handover. A recorded waybill does not mean the warehouse has handed over the parcel.")}</p>
      </div>
      <div className="head-actions"><button type="button" className="button sm" onClick={reload}>{l("刷新","Refresh")}</button></div>
    </div>
    {!denied&&<ShipmentRequest accepted={result=>{setReceipt(result);reload();}}/>}
    {!denied&&receipt&&<div className="notice success" role="status">
      <strong>{l("出库申请已受理","Shipment request accepted")} · {receipt.code}</strong>
      <p>{l("受理不代表已报价、付款或交寄。请查看下方进度。","Acceptance is not a quote, payment or handover. See current progress below.")}</p>
      {receipt.prepaid&&<p>{l("卖家预付面单须由仓库核验。","The warehouse must verify the prepaid label.")}</p>}
      {!refreshing&&!rows.some(e=>e.job.id===receipt.id)&&<p>{l("列表尚未核对到本次申请。请刷新进度，不要重复提交。","This request is not yet confirmed in the list. Refresh progress, do not resubmit.")}</p>}
    </div>}
    {(error||denied)&&<ErrorBlock error={l("未能加载发运进度，请刷新重试。","Unable to load shipment progress. Refresh and retry.")}/>}
    {refreshing&&<p role="status">{l("正在读取发运进度…","Loading shipment progress…")}</p>}
    {data&&!denied&&!error&&!refreshing&&!receipt&&!rows.length&&<Panel title={l("暂无发运申请","No shipment requests yet")}>
      <p>{l("请使用上方表单提交申请。","Use the form above to request a shipment.")}</p>
      <Link className="button sm" href="/items">{l("查看在库实物和历史批次","View warehouse items and previous batches")}</Link>
    </Panel>}
    {rows.map((entry:Row)=>{
      const cartons:Row[]=(entry.cartons??[]).filter((c:Row)=>c.status!=="voided");
      const dispatches:Row[]=entry.dispatches??[];
      const returns:Row[]=entry.return_receipts??[];
      const fees:Row[]=entry.receivables??[];
      const hasOpenFees=fees.some((r:Row)=>["pending_confirmation","open","processing","partially_paid","failed"].includes(r.state));
      const handed=cartons.filter(c=>dispatches.some(d=>d.carton_id===c.id&&Boolean(d.handed_over_at))).length;
      const quote=entry.active_quote;
      const sourceOrders:string[]=Array.isArray(entry.job.order_public_numbers)?entry.job.order_public_numbers:[];
      return <Panel key={entry.job.id} title={entry.job.job_code}
        subtitle={`${state(channels,entry.job.exit_channel)} · ${l("实物","Items")} ${entry.item_count??0}`}
        badge={<Tag tone={cartons.length>0&&handed===cartons.length?"green":"blue"}>
          {cartons.length>0&&handed===cartons.length?l("本批已全部交寄","All cartons handed over"):state(jobs,entry.job.status)}
        </Tag>}>
        {sourceOrders.length>0&&<div className="actions" aria-label={l("关联原委托","Source orders")}>
          <span>{l("关联原委托","Source orders")}</span>
          {sourceOrders.map(number=><Link className="button sm" key={number} href={`/orders/${number}`}>{number}</Link>)}
        </div>}
        <div className={styles.columns}>
          <section aria-label={l("箱件进度","Carton progress")}>
            <h3>{l("箱件进度","Carton progress")}</h3>
            <p>{l("已交寄","Handed over")} <strong>{handed}/{cartons.length}</strong></p>
            {!cartons.length?<p className="muted">{l("还未装箱，尺寸和重量将在实测后显示。","Packing has not started. Measurements will appear once recorded.")}</p>:
              <ul className={styles.list}>{cartons.map(c=>{
                const d=dispatches.find(x=>x.carton_id===c.id);
                const hasSize=[c.length_cm,c.width_cm,c.height_cm].every(positive);
                return <li key={c.id} className={styles.line}>
                  <strong>{c.carton_no}</strong><small>{d?state(delivery,d.dispatch_state):state(cartonsStatus,c.status)}</small>
                  {(positive(c.actual_weight_g)||hasSize)&&<span>
                    {positive(c.actual_weight_g)?`${c.actual_weight_g} g`:"—"}{hasSize?` · ${c.length_cm} × ${c.width_cm} × ${c.height_cm} cm`:""}
                  </span>}
                  {d?.tracking_norm&&<span>{l("运单","Waybill")} · <strong>{d.tracking_norm}</strong></span>}
                  {d?.shipment_id&&<Link href={`/shipments/${d.shipment_id}`}>{l("查看运输与退件","View tracking and returns")}</Link>}
                </li>;
              })}</ul>}
            {returns.length>0&&<p>{l("仓库已登记退件","Warehouse returns recorded")}: {returns.length}</p>}
          </section>
          <section aria-label={l("报价与应收","Quote and receivables")}>
            <h3>{l("报价与应收","Quote and receivables")}</h3>
            {quote?<p>{l("正式报价","Formal quote")} v{quote.revision} · {money(quote.amount_cents,"USD")}
              {quote.expires_at&&<small> · {l("有效至","Expires")} {stamp(quote.expires_at)}</small>}
            </p>:<p className="muted">{l("正在等待正式报价。","Awaiting a formal quote.")}</p>}
            {fees.length>0&&<ul className={styles.list}>{fees.map(r=><li key={r.id} className={styles.line}>
              <strong>{state(feeKinds,r.purpose)}</strong><span>{money(r.amount_cents,r.currency)} · {state(feeStates,r.state)}</span>
            </li>)}</ul>}
            {hasOpenFees&&<Link className="button sm" href="/account/billing">{l("查看账单和付款方式","View billing and payment options")}</Link>}
            <small className="muted">{l("创建于","Created")} {stamp(entry.job.created_at)}</small>
          </section>
        </div>
      </Panel>;
    })}
  </div>;
}
