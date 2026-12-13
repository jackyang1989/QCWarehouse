"use client";

import {useId} from "react";
import {useLocale} from "./locale-context";
import {useLoad,type Row} from "./ui";

export const initialSellerReturn={prepaid:false,carrier:"",waybill:"",reference:"",deadline:"",note:""};
type SellerReturn=typeof initialSellerReturn;
type Copy=(zh:string,en:string)=>string;

// Use the offset at the seller's actual deadline, not today's offset. Reject
// nonexistent wall times and repeated local times instead of guessing one.
export function deadlineWithOffset(value:string) {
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

export function deliveryNotes(draft:SellerReturn,seller:boolean,l:Copy) {
  const {prepaid}=draft;
  const body:{customer_note?:string;prepaid_label_info?:{carrier_code:string;waybill_no:string;return_deadline_at:string;seller_return_ref?:string}}={};
  const notes:string[]=[];
  if(seller) {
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
  return body;
}

export function SellerReturnInputs({draft,change}:{draft:SellerReturn;change:(input:Partial<SellerReturn>)=>void}) {
  const {locale}=useLocale();
  const l:Copy=(zh,en)=>locale==="zh-CN"?zh:en;
  const listId=useId();
  const carriers=useLoad("/carriers");
  return <>
    <p className="small">{l("请先与卖家确认退货和退款条件，仓库只负责寄回实物。","Arrange returns and refunds with the seller. The warehouse only ships the items back.")}</p>
    <label>{l("退货申请或卖家订单号","Return reference or seller order number")}
      <input name="seller_return_ref" maxLength={120} value={draft.reference} onChange={e=>change({reference:e.target.value})}/></label>
    <label className="check"><input type="checkbox" name="seller_prepaid" checked={draft.prepaid}
      onChange={e=>change({prepaid:e.target.checked,waybill:""})}/>
      {l("卖家已提供预付面单","Seller supplied a prepaid label")}</label>
    <label>{l("指定承运商代码","Requested carrier code")}
      <input name="carrier_code" list={listId} maxLength={40} required={draft.prepaid}
        value={draft.carrier} onChange={e=>change({carrier:e.target.value})}/></label>
    <datalist id={listId}>{(carriers.data?.carriers??[]).map((c:Row)=>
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
  </>;
}
