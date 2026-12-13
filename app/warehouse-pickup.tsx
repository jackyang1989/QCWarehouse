"use client";

import {useState} from "react";
import {Form,request,stamp,text,upload,useLoad,type Row} from "./ui";
import {useLocale} from "./locale-context";
import {isPickupMethod,pickupMethods} from "./customer-delivery-options";

type Copy=(zh:string,en:string)=>string;
function useCopy():Copy {
  const {locale}=useLocale();
  return (zh,en)=>locale==="zh-CN"?zh:en;
}
const labels={
  customer_self_pickup:["客户或授权人员自提","Customer or authorized collector"],
  forwarder_pickup:["集运商上门取件","Consolidator pickup"],
  customer_courier_pickup:["客户安排快递取件","Customer-arranged courier"],
} as const;

export function pickupEvidence(f:FormData,method:string) {
  if(!isPickupMethod(method))throw new Error("Unknown pickup method");
  return {external_channel:"authorized_pickup",pickup_person_name:text(f,"pickupName"),
    pickup_authorization_code:text(f,"pickupCode"),pickup_phone_last4:text(f,"pickupLast4"),
    counted_items:Number(text(f,"pickupCount")),scanned_item_codes:text(f,"pickupScans").split(/[\s,，]+/).filter(Boolean),
    identity_checked:f.has("pickupIdentity"),signature_confirmed:f.has("pickupSigned"),
    ...(method==="forwarder_pickup"?{pickup_forwarder_name:text(f,"pickupCompany")} : {}),
    ...(method==="customer_courier_pickup"?{carrier_code:text(f,"pickupCarrier"),tracking_no:text(f,"pickupTracking"),
      phone:text(f,"pickupPhone")||undefined}:{})};
}
// Memory only. A lost HTTP response must retry exactly the same media ID
// rather than signing the same carton twice or saving personal data offline.
export function useSignatureUpload(){
  const [attempts]=useState(()=>new Map<string,Promise<string>>());
  return async(job:string,carton:string,f:FormData,method:string,key:string|undefined,code:string)=>{
    const verification={...pickupEvidence(f,method),scanned_carton_code:code};
    const k=job+":"+carton+":"+key;
    if(!attempts.has(k)){
      const path="/staff/packing/jobs/"+encodeURIComponent(job)+"/cartons/"+encodeURIComponent(carton)+"/pickup-evidence";
      const image=upload(f.get("signed"),"dispatch",undefined,undefined,
        media=>request(path,"POST",{media,verification})).catch(error=>{attempts.delete(k);throw error;});
      attempts.set(k,image);
    }
    return {...verification,evidence_ids:[await attempts.get(k)!]};
  };
}

export function PickupEvidenceFields({method,appointment}:{method:string;appointment?:Row}) {
  const l=useCopy();
  if(!isPickupMethod(method))return null;
  return <fieldset className="stack">
    <legend>{l(labels[method][0],labels[method][1])}</legend>
    {appointment&&<p>{l("授权时段","Pickup window")} · {stamp(appointment.starts_at)} – {stamp(appointment.expires_at)}</p>}
    <p>{l("核对取件人和本箱实物，留存签收底单，不上传身份证件或记录证件号码。",
      "Verify the collector and this carton’s contents. Attach signed proof, not ID documents or government ID numbers.")}</p>
    {method==="customer_courier_pickup"&&<>
      <label>{l("承运商代码","Carrier code")}<input required name="pickupCarrier" maxLength={40} defaultValue={appointment?.carrier_code??""}
        readOnly={!!appointment?.carrier_code}/></label>
      <label>{l("实扫承运商运单号","Scan actual waybill")}<input required name="pickupTracking" minLength={5} maxLength={80} autoComplete="off"/></label>
      <label>{l("面单核验电话（按承运商要求）","Label verification phone, if required")}<input name="pickupPhone" autoComplete="off" maxLength={30}/></label>
    </>}
    {method==="forwarder_pickup"&&<label>{l("集运商全称","Consolidator name")}<input name="pickupCompany" required maxLength={100}/></label>}
    <label>{l("到仓取件人姓名","Collector’s full name")}<input required name="pickupName" maxLength={80} autoComplete="off"/></label>
    <label>{l("预约电话后四位","Last four digits of booked phone")}<input name="pickupLast4" required pattern="[0-9]{4}" maxLength={4} inputMode="numeric" autoComplete="off"/></label>
    <label>{l("本箱一次性授权码","Single-use code for this carton")}<input required name="pickupCode" type="password" autoComplete="off" maxLength={80}/></label>
    <label>{l("逐件实扫本箱实物码，换行分隔","Scan this carton’s item codes, one per line")}
      <textarea name="pickupScans" required autoComplete="off"/></label>
    <label>{l("实点件数","Counted items")}<input name="pickupCount" required type="number" min={1} max={100}/></label>
    <label className="check"><input required type="checkbox" name="pickupIdentity"/>{l("已现场核验取件人身份","Collector’s identity checked in person")}</label>
    <label className="check"><input required type="checkbox" name="pickupSigned"/>{l("取件人已逐箱签收","Collector signed for this carton")}</label>
  </fieldset>;
}

export function PickupSettings() {
  const l=useCopy();
  const sites=useLoad("/staff/warehouses");
  const [site,select]=useState(""),[message,set]=useState("");
  const path="/staff/warehouses/"+site+"/dispatch-channels";
  const settings=useLoad(site?path:null);
  const warehouse:Row|undefined=sites.data?.warehouses?.find((w:Row)=>w.id===site);
  const current=settings.data;
  if(sites.denied)return null;
  return <details>
    <summary>{l("按仓管理取件方式","Manage warehouse pickup methods")}</summary>
    <p>{l("三种取件默认关闭。停用后不再接受新申请，已受理的预约保留。变更须有本仓权限并通过近期双重验证。",
      "Pickup defaults to off. Closing a method blocks new requests but preserves existing bookings. Changes require warehouse access and recent MFA.")}</p>
    <label>{l("仓库","Warehouse")}<select value={site} onChange={e=>{select(e.target.value);set("");}}>
      <option value="">{l("请选择仓库","Select warehouse")}</option>
      {(sites.data?.warehouses??[]).map((w:Row)=><option key={w.id} value={w.id}>{l(w.name_zh,w.name_en)} · {w.warehouse_code}</option>)}
    </select></label>
    {message&&<p role="status">{message}</p>}
    {(sites.error||settings.denied||settings.error)&&<p role="alert">{l("无法读取本仓配置，请检查权限后刷新。","Could not load this warehouse’s settings. Check permissions and refresh.")}</p>}
    {!sites.error&&!settings.denied&&!settings.error&&!settings.refreshing&&site&&warehouse&&current?.warehouse_id===site&&
      pickupMethods.map(channel=>{
        const enabled=current[channel]===true;
        return <details key={[site,channel,current.updated_at].join(":")}>
          <summary>{l(labels[channel][0],labels[channel][1])} · {enabled?l("已开启","On"):l("已关闭","Off")}</summary>
          <Form idempotent label={enabled?l("确认停止新预约","Stop new bookings"):l("确认开启本仓此项取件","Enable this pickup method")}
            run={async(f,key)=>{
              set("");
              await request(path,"PUT",{[channel]:!enabled,reason:text(f,"reason"),expected_updated_at:current.updated_at},key);
              set(l("配置已保存，正在复核。","Saved. Reloading warehouse settings."));settings.reload();
            }}>
            <label>{l("变更原因","Reason for change")}<input required name="reason" minLength={2} maxLength={600}/></label>
            <label className="check"><input required type="checkbox" name="confirm"/>{l("已核实仓库及受影响的取件方式","I verified the warehouse and pickup method")}</label>
          </Form>
        </details>;
      })}
  </details>;
}
