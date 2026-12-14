"use client";

import Link from "next/link";
import { useLocale } from "./i18n-client";
import { isOpenSample } from "./order-action-targets";
import { useEffect } from "react";
import { Action, Empty, ErrorBlock, Field, Form, Panel, QuoteCountdown, Select, request, useWorkspaceStamp, text, useLoad, usd, type Row } from "./ui";

export function ScopeReview({orderId,staff=false,onSave}:{orderId:string;staff?:boolean;onSave:()=>void}) {
  const locale=useLocale().locale;
  const zh=locale==="zh-CN";
  const stamp=useWorkspaceStamp();
  const {data,error,reload}=useLoad("/orders/"+orderId+"/scope-revisions");
  const updated=()=>{reload();onSave();};
  useEffect(()=>{
    const deadlines=(data?.proposals??[]).flatMap((p:Row)=>p.supplemental_charge?.state==="open"
      ?[Date.parse(p.supplemental_charge.expires_at)]:[]);
    const remaining=Math.min(...deadlines)-Date.now();
    if(!Number.isFinite(remaining)||remaining<=0)return;
    const timer=setTimeout(()=>{reload();onSave();},remaining+50);
    return ()=>clearTimeout(timer);
  },[data,onSave,reload]);
  useEffect(()=>{
    if(!data?.proposals.some((p:Row)=>p.supplemental_charge?.state==="processing"))return;
    const timer=setInterval(()=>{reload();onSave();},15000);
    return ()=>clearInterval(timer);
  },[data,onSave,reload]);
  useEffect(()=>{
    if(!data)return;
    const anchor=location.hash.slice(1);
    if(data.proposals.some((p:Row)=>"scope-"+p.id===anchor)||data.positions.some((p:Row)=>
      isOpenSample(p,data.order.state)&&"sample-mismatch-"+p.item_id===anchor))
      document.getElementById(anchor)?.scrollIntoView({block:"start"});
  },[data]);
  const positions:Row[]=data?.positions??[];
  const mismatchedPositions=positions.filter(p=>isOpenSample(p,data?.order?.state));
  const reviewed=positions.filter(p=>p.in_scope&&p.item_id&&p.mismatch_pending===false&&
    p.identity_state==="identified"&&p.declared_fields?.accepted_mismatch===true&&
    p.declared_fields?.mismatch_decision==="proceed_as_received");
  const comparePositions=positions.filter(p=>p.in_scope&&p.service==="compare");
  const unreceivedCompare=comparePositions.filter(p=>!p.item_code);
  const inspectionLineMap=new Map<string,string>();
  for(const p of positions) {
    if(p.service==="inspection"&&!inspectionLineMap.has(p.line_id)) {
      inspectionLineMap.set(p.line_id,zh?(p.title["zh-CN"]??p.title.en):p.title.en);
    }
  }
  const inspectionLines=[...inspectionLineMap.entries()].map(([id,label])=>({id,label}));
  const lineNameOf=(lineId:string)=>inspectionLineMap.get(lineId)??lineId;
  const nameOf=(id:string)=>{
    const item=positions.find(p=>p.id===id);
    return item?(zh?item.title["zh-CN"]??item.title.en:item.title.en)+" · "+item.position+(item.item_code?" · "+item.item_code:""):id;
  };
  if(!staff && data && !error && mismatchedPositions.length===0 && data.proposals.length===0 && unreceivedCompare.length===0) {
    return <details className="card" style={{marginTop:12}}>
      <summary style={{cursor:"pointer"}}>{zh?"范围变更与样品差异 · 无待办":"Scope changes & sample discrepancies · None pending"}</summary>
      <p className="small muted" style={{margin:"8px 0 0"}}>{zh?"暂无待处理的样品差异或范围变更。":"There are no pending sample decisions or inspection scope changes."}</p>
      {reviewed.map(p=><p key={p.id}>{p.item_code} · {zh?"已确认按实收样品质检":"Inspection as received confirmed"}</p>)}
    </details>;
  }
  return <Panel title={zh?"委托范围变更与收货差异":"Inspection scope & sample discrepancies"}>
    {error&&<><ErrorBlock error={error}/><button type="button" onClick={reload}>{zh?"重新读取范围":"Retry scope changes"}</button></>}
    {!data&&!error&&<p role="status">{zh?"正在读取范围…":"Loading scope changes…"}</p>}
    {data&&!error&&<>
      {mismatchedPositions.length>0&&<div className="card">
        <h3>{zh?"收货身份不符待确认":"Action needed: sample discrepancy reported"}</h3>
        {mismatchedPositions.map((m:Row)=><div key={m.id+":"+m.item_id} className="notice"
          id={"sample-mismatch-"+m.item_id} style={{scrollMarginTop:88}}>
          <p><strong>{nameOf(m.id)}</strong></p>
          <p className="small">
            {zh?"申报：":"Declared: "}
            {m.declared_fields?.size_label??m.declared_fields?.size??"—"} / {m.declared_fields?.color_declared??m.declared_fields?.color??"—"}
            {" · "}
            {zh?"实收标签：":"Received label: "}
            {m.declared_fields?.actual_label_info?.size_label??"—"} / {m.declared_fields?.actual_label_info?.color_found??"—"}
          </p>
          {m.declared_fields?.mismatch_note&&<p className="bad">{m.declared_fields.mismatch_note}</p>}
          {!staff&&<Form label={zh?"提交样品差异决定":"Submit discrepancy decision"} idempotent run={async (f,key)=>{
            await request("/orders/"+orderId+"/mismatch-response","POST",{
              revision:data.order.revision,expected_item_id:m.id,item_id:m.item_id,
              decision:text(f,"decision"),
              note:text(f,"note")||undefined,
            },key);
            updated();
          }}>
            <Select name="decision" label={zh?"这件样品如何处理？":"How should we proceed with this sample?"} choices={[
              {id:"proceed_as_received",label:zh?"按实收样品质检":"Inspect the received sample as-is"},
              {id:"replace_sample",label:zh?"保留样品位置并等待替换":"Hold position open for a replacement sample"},
              {id:"return_sample",label:zh?"解除样品关联以便退回卖家":"Unlink this sample for return to seller"},
            ]}/>
            <Field name="note" label={zh?"给仓库或客服的留言（选填）":"Note for warehouse / support (optional)"} required={false}/>
          </Form>}
        </div>)}
      </div>}
      {data.proposals.length===0&&<Empty>{zh?"暂无范围变更。":"No scope changes have been proposed."}</Empty>}
      {data.proposals.map((p:Row)=><div className="card" id={"scope-"+p.id} key={p.id}>
        <h3>{zh?"变更版本":"Change"} {p.revision} · {zh?({pending:"待客户确认",accepted:"已接受",stale:"已失效"} as Row)[p.state]:
          ({pending:"Awaiting your decision",accepted:"Accepted",stale:"No longer applicable"} as Row)[p.state]}</h3>
        <p>{p.reason}</p>
        <p>{zh?"保留检查位":"Retained inspection positions"}</p><ul>{p.proposed_positions.map((id:string)=><li key={id}>{nameOf(id)}</li>)}</ul>
        <p>{zh?"取消检查位":"Removed inspection positions"}</p><ul>{p.previous_positions.filter((id:string)=>!p.proposed_positions.includes(id))
          .map((id:string)=><li key={id}>{nameOf(id)}</li>)}</ul>
        {Array.isArray(p.proposed_additions)&&p.proposed_additions.length>0&&<>
          <p>{zh?"新增检查位":"Added inspection positions"}</p>
          <ul>{p.proposed_additions.map((a:Row,idx:number)=><li key={a.order_line_id??idx}>
            {lineNameOf(a.order_line_id)} · +{a.count} {zh?"件":"positions"}
          </li>)}</ul>
        </>}
        {p.adjustment_cents<=0
          ?<p>{zh?"拟审核退费金额":"Proposed refund for review"} · <strong>{usd(-p.adjustment_cents)}</strong></p>
          :<p>{zh?"需补付服务费差额":"Supplemental inspection charge"} · <strong>{usd(p.adjustment_cents)}</strong></p>}
        {p.accepted_at&&<p>{zh?"接受时间":"Accepted"} {stamp(p.accepted_at)}</p>}
        {p.refund_case&&<p><Link href={(staff?"/admin/tickets/":"/support/cases/")+p.refund_case.id}>
          {zh?"查看退款审核工单":"View refund review case"}</Link></p>}
        {p.supplemental_charge?.state==="processing"&&<p role="status">{zh?"等待渠道确认补款。":"Awaiting confirmation of your supplemental payment."}</p>}
        {p.supplemental_charge?.state==="paid"&&<p role="status">{zh?"补款已确认。":"Supplemental payment confirmed."}</p>}
        {p.supplemental_charge?.state==="inactive"&&<p className="muted">{zh?"此版本补款已关闭。":"The charge for this version is closed."}</p>}
        {!staff&&p.supplemental_charge?.state==="expired"&&<>
          <p>{zh?"该笔补款报价已过期。确认相同质检范围与费用后可获取新的付款报价。":"This payment quote has expired. Confirm the same inspection scope and fee to receive a new payment quote."}</p>
          <Action primary run={async()=>{
            const confirmMsg = zh
              ? `确认保持相同质检范围并生成 ${usd(p.supplemental_charge.amount_cents)} 补款报价？`
              : `Confirm the same inspection scope and supplemental fee of ${usd(p.supplemental_charge.amount_cents)}?`;
            if(!window.confirm(confirmMsg))return;
            const renewed=await request("/scope-revisions/"+p.id+"/renew-payment","POST",{charge_item_id:p.supplemental_charge.id});
            history.replaceState(history.state,"","#scope-"+renewed.scope_revision_id);
            updated();
          }}>{zh?"确认并更新补款报价":"Confirm and renew supplemental quote"}</Action>
        </>}
        {!staff&&p.supplemental_charge?.state==="open"&&<QuoteCountdown expiresAt={p.supplemental_charge.expires_at}/>}
        {!staff&&p.supplemental_charge?.state==="open"&&<Action primary run={async()=>{
          const res=await request("/charges/"+p.supplemental_charge.id+"/checkout","POST",{quote_revision:p.supplemental_charge.quote_revision});
          if(res.checkout_url) location.assign(res.checkout_url);
          else updated();
        }}>{zh?"支付补款":"Pay supplemental charge"} ({usd(p.supplemental_charge.amount_cents)})</Action>}
        {!staff&&p.state==="pending"&&<Action primary run={async()=>{
          if(!window.confirm(zh?"确认接受上述检查位与价格调整方案？":"Accept these exact inspection positions and the proposed price adjustment?"))return;
          await request("/scope-revisions/"+p.id+"/accept","POST",{revision:p.revision});updated();
        }}>{zh?"确认接受范围变更":"Accept scope change"}</Action>}
      </div>)}
      {data.order.state==="awaiting_samples"&&comparePositions.length===3&&unreceivedCompare.length>=1&&<details className="card">
        <summary>{zh?"三件对比改两件对比（3-to-2）":"Convert 3-item comparison to 2-item comparison"}</summary>
        <p className="muted">
          {zh?"当第三件对比样品迟迟未到且尚未开检时，可剔除未到样品改为两件对比，差额进入退款审核。":
            "If one of your 3 comparison samples is delayed, you can drop the unreceived position and proceed with a 2-item comparison. The price difference will be queued for refund review."}
        </p>
        <Form label={zh?"确认三改二":"Convert to 2-item comparison"} run={async f=>{
          await request("/orders/"+orderId+"/convert-to-two","POST",{
            revision:data.order.revision,
            expected_item_id:text(f,"expected_item_id"),
            reason:text(f,"reason")||undefined,
          });
          updated();
        }}>
          <Select name="expected_item_id" label={zh?"剔除未到样品位置":"Unreceived position to drop"} choices={unreceivedCompare.map(p=>({id:p.id,label:nameOf(p.id)}))}/>
          <Field name="reason" label={zh?"变更说明（选填）":"Reason (optional)"} required={false}/>
        </Form>
      </details>}
      {data.order.state==="awaiting_samples"&&<details className="card">
        <summary>{zh?"提出标准质检范围调整":"Propose a change to item-by-item inspection"}</summary>
        <p>{zh?"勾选继续质检的位置。对比和确认样服务需客服另行核价。":"Select the positions to retain. Comparison and reference services require a separate support review."}</p>
        <Form key={data.order.revision} label={zh?"生成变更预览":"Generate change preview"} run={async fields=>{
          const keep=fields.getAll("positions").map(String);
          const locked=positions.filter(p=>p.in_scope&&p.service!=="inspection").map(p=>p.id);
          await request("/orders/"+orderId+"/scope-revisions","POST",{
            revision:data.order.revision,reason:text(fields,"reason"),positions:[...keep,...locked],
          });updated();
        }}>
          {positions.filter(p=>p.in_scope).map(p=>p.service==="inspection"?<label className="check" key={p.id}>
            <input type="checkbox" name="positions" value={p.id} defaultChecked/>{nameOf(p.id)}
          </label>:<p key={p.id}>{nameOf(p.id)} · {zh?"保留原服务":"Original service retained"}</p>)}
          <label>{zh?(staff?"客户可见英文变更原因":"变更说明"):(staff?"Customer-visible English reason":"Reason for the change")}<textarea name="reason" required maxLength={1000}/></label>
        </Form>
      </details>}
      {data.order.state==="awaiting_samples"&&inspectionLines.length>0&&<details className="card">
        <summary>{zh?"增加标准质检样品件数":"Add inspection sample positions"}</summary>
        <p className="muted">
          {zh?"开检前为现有标准质检服务行增补件数，客户确认并补付差额后自动生成新样品检查位。":
            "Add extra sample positions to your standard inspection line before inspection starts. Supplemental charges apply per added unit."}
        </p>
        <Form key={"add-"+data.order.revision} label={zh?"生成增补变更方案":"Propose additional sample positions"} run={async fields=>{
          const keep=positions.filter(p=>p.in_scope).map(p=>p.id);
          const count=Number(text(fields,"count"));
          const sizeLabel=text(fields,"size_label");
          await request("/orders/"+orderId+"/scope-additions","POST",{
            revision:data.order.revision,
            reason:text(fields,"reason"),
            positions:keep,
            additions:[{
              order_line_id:text(fields,"order_line_id"),
              count,
              ...(sizeLabel?{declared_fields:Array.from({length:count},()=>({size_label:sizeLabel}))}:{}),
            }],
          });
          updated();
        }}>
          <Select name="order_line_id" label={zh?"目标质检服务行":"Inspection service line"} choices={inspectionLines}/>
          <Field name="count" label={zh?"新增样品件数":"Additional sample count"} type="number" min={1} max={50} value={1}/>
          <Field name="size_label" label={zh?"尺码 / 规格备注（可选）":"Size / specification note (optional)"} required={false}/>
          <Field name="reason" label={zh?(staff?"客户可见英文增补说明":"增补原因"):(staff?"Customer-visible English reason":"Reason for adding samples")}/>
        </Form>
      </details>}
      {!staff&&data.order.state==="awaiting_samples"&&<details className="card">
        <summary>{zh?"申请延长等样期限":"Extend sample arrival window"}</summary>
        <Form label={zh?"提交延期申请":"Request arrival extension"} run={async f=>{
          await request("/orders/"+orderId+"/extend","POST",{
            revision:data.order.revision,
            extend_days:Number(text(f,"extend_days")),
            reason:text(f,"reason"),
          });
          updated();
        }}>
          <Field name="extend_days" label={zh?"申请延长天数（1–30 天）":"Additional days needed (1–30)"} type="number" min={1} max={30} value={7}/>
          <Field name="reason" label={zh?"延期原因":"Reason for extension"}/>
        </Form>
      </details>}
    </>}
  </Panel>;
}
