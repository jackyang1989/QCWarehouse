"use client";

import Link from "next/link";
import { useEffect, useRef, useState } from "react";
import { ErrorBlock, Form, request, stamp, text, upload, useLoad, type Row } from "./ui";
import { ReturnIntake } from "./warehouse-packing";
import { WaybillImport, yuanToCents } from "./warehouse-waybill-import";
import styles from "./warehouse-dispatch.module.css";

const channel:Record<string,string> = {
  to_forwarder:"寄往集运仓",to_domestic_address:"寄往国内地址",return_to_seller:"退回商家",
  customer_self_pickup:"客户自提",customer_courier_pickup:"客户安排取件",forwarder_pickup:"集运商取件",
};
const stages:Record<string,string> = {
  ready_to_book:"待寄件", externally_booked:"外部已下单", awaiting_handover:"已登记 · 待交接",
  handed_over:"已交接", return_received:"退件已实收", booking_cancelled:"已撤回登记",
};
const blocked:Record<string,string> = {
  PACKING_OR_QUOTE_NOT_READY:"请先完成合箱、称重和正式报价。", PACKING_INCOMPLETE:"清点在仓实物并检查封箱状态。",
  MISSING_DISPATCH_OBLIGATIONS:"应收依据不完整，请核对报价和账单。",
  QUOTE_EXPIRED:"原报价已过期，请重新核价。", UNSETTLED_RECEIVABLE_BLOCKS_DISPATCH:"请等待客户完成实付或核准豁免。",
  UNPAID_NEW_OBLIGATIONS_BLOCK_DISPATCH:"有关联新增未结费用，请核对账单。",
  OVERDUE_STORAGE_UNPAID_BLOCKS_DISPATCH:"有逾期仓储费用，请先核对仓储账单。",
  DISPUTED_OBLIGATION_BLOCKS_DISPATCH:"存在支付争议，等待财务核实。", REFUNDED_OBLIGATION_BLOCKS_DISPATCH:"有退款或待执行退款，需财务核实。",
  ITEM_FROZEN_OR_BLOCKED:"存在实物异常、盘点或业务冻结，请等待授权处理。",
};
const ends = (carton:Row) => ["handed_over","return_received"].includes(carton.dispatch_state);
function stage(job:Row) {
  if (job.returned_count || ["cancelled","superseded","repack_required"].includes(job.status)) return "异常与退件";
  if (job.handed_count && !job.item_count) return "已交接";
  if (job.awaiting_count) return "待交接";
  if (job.booked_count) return "外部已下单";
  if (job.batch_state==="paid") return "待寄件";
  return "待核验";
}

export function WarehouseDispatchDesk() {
  const [filter, setFilter] = useState("全部");
  const [reference, setReference] = useState("");
  const [current, choose] = useState("");
  const [revision, refresh] = useState(0);
  const list = useLoad("/staff/packing/jobs"+(reference ? "?reference="+encodeURIComponent(reference) : ""));
  useEffect(()=>{
    const code = new URLSearchParams(location.search).get("job")?.trim();
    if(code){ setReference(code); choose(code); }
  },[]);
  const jobs:Row[] = list.error ? [] : list.data?.items ?? [];
  const rows = jobs.filter(j=>filter==="全部" || filter===stage(j));
  const selected = rows.find(j=>j.job_code===current);
  const select = (code:string) => {
    choose(code);
    history.replaceState(history.state,"",location.pathname+(code ? "?job="+encodeURIComponent(code) : ""));
  };
  const reload = () => { list.reload(); refresh(x=>x+1); };
  return <>
    <div className="page-head row">
      <div><h1>寄件与逐箱交接</h1>
        <p className="muted">在菜鸟或其他平台人工寄件。登记运单不扣库存，逐箱核对实物并交给承运商后才出库。</p>
      </div>
      <div className="head-actions"><Link className="button sm" href="/wh/packing">拣货与打包</Link>
        <Link className="button sm" href="/wh/logistics">查询物流</Link>
        <button type="button" className="button sm" onClick={reload}>重新核验</button></div>
    </div>
    <WaybillImport reload={reload}/>
    <div className={styles.desk}>
      <aside className={styles.block}>
        <h2>寄件队列</h2>
        <form className="form" key={reference} onSubmit={event=>{
          event.preventDefault(); setReference(text(new FormData(event.currentTarget),"code")); setFilter("全部"); select("");
        }}>
          <label>任务、箱贴或运单号<input name="code" maxLength={100} placeholder="输入完整编号" defaultValue={reference}/></label>
          <div className={styles.row}><button type="submit" className="button sm">查询</button>
            {reference&&<button type="button" className="button sm" onClick={()=>{ setReference(""); select(""); }}>返回队列</button>}</div>
        </form>
        <label>处理阶段<select value={filter} onChange={e=>{setFilter(e.target.value); select("");}}>
          {["全部","待核验","待寄件","外部已下单","待交接","已交接","异常与退件"].map(k=><option key={k}>{k}</option>)}
        </select></label>
        {list.error?<ErrorBlock error={list.error}/>:!list.data?<p role="status">正在读取队列…</p>:
          <small>{reference ? "匹配任务" : "最近 100 项内"} · 当前 {rows.length} 项</small>}
        <div className={styles.queue}>
          {rows.map(j=><button key={j.id} type="button" className={styles.ticket} aria-pressed={j.id===selected?.id} onClick={()=>select(j.job_code)}>
            <strong>{j.job_code}</strong><span>{stage(j)} · {channel[j.exit_channel]}</span>
            <small>待交接 {j.item_count} 件 · 已交接 {j.handed_count} 件</small>
          </button>)}
        </div>
      </aside>
      {selected?<Shipment key={selected.id+":"+revision} selected={selected} reload={list.reload}/>:
        <section className={styles.card}><h2>{reference&&!rows.length&&list.data?"未找到匹配任务":"选择寄件任务"}</h2>
          <p>核对任务编号、箱内实物和费用状态。更早的任务可按完整任务号、箱号或运单号查询。</p></section>}
    </div>
  </>;
}

function Shipment({selected,reload}:{selected:Row;reload:()=>void}) {
  const base = "/staff/packing/jobs/"+selected.id;
  const details=useLoad(base), sheet=useLoad(base+"/cainiao-sheet");
  const [cartonId,setCarton]=useState("");
  const [message,setMessage]=useState("");
  const [error,setError]=useState("");
  const active=sheet.data, info=details.data;
  function reread() { sheet.reload(); details.reload(); reload(); }
  async function run(fn:()=>Promise<void>, success:string) {
    setMessage(""); setError("");
    try { await fn(); setMessage(success); }
    catch(e) { setError(e instanceof Error ? e.message : "操作未确认，请重新核验。"); }
    finally { reread(); }
  }
  if(sheet.error || details.error) return <ErrorBlock error={sheet.error || details.error}/>;
  if(!active || !info) return <p role="status">正在核对放行条件…</p>;
  const cartons:Row[]=active.cartons;
  const carton=cartons.find(c=>c.carton_id===cartonId) ?? cartons.find(c=>!ends(c)) ?? cartons[0];
  const release=active.release_eligibility, closed=cartons.length>0&&cartons.every(ends);
  const blockers=Array.from(new Set<string>(release.blockers.map((b:Row)=>blocked[b.code]??"出库条件有变化，请核对异常。")));
  return <>
    <div className={styles.body}>
      <section className={styles.card}>
        <h2>{selected.job_code}</h2>
        <p>{channel[selected.exit_channel]} · {cartons.length} 箱 · 待交接 {release.remaining_item_count} 件</p>
        <div className={closed||release.eligible ? styles.ok : styles.warning}>
          <strong>{closed?"已无待交接箱":release.eligible?"费用与出库资格已通过":"未放行，暂停寄件"}</strong>
          {!closed && blockers.map(b=><p key={b}>{b}</p>)}
        </div>
        {message&&<div role="status" className={styles.ok}>{message}</div>}
        {error&&<ErrorBlock error={error}/>}
        {cartons.map(c=><button key={c.carton_id} type="button" className={styles.ticket} aria-pressed={carton?.carton_id===c.carton_id}
          onClick={()=>{setCarton(c.carton_id);setMessage("");setError("");}}>
          <strong>{c.carton_no}</strong><span>{stages[c.dispatch_state]??"待核对"} · {c.items.length} 件</span>
          <small>{c.weight_kg} kg · {c.length_cm} × {c.width_cm} × {c.height_cm} cm</small>
          {c.tracking_norm&&<span>{c.carrier_code} · {c.tracking_norm}</span>}
        </button>)}
        {carton&&<>
          <h3>本箱实物清单</h3>
          <p>内箱贴：{carton.internal_label_code}</p>
          <ul className={styles.list}>{carton.items.map((it:Row)=><li key={it.id}>{it.code}</li>)}</ul>
          {carton.handed_over_at&&<p>交接时间：{stamp(carton.handed_over_at)}</p>}
          {carton.external_cancel_notice&&<p className={styles.warning}>已清除站内登记。外部订单不会自动取消，请到原渠道核实。</p>}
        </>}
      </section>
      {!!info.shipments?.length&&active.permissions.handover&&<div className={styles.card}>
        <ReturnIntake warehouseId={active.job.warehouse_id} shipments={info.shipments} receipts={info.return_receipts} runAction={run}/>
      </div>}
    </div>
    {carton&&<div className={styles.hold}>
      <CartonActions key={[carton.carton_id,carton.dispatch_state,carton.cost_recorded,carton.tracking_norm].join(":")}
        sheet={active} carton={carton} reload={reread} notify={setMessage}/>
    </div>}
  </>;
}

function CartonActions({sheet,carton,reload,notify}:{sheet:Row;carton:Row;reload:()=>void;notify:(s:string)=>void}) {
  const base="/staff/packing/jobs/"+sheet.job.id;
  const path=base+"/cartons/"+carton.carton_id;
  const can=sheet.permissions;
  const released=sheet.release_eligibility.eligible && !ends(carton) && carton.pack_status==="sealed";
  const channels:Record<string,string>={cainiao_merchant:"菜鸟商家寄件",external_other:"其他寄件平台",seller_prepaid_label:"卖家预付面单",authorized_pickup:"获准自提"};
  const pickup=["customer_self_pickup","customer_courier_pickup","forwarder_pickup"].includes(sheet.job.exit_channel);
  const [carrier,setCarrier]=useState(carton.carrier_code??"");
  const [suggestions,setSuggestions]=useState("");
  const [copyState,copied]=useState("");
  const staged=useRef(new Map<string,Promise<string>>());
  async function file(f:FormData,name:string,key?:string,kind="attachment") {
    const value=f.get(name);
    if (!(value instanceof File)||!value.size) return [];
    const token=key+":"+name;
    if (!staged.current.has(token)) staged.current.set(token,upload(value,kind).catch(e=>{staged.current.delete(token); throw e;}));
    return [await staged.current.get(token)!];
  }
  async function send(action:string,payload:Row,success:string,key?:string) {
    notify("");
    try {await request(path+"/"+action,"POST",payload,key);notify(carton.carton_no+" · "+success);}
    finally { reload(); }
  }
  async function copy(group:string,field:string) {
    copied("");
    try {
      const fresh=await request(base+"/cainiao-sheet");
      const value=fresh[group]?.[field];
      if(!fresh.release_eligibility.eligible || !value || value!==sheet[group]?.[field] ||
         !fresh.cartons.some((c:Row)=>c.carton_id===carton.carton_id&&!ends(c))) {
        copied("资格或资料已变更，请重新核对。"); reload(); return;
      }
      await navigator.clipboard.writeText(value); copied("已复制，请在寄件平台核对。");
    } catch { copied("未复制，请检查权限和出库状态。"); reload(); }
  }
  const tracking=carton.tracking_norm, shippingChannel=carton.external_channel??(pickup?"authorized_pickup":"cainiao_merchant");
  const carrierOptions=sheet.enabled_carriers.map((c:Row)=><option key={c.code} value={c.code}>{c.labels?.["zh-CN"]??c.code} · {c.code}</option>);
  const phoneRule=sheet.enabled_carriers.find((c:Row)=>c.code===carrier)?.phone_rule;
  return <section className={styles.card}>
    <h2>{carton.carton_no}</h2>
    {released&&<>
      <h3>寄件资料</h3>
      <div className={styles.row}>
        <button className="button sm" type="button" disabled={!sheet.copy_blocks?.recipient_copy_text} onClick={()=>copy("copy_blocks","recipient_copy_text")}>复制完整收件资料</button>
        <button className="button sm" type="button" disabled={!sheet.copy_blocks?.sender_copy_text} onClick={()=>copy("copy_blocks","sender_copy_text")}>复制寄件资料</button>
      </div>
      {!sheet.copy_blocks?.sender_copy_text&&<p className={styles.warning}>本仓寄件信息不完整，请联系仓库主管核实。不可借用其他仓地址。</p>}
      {copyState&&<p role="status">{copyState}</p>}
      <dl>{[["收件人","recipient","recipient_name"],["联系电话","recipient","phone"],["详细地址","recipient","address"],
        ["集运识别","recipient","identification_code"],["客户备注","recipient","note"],["寄件人","sender","contact_name"],
        ["寄件电话","sender","contact_phone"],["寄出地址","sender","address_zh"]].map(([title,g,k])=>sheet[g]?.[k]?
          <div key={title}><dt>{title}</dt><dd>{sheet[g][k]}<button className="button sm" type="button" aria-label={"复制"+title} onClick={()=>copy(g,k)}>复制</button></dd></div>:null)}</dl>
    </>}
    {carton.external_label_media_ids?.length>0 && (released||ends(carton)) && carton.external_label_media_ids.map((id:string,index:number)=>
      <a key={id} target="_blank" rel="noreferrer" href={"/api/v1/media/"+id}>查看或打印承运商原始面单 {index+1} ↗</a>)}
    {released&&!tracking&&can.register&&<>
      <h3>登记外部单据</h3>
      <Form idempotent label="保存寄件登记，不扣库存" run={async(f,key)=>{
        const number=text(f,"tracking"),ref=text(f,"reference");
        if (!number&&!ref) throw new Error("请登记外部订单号，或同时填写承运商与运单。");
        if (number&&!carrier) throw new Error("请确认承运商。");
        await send("waybill",{external_channel:text(f,"channel"),external_order_ref:ref||undefined,
          ...(number?{carrier_code:carrier,tracking_no:number}:{}),external_label_media_ids:await file(f,"label",key)},
          number?"已登记运单，待实际交接。":"外部订单已登记，取得运单后继续。",key);
      }}>
        <label>外部渠道<select name="channel" defaultValue={shippingChannel}>{Object.entries(channels).filter(([k])=>
          pickup?k==="authorized_pickup":k!=="authorized_pickup"&&(k!=="seller_prepaid_label"||sheet.job.exit_channel==="return_to_seller"))
          .map(([k,l])=><option key={k} value={k}>{l}</option>)}</select></label>
        <label>外部订单号（可选）<input name="reference" minLength={2} maxLength={128} defaultValue={carton.external_order_ref??""}/></label>
        <label>粘贴或扫描运单号<input name="tracking" minLength={5} maxLength={80} autoComplete="off" onChange={()=>setSuggestions("")}
          onBlur={async e=>{
            const input=e.currentTarget, number=input.value.trim(); if(number.length<5)return;
            try {const result=await request("/staff/outbound/carriers/suggest","POST",{tracking_no:number});
              if(number===input.value.trim()) setSuggestions(result.suggested_carriers.map((c:Row)=>c.name_zh).join("、")||"未识别，请手动选择");
            }catch{setSuggestions("未识别，请手动选择");}
          }}/></label>
        {suggestions&&<small>承运商建议：{suggestions}。请以实物面单为准。</small>}
        <label>确认承运商<select name="carrier" value={carrier} onChange={e=>setCarrier(e.target.value)}><option value="">手动选择</option>{carrierOptions}</select></label>
        <label>承运商面单（图片或 PDF，可选）<input name="label" type="file" accept="image/*,application/pdf"/></label>
      </Form>
    </>}
    {released&&tracking&&can.handover&&<>
      <h3>逐箱交接 · {carrier} / {tracking}</h3>
      <Form idempotent label="确认已交给承运商并出库" run={async(f,key)=>send("handover",{
        scanned_carton_code:text(f,"scan"),tracking_no:text(f,"tracking"),carrier_code:carrier,
        phone:text(f,"phone")||undefined, expected_item_ids:carton.items.map((it:Row)=>it.id),evidence_ids:await file(f,"handover",key,"dispatch"),
        ...(pickup?{pickup_person_name:text(f,"pickupName"),pickup_authorization_code:text(f,"pickupCode")}:{})
      },"本箱交接已保存，未交接箱仍在仓。",key)}>
        <label>扫描内部箱贴<input required name="scan" autoComplete="off" maxLength={80}/></label>
        <label>再次扫描承运商运单<input required name="tracking" autoComplete="off" maxLength={80}/></label>
        {phoneRule?.required&&<label>{phoneRule.format==="last4"?"面单手机号后四位":"面单验证电话"}<input required name="phone" inputMode="tel" autoComplete="off"/></label>}
        {pickup&&<><label>授权取件人<input required name="pickupName"/></label><label>提货授权码<input required name="pickupCode" autoComplete="off"/></label></>}
        <label>本箱交接照片<input required type="file" name="handover" accept="image/*"/></label>
      </Form>
    </>}
    {!ends(carton)&&can.register&&(tracking||carton.external_order_ref)&&<details>
      <summary>撤回本地登记</summary>
      <Form idempotent label="确认撤回站内登记" run={(f,key)=>send("cancel-booking",{
        reason:text(f,"reason"),confirmed_external_manual_cancel:true},"已撤回本地登记，系统不会自动取消外部寄件。",key)}>
        <label>撤回原因<input required name="reason" minLength={2} maxLength={400}/></label>
        <label><input required type="checkbox"/> 已在外部平台核实取消，本系统不会代为撤单。</label>
      </Form>
    </details>}
    {carton.cost_recorded?<p className={styles.ok}>成本已入账{can.read_cost?" · ¥"+(carton.actual_shipping_cost_cny_cents/100).toFixed(2):"（金额仅授权岗位可见）"}</p>:
      can.record_cost&&(tracking||carton.external_order_ref||ends(carton))&&<details>
        <summary>登记实际寄件成本</summary>
        <Form idempotent label="确认实付成本，不改变客户售价" run={async(f,key)=>send("actual-cost",{
          external_channel:shippingChannel,external_ref:text(f,"ref")||undefined,actual_shipping_cost_cny_cents:yuanToCents(text(f,"amount")),
          voucher_note:text(f,"note"),cost_voucher_media_ids:await file(f,"voucher",key),
        },"实际成本已登记，调整须走财务复核。",key)}>
          <label>实付金额（CNY 元）<input required name="amount" inputMode="decimal" placeholder="例如 18.50"/></label>
          <label>外部流水或运单号<input required name="ref" defaultValue={tracking??carton.external_order_ref} minLength={2} maxLength={128}/></label>
          <label>凭证说明<input required name="note" minLength={2} maxLength={500}/></label>
          <label>成本凭证（图片或 PDF）<input name="voucher" type="file" accept="image/*,application/pdf"/></label>
        </Form>
      </details>}
  </section>;
}
