"use client";

import {useEffect,useState} from "react";
import {isPickupMethod} from "./customer-delivery-options";
import {deadlineWithOffset} from "./seller-return-inputs";
import {Action,Form,request,useLoad,useWorkspaceStamp,type Row} from "./ui";
import {useLocale} from "./locale-context";

type Copy=(zh:string,en:string)=>string;
function useCopy():Copy {
  const {locale}=useLocale();
  return (zh,en)=>locale==="zh-CN"?zh:en;
}
export const emptyAppointment={name:"",phone:"",courier:"",forwarder:"",from:"",until:"",arranged:false};
type Draft=typeof emptyAppointment;
export function buildAppointment(method:string,draft:Draft,l:Copy) {
  const starts_at=deadlineWithOffset(draft.from),expires_at=deadlineWithOffset(draft.until);
  if(!starts_at || !expires_at || Date.parse(expires_at)<=Math.max(Date.parse(starts_at),Date.now()))
    throw new Error(l("请按本地时区填写有效的预约起止时间，结束时间须晚于现在。",
      "Enter an unambiguous pickup window in your local time zone, ending in the future."));
  const person_name=draft.name.trim(),phone=draft.phone.trim();
  if(!isPickupMethod(method) || !person_name || !/^\+?\d{6,20}$/.test(phone) || !draft.arranged ||
    (method==="customer_courier_pickup"&&!draft.courier) || (method==="forwarder_pickup"&&!draft.forwarder.trim()))
    throw new Error(l("请核对实际取件人、联系电话、取件方式及费用确认。",
      "Check the collector, phone number, pickup method and fee confirmation."));
  return {person_name,phone,starts_at,expires_at,customer_arranged:true,
    ...(method==="customer_courier_pickup"?{carrier_code:draft.courier}:{}),
    ...(method==="forwarder_pickup"?{forwarder_name:draft.forwarder.trim()}:{})};
}
export function AppointmentFields({method,draft,change,courier}:{method:string;draft:Draft;
  change:(next:Partial<Draft>)=>void;courier?:string}) {
  const l=useCopy();
  const carriers=useLoad(method==="customer_courier_pickup"&&!courier?"/carriers":null);
  return <fieldset className="stack">
    <legend>{l("预约授权取件","Authorize a pickup")}</legend>
    {method==="customer_courier_pickup"&&<label>{l("您已安排的快递公司","Courier you arranged")}
      {courier?<strong>{courier}</strong>:<select required name="pickup_carrier" value={draft.courier}
        onChange={e=>change({courier:e.target.value})}>
        <option value="">{l("请选择快递公司","Select a courier")}</option>
        {(carriers.data?.carriers??[]).map((c:Row)=><option value={c.code} key={c.code}>
          {l(c.labels?.["zh-CN"]??c.name_zh,c.labels?.["en-US"]??c.name_en)??c.code} · {c.code}
        </option>)}
      </select>}
      {(carriers.error||carriers.denied)&&<small>{l("无法核实承运商，请刷新后重试。","Could not verify carriers. Refresh and try again.")}</small>}
    </label>}
    {method==="forwarder_pickup"&&<label>{l("集运商全称","Consolidator name")}
      <input required name="pickup_forwarder" maxLength={100} value={draft.forwarder} onChange={e=>change({forwarder:e.target.value})}/></label>}
    <label>{l("实际到仓取件人姓名","Collector’s full name")}
      <input required name="pickup_person" autoComplete="off" maxLength={80} value={draft.name} onChange={e=>change({name:e.target.value})}/></label>
    <label>{l("取件人电话（含区号，只填数字或前缀 +）","Collector’s phone (digits and optional +)")}
      <input required name="pickup_contact" autoComplete="off" type="tel" maxLength={21} value={draft.phone}
        onChange={e=>change({phone:e.target.value})}/></label>
    <label>{l("预约开始（您的本地时间）","Pickup starts (your local time)")}
      <input type="datetime-local" required name="pickup_start" value={draft.from} onChange={e=>change({from:e.target.value})}/></label>
    <label>{l("授权截止（您的本地时间）","Authorization expires (your local time)")}
      <input type="datetime-local" required name="pickup_end" value={draft.until} onChange={e=>change({until:e.target.value})}/></label>
    <label className="check"><input type="checkbox" required name="customer_arranged" checked={draft.arranged}
      onChange={e=>change({arranged:e.target.checked})}/>
      {l("由我安排取件并承担外部运费。仓库按公示标准另计包材、操作及适用的仓储费用。",
        "I arrange collection and cover external transport. Published packing, handling and applicable storage charges still apply.")}</label>
    <small>{l("预约不会代叫快递。仓库封箱报价后，请逐箱生成授权码，只交给指定取件人。无需提交证件照片。",
      "This does not book a courier. After packing and quotation, issue a code per carton only to the designated collector. No ID photos needed.")}</small>
  </fieldset>;
}

function useExpired(until:string) {
  const end=Date.parse(until);
  const [expired,set]=useState(()=>!(end>Date.now()));
  useEffect(()=>{
    let timer:number;
    function check(){
      const left=end-Date.now();
      if(!(left>0))set(true);
      else timer=window.setTimeout(check,Math.min(left,2_147_000_000));
    }
    check();
    return ()=>window.clearTimeout(timer);
  },[end]);
  return expired;
}
export function CartonPass({jobId,booking,cartonId,reload}:{jobId:string;booking:Row;cartonId:string;reload:()=>void}) {
  const l=useCopy(),expired=useExpired(booking.expires_at);
  const pass:Row|undefined=booking.passes?.find((p:Row)=>p.carton_id===cartonId);
  const [code,display]=useState("");
  const base="/me/dispatch/jobs/"+jobId;
  useEffect(()=>{
    const hide=()=>display("");
    window.addEventListener("blur",hide);
    document.addEventListener("visibilitychange",hide);
    return ()=>{window.removeEventListener("blur",hide);document.removeEventListener("visibilitychange",hide);};
  },[]);
  async function change(action:"issue"|"revoke",key?:string){
    display("");
    await request(base+"/pickup","POST",{action,appointment_id:booking.appointment_id,
      carton_id:cartonId,previous_pass_id:pass?.id??null},key);
    reload();
  }
  if(expired)return <small>{l("取件授权已过期，请改约。","Pickup authorization expired. Reschedule to continue.")}</small>;
  return <div className="stack">
    {pass?.action==="issue"&&<>
      {code?<><output style={{overflowWrap:"anywhere"}}>{code}</output>
        <button className="button sm" type="button" onClick={()=>display("")}>{l("隐藏授权码","Hide code")}</button></>:
        <Action sm run={async()=>{
          const result=await request(base+"/pickup-passes/"+pass.id);
          if(result.code && Date.parse(result.expires_at)>Date.now())display(result.code);
        }}>{l("查看本箱授权码","Show this carton’s code")}</Action>}
      <Action sm idempotent run={key=>change("revoke",key)}>{l("撤销本箱取件授权","Revoke this carton’s pass")}</Action>
    </>}
    <Action sm idempotent run={key=>change("issue",key)}>
      {pass?.action==="issue"?l("换码并作废旧码","Replace and invalidate old code"):l("生成本箱一次性授权码","Issue one-time code for this carton")}
    </Action>
  </div>;
}

export function BookingPanel({entry,reload}:{entry:Row;reload:()=>void}) {
  const l=useCopy(),stamp=useWorkspaceStamp();
  const booking:Row=entry.pickup,job:Row=entry.job;
  const expired=useExpired(booking.expires_at);
  const [draft,update]=useState({...emptyAppointment,courier:booking.carrier_code??""});
  return <section className="stack">
    <strong>{expired?l("取件预约已过期","Pickup appointment expired"):l("取件授权时段","Pickup window")}</strong>
    <p>{stamp(booking.starts_at)} – {stamp(booking.expires_at)}{booking.carrier_code?" · "+booking.carrier_code:""}</p>
    <p>{l("每箱一码，只可交给指定取件人。已签收的箱件不能撤销。","Share each carton’s code only with the named collector. Completed handovers cannot be revoked.")}</p>
    <details><summary>{l("改约或更换取件人","Reschedule or change collector")}</summary>
      <Form idempotent label={l("更新预约并作废全部未使用的授权码","Update booking and invalidate all unused codes")}
        run={async(_f,key)=>{
          const pickup_appointment=buildAppointment(booking.channel,draft,l);
          await request("/me/dispatch/jobs/"+job.id+"/pickup","POST",
            {action:"renew",appointment_id:booking.appointment_id,pickup_appointment},key);
          reload();
        }}>
        <AppointmentFields method={booking.channel} draft={draft} courier={booking.carrier_code} change={v=>update(old=>({...old,...v}))}/>
      </Form>
    </details>
  </section>;
}

export function CancelBooking({entry,cancelled}:{entry:Row;cancelled:(r:Row)=>void}) {
  const l=useCopy(),booking=entry.pickup??entry.legacy_pickup;
  const held=entry.receivables?.some((r:Row)=>["processing","partially_paid","disputed","refunding","refunded","partially_refunded"].includes(r.state));
  if(held)return <p>{l("账务处理或争议尚未结束，请先撤销未用码并联系支持。","Payment or dispute review is pending. Revoke unused codes and contact support.")}</p>;
  return <details><summary>{l("取消所有尚未签收的箱件","Cancel all uncollected items")}</summary>
    <p>{l("已签收部分不变。已付款项转人工核对，不会自动退款。外部预约请自行取消。",
      "Signed handovers stand. Paid charges go to manual review, not automatic refund. Cancel external arrangements separately.")}</p>
    <Form idempotent label={l("确认取消未取件部分","Confirm cancellation of uncollected items")}
      run={async(f,key)=>{
        const result=await request("/dispatch-batches/"+entry.job.dispatch_batch_id+"/amend","POST",{revision:booking.batch_revision,
          reason:String(f.get("reason")??"").trim(),remove_item_ids:booking.item_ids},key);
        cancelled(result);
      }}>
      <label>{l("取消原因","Cancellation reason")}<input required name="reason" minLength={2} maxLength={600}/></label>
    </Form>
  </details>;
}
