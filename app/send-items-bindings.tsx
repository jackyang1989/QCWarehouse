"use client";

import Link from "next/link";
import { useContext, useEffect, useRef, useState } from "react";
import { useLocale } from "./locale-context";
import { Empty, Form, RequestError, Tag, WorkspaceTimeZone, request, type Row } from "./ui";

type Words = (zh:string, en:string)=>string;
type Source = {
  base:string; groups:Row[]; lines:Row[]; materials:Row[];
  carriers:{id:string;label:string}[]; busy:boolean; now:number|null;
  copy:Words; saved:()=>void;
};

const errors:Record<string,[string,string]>={
  PARCEL_BINDING_LINES_AMBIGUOUS:["请为每个分组各选一行。未分组时只能关联一个订单行。","Choose one corresponding line per group. An ungrouped binding can reference only one order line."],
  PARCEL_BINDING_TARGET_REQUIRED:["请逐个编辑关联，不要合并不同分组。","Edit one binding at a time. Other groups stay separate."],
  PARCEL_BINDING_CONFIRM_REQUIRED:["请先核对新归属、退货截止和保留资料，再确认变更。","Review the new target, deadline and retained materials before confirming the change."],
  PARCEL_BINDING_EXISTS:["该分组或订单行已登记，请直接编辑已有记录。","This group or order line is already registered. Edit its existing binding."],
  PARCEL_BINDING_CHANGED:["其他操作已更新这条记录。请刷新后核对再编辑。","This binding has changed. Refresh and review the current entry before editing."],
  PARCEL_BINDING_NOT_FOUND:["未找到此包裹的关联，请刷新后重新选择。","Binding not found on this parcel. Refresh and select again."],
  PARCEL_BINDING_UNCHANGED:["未修改任何资料。","No changes to save."],
  PARCEL_LOCKED_AFTER_RECEIPT:["仓库已经清点或核实，请联系支持处理更正。","The warehouse has counted or identified this parcel. Contact support for corrections."],
  PURCHASE_MATERIAL_NOT_FOUND:["资料不属于此委托，请核对后重新选择。","Check the materials and select files from this order."],
  ORDER_LINE_NOT_IN_ORDER:["订单行与所选委托或分组不符。","The order line does not belong to this order or group."],
  SERVICE_GROUP_NOT_IN_ORDER:["所选分组不属于当前委托。","Select a group from this order."],
  TRACKING_REVIEW_REQUIRED:["运单需由工作人员核实，请联系支持。","Contact support to verify this tracking number."],
  ORDER_NOT_ACCEPTING_PARCELS:["当前委托不能再登记包裹。","This order is no longer accepting parcels."],
  NETWORK_ERROR:["网络中断，保存结果暂不确定。请保留原内容重试。","Connection lost. The save may have succeeded. Retry without changing the form."],
};

function errorText(cause:unknown,copy:Words) {
  const known=cause instanceof RequestError && errors[cause.code??""];
  if (known) return copy(...known);
  if (!(cause instanceof RequestError) || !cause.status || cause.status>=500) {
    return copy("无法确认保存结果，请保留原内容重试。","Save not confirmed. Retry with the same details.");
  }
  return copy("未能保存，请核对运单、归属和填写内容。","Not saved. Check the tracking number, target and parcel details.");
}

// Explicit warehouse time, independent of the browser time zone. Preserve
// seconds and milliseconds on read; an unchanged field is never re-submitted.
export function chinaDeadline(value?:string|null) {
  if (!value || !Number.isFinite(Date.parse(value))) return "";
  return new Date(Date.parse(value)+8*3600_000).toISOString().slice(0,-1).replace(/\.000$/,"").replace(/:00$/,"");
}

export function deadlineInstant(local:string) {
  if (!local) return null;
  const at=Date.parse(local+"+08:00");
  if (!Number.isFinite(at)) throw new RequestError("","INVALID_REQUEST",422);
  return new Date(at).toISOString();
}

export function deadlineRemaining(at:number, now:number, copy:Words) {
  const ms=at-now;
  if (ms<=0) return copy("已过申报截止时间","Declared deadline has passed");
  const minutes=Math.floor(ms/60_000);
  if (!minutes) return copy("剩余不足 1 分钟","Less than 1 minute left");
  const d=Math.floor(minutes/1440),h=Math.floor(minutes/60)%24,m=minutes%60;
  return copy("剩余 "+(d?d+" 天 ":"")+(h?h+" 小时 ":"")+m+" 分钟",
    (d?d+"d ":"")+(h?h+"h ":"")+m+"m left");
}

function Deadline({value,src}:{value?:string|null;src:Source}) {
  const zone=useContext(WorkspaceTimeZone);
  const {copy,now}=src;
  const date=chinaDeadline(value);
  if (!date||!value) return <span className="small muted">{copy("未申报卖家退货截止","No seller return deadline declared")}</span>;
  const at=Date.parse(value);
  const local=zone && zone!=="Asia/Shanghai" ? new Intl.DateTimeFormat("sv-SE",{
    timeZone:zone, dateStyle:"short", timeStyle:"medium",
  }).format(at) : null;
  return <div className="cell-stack">
    <span>{copy("卖家退货截止","Seller return deadline")}: <time dateTime={value}>{date.replace("T"," ")} UTC+08:00</time></span>
    {local&&<small>{local} · {zone}</small>}
    {now!==null&&<strong className="small">{deadlineRemaining(at,now,copy)}</strong>}
  </div>;
}

function sourceTarget(row:Row) {
  return row.service_group_id ? "group:"+row.service_group_id : row.order_line_id ? "line:"+row.order_line_id : "order";
}

function targets(src:Source) {
  const {groups,lines,copy}=src;
  return [
    ...groups.map(g=>({value:"group:"+g.id,label:[g.group_short_code,g.group_label].filter(Boolean).join(" · ")})),
    {value:"order",label:copy("整张委托，不限分组","Whole order, no group restriction")},
    ...lines.map((line,i)=>{
      const g=groups.find(g=>g.id===line.options?.service_group_id);
      return {value:"line:"+line.id,label:[copy("仅订单行 ","Order line only ")+(i+1),
        g?.group_short_code,g?.group_label,copy("数量 ","Qty ")+line.quantity].filter(Boolean).join(" · ")};
    }),
  ];
}

function targetKey(target:string) {
  return target.startsWith("group:") ? target : "order";
}

// Keep the UI and its contract regression on the same exact wire serializer.
export function bindingPayload(values:FormData, prefix:string, original?:Row) {
  const read=(key:string)=>String(values.get(prefix+key)??"").trim();
  const target=read("target");
  const body:Row={};
  if (!original || target!==sourceTarget(original)) {
    body.service_group_ids=target.startsWith("group:")?[target.slice(6)]:[];
    if (!body.service_group_ids.length) body.order_line_ids=target.startsWith("line:")?[target.slice(5)]:[];
    if (original) body.confirm_target_change=values.has(prefix+"confirm");
  }
  for (const field of ["supplier_alias","po_ref","customer_note"]) {
    const v=read(field);
    if (original ? v!==String(original[field]??"").trim() : v!=="") body[field]=v || null;
  }
  const qty=read("expected_parcel_qty");
  if (original ? qty!==String(original.expected_parcel_qty??"") : qty!=="") body.expected_parcel_qty=qty ? Number(qty) : null;
  const date=deadlineInstant(read("deadline"));
  if (date!==deadlineInstant(chinaDeadline(original?.declared_return_deadline_at))) body.declared_return_deadline_at=date;
  const materials=values.getAll(prefix+"materials").map(String);
  const before:string[]=original?.purchase_material_ids??[];
  if (before.length!==materials.length || materials.some(id=>!before.includes(id)) || values.has(prefix+"clear_unavailable")) {
    if (original?.unavailable_material_count && !values.has(prefix+"clear_unavailable")) {
      throw new RequestError("","PURCHASE_MATERIAL_NOT_FOUND",422);
    }
    body.purchase_material_ids=materials;
  }
  if (original) {
    if (!Object.keys(body).length) throw new RequestError("","PARCEL_BINDING_UNCHANGED",422);
    body.binding_id=original.id;
    body.expected_binding_revision=original.binding_revision;
  }
  return body;
}

type Choice={key:number;target:string};
function BindingFields({src,prefix,original,choice,select,others}:{
  src:Source;prefix:string;original?:Row;choice:Choice;select:(target:string)=>void;others:string[];
}) {
  const {copy,materials}=src;
  const [date,setDate]=useState(()=>chinaDeadline(original?.declared_return_deadline_at));
  const options=targets(src);
  const changed=original&&choice.target!==sourceTarget(original);
  return <>
    <label>{copy("申报归属","Declaration for")}
      <select name={prefix+"target"} value={choice.target} required onChange={e=>select(e.target.value)}>
        <option value="">{copy("请选择分组或整张委托","Choose a group or the whole order")}</option>
        {options.filter(o=>!others.includes(targetKey(o.value))).map(o=><option key={o.value} value={o.value}>{o.label}</option>)}
      </select>
    </label>
    <div className="fields three">
      <label>{copy("预计到仓数量","Expected qty")}
        <input type="number" name={prefix+"expected_parcel_qty"} min={1} max={10000} defaultValue={original?.expected_parcel_qty??""}/>
      </label>
      <label>{copy("供应商简称","Supplier alias")}
        <input name={prefix+"supplier_alias"} maxLength={120} defaultValue={original?.supplier_alias??""}/>
      </label>
      <label>{copy("采购单号","PO reference")}
        <input name={prefix+"po_ref"} maxLength={120} defaultValue={original?.po_ref??""}/>
      </label>
    </div>
    <label>{copy("卖家退货截止（选填），中国仓库本地时间","Seller return deadline (optional), China warehouse time")} (UTC+08:00)
      <input name={prefix+"deadline"} type="datetime-local" step="any" max="9999-12-31T23:59:59.999"
        value={date} onChange={e=>setDate(e.target.value)} style={{minWidth:0,maxWidth:"100%"}}/>
    </label>
    {date&&Number.isFinite(Date.parse(date+"+08:00"))&&<Deadline src={src} value={date+"+08:00"}/>}
    <label>{copy("包裹备注（选填）","Parcel note (optional)")}
      <textarea name={prefix+"customer_note"} rows={2} maxLength={1000} defaultValue={original?.customer_note??""}/>
    </label>
    {materials.length>0&&<fieldset style={{minWidth:0}}>
      <legend>{copy("关联此委托的采购资料","Link purchase materials from this order")}</legend>
      {materials.map((m,i)=><label className="check" key={m.id}>
        <input type="checkbox" name={prefix+"materials"} value={m.id} defaultChecked={original?.purchase_material_ids?.includes(m.id)??false}/>
        {m.original_filename||copy("资料 ","File ")+(i+1)}
      </label>)}
    </fieldset>}
    {!!original?.unavailable_material_count&&<label className="check">
      <input type="checkbox" name={prefix+"clear_unavailable"} required={!!changed}/>
      {copy("移除不再可用的资料引用。修改资料或归属前须先确认。","Remove unavailable references. Confirm before changing files or the target.")}
    </label>}
    {changed&&<label className="check" key={choice.target}>
      <input type="checkbox" name={prefix+"confirm"} required/>
      {copy("我已核对新归属。保留的数量、采购资料、备注与退货截止均适用于新归属。","I verified that the retained quantity, materials, note and deadline belong to the new target.")}
    </label>}
  </>;
}

function EditBinding({src,parcel,row,onClose}:{src:Source;parcel:Row;row?:Row;onClose:()=>void}) {
  const {copy}=src;
  const [target,setTarget]=useState(row?sourceTarget(row):"");
  const siblings:string[]=(parcel.bindings??[]).filter((b:Row)=>b.id!==row?.id).map((b:Row)=>targetKey(sourceTarget(b)));
  return <Form label={copy("保存包裹关联","Save Parcel Binding")} idempotent disabled={src.busy}
    formatError={e=>errorText(e,copy)} secondaryActions={<button type="button" className="button" onClick={onClose}>{copy("取消编辑","Cancel edit")}</button>}
    run={async(values,key)=>{
      const payload=bindingPayload(values,"",row);
      await request(src.base+"/"+encodeURIComponent(parcel.advice_id)+"/binding","PATCH",
        row?payload:{...payload,append_binding:true},key);
      onClose();
      src.saved();
    }}>
    {row&&<p className="small">{copy("留空会清除原值，取消勾选会解除资料关联，不删除原文件。","Clearing a field removes its old value. Unchecking a file unlinks it without deleting it.")}</p>}
    <BindingFields src={src} prefix="" choice={{target,key:0}} select={setTarget} original={row} others={siblings}/>
  </Form>;
}

function shippingStatus(state:string,copy:Words) {
  const words:Record<string,[string,string]>={
    unknown:["待更新","Tracking pending"], pending:["已预报","Pre-registered"], in_transit:["运输中","In transit"],
    out_for_delivery:["派送中","Out for delivery"],delivered:["承运商已签收","Carrier reports delivery"],
    exception:["物流异常","Carrier exception"], returned:["已退回","Returned"],checked_in:["仓库已实收","Checked in"],
    unmatched:["待认领","Awaiting claim"], stored:["已在库","In storage"],quarantined:["已隔离","Quarantined"],
    unpacked:["已开箱","Unpacked"],received:["已收货","Received"],identified:["已核身","Identified"],
  };
  return words[state]?copy(...words[state]):copy("状态待核实","Status unconfirmed");
}

function RegisteredParcel({src,parcel:p}:{src:Source;parcel:Row}) {
  const {copy}=src;
  const rows:Row[]=p.bindings??[];
  const [draft,setEdit]=useState<string|null>(null);
  const current=rows.find(row=>row.id+":"+row.binding_revision===draft);
  const edit=draft==="new"?"new":current?.id;
  const stale=draft!==null&&edit==null;
  const opts=targets(src);
  const available=opts.some(o=>!rows.some(b=>targetKey(sourceTarget(b))===targetKey(o.value)));
  return <article className="card" style={{padding:12,marginBottom:10,overflowWrap:"anywhere"}}>
    <div className="actions flexwrap">
      <Link className="code" href={"/parcels/"+encodeURIComponent(p.advice_id)}>{p.tracking_norm}</Link>
      <Tag>{shippingStatus(p.transport_state,copy)}</Tag>
      {p.package_state&&<Tag>{shippingStatus(p.package_state,copy)}</Tag>}
      {p.address_snapshot_is_historical&&<Tag tone="yellow">{copy("历史收件地址","Historical address snapshot")}</Tag>}
      {!p.editable_bindings&&<Tag tone="outline">{copy("实收后已锁定","Locked after receipt")}</Tag>}
    </div>
    {stale&&<p role="status" className="notice">{copy("此记录已更新，请核对后重新编辑。","The binding changed. Review it before editing again.")}</p>}
    {!rows.length&&<p>{copy("已关联此委托，尚无分组申报。","Linked to this order. No group declaration yet.")}</p>}
    {rows.map(row=>{
      const label=opts.find(o=>o.value===sourceTarget(row))?.label??copy("归属待核实","Target unconfirmed");
      const materials:string[]=row.purchase_material_ids??[];
      return <section key={row.id} className="form" style={{paddingTop:12}}>
        <div className="row between flexwrap">
          <strong>{label}</strong>
          {p.editable_bindings&&!edit&&<button type="button" className="button sm" disabled={src.busy}
            aria-label={copy("编辑关联：","Edit binding: ")+p.tracking_norm+" · "+label}
            onClick={()=>setEdit(row.id+":"+row.binding_revision)}>{copy("编辑关联","Edit binding")}</button>}
        </div>
        <Deadline value={row.declared_return_deadline_at} src={src}/>
        <div className="small">
          {copy("预计到仓","Expected qty")}: {row.expected_parcel_qty??"—"} · {copy("供应商","Supplier")}: {row.supplier_alias||"—"} · {copy("采购单号","PO")}: {row.po_ref||"—"}
          {row.order_line_id&&<> · {copy("订单行","Order line")}: {opts.find(o=>o.value==="line:"+row.order_line_id)?.label||"—"}</>}
        </div>
        {row.customer_note&&<div style={{whiteSpace:"pre-wrap"}}>{copy("备注","Note")}: {row.customer_note}</div>}
        {materials.length>0&&<div className="small">{copy("关联资料","Linked materials")}: {materials.map(id=>{
          const i=src.materials.findIndex(m=>m.id===id);
          return src.materials[i]?.original_filename||copy("资料 ","File ")+(i+1);
        }).join(" · ")}</div>}
        {!!row.unavailable_material_count&&<span className="small">{copy("有部分历史资料已不可用。","Some older materials are unavailable.")}</span>}
        {row.declared_return_deadline_at&&<a className="small" href="#early-exit">{copy("核对报告前可退寄实物与处理进度","Check eligible returns and request status")}</a>}
        {p.editable_bindings&&edit===row.id&&<EditBinding key={row.binding_revision} src={src} parcel={p} row={row} onClose={()=>setEdit(null)}/>}
      </section>;
    })}
    {p.editable_bindings&&available&&!edit&&<button type="button" className="button sm" style={{marginTop:10}}
      disabled={src.busy} onClick={()=>setEdit("new")}>{copy("新增本运单的关联","Add binding to this tracking number")}</button>}
    {p.editable_bindings&&edit==="new"&&<EditBinding src={src} parcel={p} onClose={()=>setEdit(null)}/>}
  </article>;
}

type Entry = {key:number;bindings:Choice[]};

function DeclareParcels({src,adviceId}:{src:Source;adviceId?:string}) {
  const {copy,groups}=src;
  const initial=()=>({key:0,bindings:[{key:1,target:groups.length===1?"group:"+groups[0].id:""}]});
  const [entries,setEntries]=useState<Entry[]>(()=>[initial()]);
  const sequence=useRef(2);
  const [version,reset]=useState(0);
  const count=entries.reduce((total,e)=>total+e.bindings.length,0);
  function change(entry:Entry,bindings:Choice[]) {
    setEntries(entries.map(e=>e.key===entry.key?{...e,bindings}:e));
  }
  return <Form key={version} idempotent disabled={src.busy}
    label={adviceId?copy("关联到此委托","Link Parcel to Order"):copy("保存运单","Save Tracking Number(s)")}
    formatError={e=>errorText(e,copy)}
    run={async(values,key)=>{
      if (adviceId) {
        const bindings=entries[0].bindings.map(b=>bindingPayload(values,b.key+":"));
        await request(src.base+"/link","POST",
          bindings.length===1?{advice_id:adviceId,...bindings[0]}:{advice_id:adviceId,bindings},key);
      } else {
        const parcels=entries.flatMap(e=>{
          const tracking_no=String(values.get("tracking:"+e.key)??"").trim();
          const carrier_code=String(values.get("carrier:"+e.key)??"");
          return e.bindings.map(b=>({tracking_no,...(carrier_code?{carrier_code}:{}),...bindingPayload(values,b.key+":")}));
        });
        await request(src.base,"POST",{parcels},key);
      }
      setEntries([initial()]);
      reset(n=>n+1);
      src.saved();
    }}>
    {entries.map((e,i)=><div key={e.key} className="form">
      {!adviceId&&<>
        <div className="row between">
          <strong>{copy("包裹","Parcel")} {i+1}</strong>
          {entries.length>1&&<button type="button" className="button sm" onClick={()=>setEntries(entries.filter(x=>x.key!==e.key))}>
            {copy("移除包裹","Remove parcel")}
          </button>}
        </div>
        <div className="fields">
          <label>{copy("运单号","Tracking number")}
            <input name={"tracking:"+e.key} minLength={5} maxLength={80} required placeholder="SF1234567890"/>
          </label>
          <label>{copy("承运商（选填）","Carrier (optional)")}
            <select name={"carrier:"+e.key}>
              <option value="">{copy("自动识别","Auto-detect")}</option>
              {src.carriers.map(c=><option key={c.id} value={c.id}>{c.label}</option>)}
            </select>
          </label>
        </div>
      </>}
      {e.bindings.map((b,index)=><fieldset key={b.key} style={{minWidth:0,overflowWrap:"anywhere"}}>
        <legend>{copy("关联","Binding")} {index+1}</legend>
        <div className="form">
          <BindingFields src={src} prefix={b.key+":"} choice={b}
            select={target=>change(e,e.bindings.map(x=>x.key===b.key?{...x,target}:x))}
            others={e.bindings.filter(x=>x.key!==b.key&&x.target).map(x=>targetKey(x.target))}/>
          {e.bindings.length>1&&<button type="button" className="button sm" onClick={()=>change(e,e.bindings.filter(x=>x.key!==b.key))}>
            {copy("移除此关联","Remove this binding")}
          </button>}
        </div>
      </fieldset>)}
      {e.bindings.length<groups.length+1&&count<20&&<div className="actions">
        <button type="button" className="button sm" onClick={()=>change(e,[...e.bindings,{key:sequence.current++,target:""}])}>
          {copy("同运单再加一组","Add a group to this tracking number")}
        </button>
      </div>}
    </div>)}
    {!adviceId&&count<20&&<div className="actions">
      <button type="button" className="button sm" onClick={()=>setEntries([...entries,{...initial(),key:sequence.current++,
        bindings:[{...initial().bindings[0],key:sequence.current++}]}])}>
        {copy("添加运单","+ Add another tracking number")}
      </button>
    </div>}
  </Form>;
}

export function ParcelBindings({orderId,data,carriers,paused,busy,reload}:{
  orderId:string;data:Row;carriers:Source["carriers"];paused?:string;busy:boolean;reload:()=>void;
}) {
  const {locale}=useLocale();
  const copy:Words=(zh,en)=>locale==="zh-CN"?zh:en;
  const [now,setNow]=useState<number|null>(null);
  const [link,setLink]=useState("");
  const [ack,setAck]=useState(false);
  useEffect(()=>{
    const tick=()=>setNow(Date.now());
    tick();
    const interval=window.setInterval(tick,30_000);
    window.addEventListener("focus",tick);
    return ()=>{window.clearInterval(interval);window.removeEventListener("focus",tick);};
  },[]);
  const src:Source={base:"/orders/"+encodeURIComponent(orderId)+"/parcels",copy,now,busy,carriers,
    materials:data.purchase_materials??[],groups:data.service_groups??[],lines:data.order_lines??[],
    saved:()=>{setAck(true);reload();}};
  const parcels:Row[]=data.parcels??[];
  const unlinked:Row[]=data.unlinked_parcels??[];
  const selected=unlinked.find(p=>p.advice_id===link);
  return <>
    <p className="notice small">{copy(
      "每组可填不同的卖家退货截止。仓库核实、打包和运输都需要时间，申报不保证按时送达或卖家退款。",
      "Each group can have a different seller deadline. Warehouse checks, packing and transit take time. A declaration does not guarantee delivery or a seller refund.")}</p>
    <div className="row between flexwrap">
      <h3>{copy("已登记包裹","Registered parcels")} ({parcels.length})</h3>
      <button type="button" className="button sm" disabled={busy} onClick={()=>{setAck(false);reload();}}>{copy("刷新关联","Refresh bindings")}</button>
    </div>
    {ack&&<p className="notice" role="status">{busy
      ?copy("已收到保存回执，正在刷新…","Save acknowledged. Refreshing…")
      :copy("已收到保存回执，请核对当前运单和各组截止。","Save acknowledged. Check the current parcel and group deadlines.")}</p>}
    {!parcels.length&&<Empty>{copy("此委托尚未登记运单。","No tracking numbers registered yet.")}</Empty>}
    {parcels.map(p=><RegisteredParcel key={p.advice_id} src={src} parcel={p}/>)}
    {paused?<p className="notice warning" role="status">{paused}</p>:<>
      {!!unlinked.length&&<div className="card form" style={{padding:12,marginBottom:16}}>
        <h3>{copy("关联未委托包裹","Link an existing parcel")}</h3>
        <label>{copy("选择已到仓或已预报的包裹","Select an arrived or pre-registered parcel")}
          <select value={selected?link:""} disabled={busy} onChange={e=>setLink(e.target.value)}>
            <option value="">{copy("请选择包裹…","Choose parcel…")}</option>
            {unlinked.map(p=><option key={p.advice_id} value={p.advice_id}>
              {p.tracking_norm} · {shippingStatus(p.package_state??p.transport_state,copy)}
              {p.received_quantity!=null?copy(" · 实收 "," · Received ")+p.received_quantity:""}
            </option>)}
          </select>
        </label>
        {selected&&<>
          {Number(selected.received_quantity)>0&&<p role="status" className="notice">{copy(
            "该包裹已清点。首次补绑后将锁定，请一次核对全部分组、数量、凭证和截止时间。",
            "This parcel has been counted. Its first link locks the declaration. Review every group, quantity, file and deadline now.")}</p>}
          <DeclareParcels key={link} src={{...src,saved:()=>{setLink("");src.saved();}}} adviceId={link}/>
        </>}
      </div>}
      <div className="card form" style={{padding:12}}>
        <h3>{copy("登记卖家运单","Register seller tracking numbers")}</h3>
        <DeclareParcels src={src}/>
      </div>
    </>}
  </>;
}
