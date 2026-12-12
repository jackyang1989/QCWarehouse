"use client";

import Link from "next/link";
import { useState } from "react";
import { useLocale } from "./locale-context";
import { Empty, FileInput, Form, MediaButton, Tag, checked, request, text, upload, useWorkspaceStamp, type Row } from "./ui";

type Props = {
  waybill:Row; carriers:Row[]; actorId?:string; canManage:boolean;
  onChanged:(result:Row)=>void;
};

export function WaybillCorrection({waybill,carriers,actorId,canManage,onChanged}:Props) {
  const {locale}=useLocale();
  const l=(zh:string,en:string)=>locale.startsWith("zh")?zh:en;
  const stamp=useWorkspaceStamp();
  const prior=waybill.waybill_correction;
  const pending=prior?.review_state==="pending";
  const needsReview=Boolean(waybill.shipment_id && waybill.direction!=="carrier_return");
  const [carrier,choose]=useState(waybill.carrier_code??"");
  const [decision,decide]=useState("");
  const phoneRule=carriers.find(c=>c.code===carrier)?.phone_rule;
  const path="/staff/tracking/"+waybill.id;
  const carrierName=(code:string)=>carriers.find(c=>c.code===code)?.labels?.[locale]??code;
  return <>
    <h3 style={{marginTop:0}}>{l("运单纠偏与独立复核","Waybill correction and review")}</h3>
    {waybill.supersedes_id && <Link className="button sm" href={"/admin/logistics/"+waybill.supersedes_id}>
      {l("查看原单与更正记录","Original waybill and correction")}
    </Link>}
    {prior && canManage && <div className="card" style={{margin:0,overflowWrap:"anywhere"}}>
      <Tag tone={pending?"yellow":prior.review_state==="approved"?"green":"red"}>
        {pending?l("待独立复核","Needs review"):prior.review_state==="approved"?l("复核通过，已发布","Reviewed and published"):l("已退回，原单不变","Returned without change")}
      </Tag>
      <p>{l("原运单","Original")}：{waybill.carrier_name_zh??waybill.carrier_code} · {waybill.tracking_norm}<br/>
        {l("拟更正为","Proposed")}：<strong>{carrierName(prior.proposed_carrier)} · {prior.proposed_tracking}</strong></p>
      <p>{prior.reason}</p>
      <small>{prior.submitted_by_name} · {stamp(prior.submitted_at)}</small>
      <div className="actions">
        <MediaButton ids={prior.evidence_ids} label={l("核对新面单","View proposed label")}/>
        <MediaButton ids={prior.handover_evidence_ids??[]} label={l("原交接凭证","Handover evidence")}/>
      </div>
      {prior.review_note && <p>{prior.review_note}<br/><small>{prior.reviewed_by_name} · {stamp(prior.reviewed_at)}</small></p>}
      {pending && prior.submitted_by===actorId &&
        <p className="notice">{l("原单仍有效。请由另一位获授权仓管核验，不可自审。","The original remains active. A different authorized manager must review.")}</p>}
      {pending && !waybill.closed_at && prior.submitted_by!==actorId && <>
        <p className="muted">{l("核对面单和交接凭证后决定。提交需近期二次验证。通过后将立即更新客户可见运单，不重做交接。",
          "Compare the label and handover record. Recent MFA required. Approval publishes the replacement without repeating handover.")}</p>
        <Form idempotent label={decision==="approve"?l("复核通过并发布更正","Approve and publish"):l("提交复核意见","Submit decision")}
          run={async(f,key)=>onChanged(await request(path+"/corrections/"+prior.id+"/review","POST",{
            revision:prior.revision,decision:text(f,"decision"),note:text(f,"note"),confirmed:checked(f,"confirmed"),
          },key))}>
          <label>{l("复核结果","Decision")}
            <select name="decision" value={decision} required onChange={e=>decide(e.target.value)}>
              <option value="">{l("请选择","Choose decision")}</option>
              <option value="reject">{l("退回，保留原运单","Return and keep original")}</option>
              <option value="approve">{l("通过，发布新运单","Approve replacement")}</option>
            </select>
          </label>
          <label>{l("复核依据","Review note")}<textarea name="note" minLength={4} maxLength={1000} required/></label>
          {decision==="approve" && <label className="check"><input type="checkbox" name="confirmed" required/>
            {l("已独立核对承运商、单号和交接证据一致。","I independently checked carrier, waybill and handover proof.")}</label>}
        </Form>
      </>}
    </div>}
    {waybill.closed_at ? <Empty>{l("历史运单只读。","Archived record, read only.")}</Empty> : !canManage ?
      <Empty>{l("纠偏须由已授权的仓管或超管办理。","An authorized warehouse manager or owner is required.")}</Empty> :
      !pending && <div className="card" style={{margin:0}}>
        <p className="small muted">{needsReview?
          l("已交接出库。提交后原单继续生效，另一位获授权仓管复核通过才对客户发布。",
            "Handed over. Customers keep seeing the original until a different authorized manager approves.") :
          l("修订保留原轨迹，不改变实物收货或交接事实。","A revision preserves original tracking and physical handling records.")}</p>
        <Form disabled={!carriers.length} label={needsReview?l("提交独立复核","Submit for review"):l("确认修正运单","Confirm correction")} run={async f=>{
          const photo=f.get("photo");
          const evidence_ids=photo instanceof File && photo.size>0?[await upload(photo,"label_photo")]:[];
          if(waybill.shipment_id && !evidence_ids.length) throw new Error(l("请上传面单照片。","Upload a label photo."));
          onChanged(await request(path+"/correct","POST",{
            revision:waybill.revision,carrier_code:text(f,"carrier_code"),tracking_no:text(f,"tracking_no"),
            reason:text(f,"reason"),evidence_ids,phone:text(f,"phone")||undefined,
          }));
        }}>
          <label>{l("更正后承运商","Correct carrier")}
            <select name="carrier_code" required value={carrier} onChange={e=>choose(e.target.value)}>
              <option value="">{l("选择承运商","Select carrier")}</option>
              {carriers.map(c=><option key={c.code} value={c.code}>{c.labels?.[locale]??c.labels?.en??c.code}</option>)}
            </select>
          </label>
          <label>{l("更正后运单号","Replacement waybill")}<input name="tracking_no" minLength={5} maxLength={64} defaultValue={waybill.tracking_norm} required/></label>
          {phoneRule?.required && <label key={carrier}>
            {phoneRule.format==="last4"?l("面单电话末四位","Last four digits on label"):l("面单电话","Label phone number")}
            <input name="phone" type="tel" autoComplete="off" required minLength={phoneRule.format==="last4"?4:7} maxLength={phoneRule.format==="last4"?4:30}/>
          </label>}
          <label>{l("更正原因","Reason for correction")}<textarea name="reason" required minLength={4} maxLength={1000}/></label>
          <label>{l("面单照片凭证","Label evidence")} {waybill.shipment_id?l("（必填）","(required)"):l("（选填）","(optional)")}
            <FileInput name="photo" accept="image/*" required={Boolean(waybill.shipment_id)}/></label>
        </Form>
      </div>}
  </>;
}
