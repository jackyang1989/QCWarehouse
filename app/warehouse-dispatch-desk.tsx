"use client";

import Link from "next/link";
import { useEffect, useRef, useState } from "react";
import { ErrorBlock, Form, request, stamp, text, upload, useLoad, type Row } from "./ui";
import {PickupEvidenceFields,useSignatureUpload} from "./warehouse-pickup";
import { ReturnIntake } from "./warehouse-packing";
import { WaybillImport, yuanToCents } from "./warehouse-waybill-import";
import styles from "./warehouse-dispatch.module.css";

import { useLocale } from "./locale-context";

function useDispatchLabels(){
  const zh=useLocale().locale==="zh-CN";
  const tr=(cn:string,en:string)=>zh?cn:en;
  const channel:Record<string,string> = {
    to_forwarder:tr("寄往集运仓","Send to forwarder"),to_domestic_address:tr("寄往国内地址","Domestic delivery"),return_to_seller:tr("退回商家","Return to seller"),
    customer_self_pickup:tr("客户自提","Customer pickup"),customer_courier_pickup:tr("客户安排取件","Customer-arranged collection"),forwarder_pickup:tr("集运商取件","Forwarder pickup"),
  };
  const stages:Record<string,string> = {
    ready_to_book:tr("未登记寄件","Not booked"), externally_booked:tr("外部已下单","Booked externally"), awaiting_handover:tr("已登记 · 未交接","Registered · not handed over"),
    handed_over:tr("已交接","Handed over"), return_received:tr("退件已实收","Return received"), booking_cancelled:tr("已撤回登记","Booking cleared"),
  };
  const blocked:Record<string,string> = {
    PACKING_OR_QUOTE_NOT_READY:tr("请先完成合箱、称重和正式报价。","Pack, weigh and issue a formal quote first."), PACKING_INCOMPLETE:tr("清点在仓实物并检查封箱状态。","Check items on hand and verify carton seals."),
    PICKUP_AUTHORIZATION_REQUIRED:tr("请核实客户授权、预约时段与本箱签收证据。","Verify customer authorization, booking window and signed carton evidence."),
    MISSING_DISPATCH_OBLIGATIONS:tr("应收依据不完整，请核对报价和账单。","Receivables are missing. Check the quote and bill."),
    QUOTE_EXPIRED:tr("原报价已过期，请重新核价。","The quote has expired. Request a new one."), UNSETTLED_RECEIVABLE_BLOCKS_DISPATCH:tr("请等待客户完成实付或核准豁免。","Wait for payment or an approved waiver."),
    UNPAID_NEW_OBLIGATIONS_BLOCK_DISPATCH:tr("有关联新增未结费用，请核对账单。","New charges are outstanding. Review the bill."),
    OVERDUE_STORAGE_UNPAID_BLOCKS_DISPATCH:tr("有逾期仓储费用，请先核对仓储账单。","Storage fees are overdue. Check the storage bill."),
    DISPUTED_OBLIGATION_BLOCKS_DISPATCH:tr("存在支付争议，等待财务核实。","Payment is disputed. Wait for finance review."), REFUNDED_OBLIGATION_BLOCKS_DISPATCH:tr("有退款或待执行退款，需财务核实。","A refund is due or in progress. Contact finance."),
    ITEM_FROZEN_OR_BLOCKED:tr("存在实物异常、盘点或业务冻结，请等待授权处理。","Items are on hold. Check incidents, stocktakes and business restrictions."),
  };
  const filters:Record<string,string>={
    all:tr("全部","All stages"),check:tr("待核验","Pending checks"),ready:tr("待核放行","Check release"),
    booked:tr("外部已下单","Booked externally"),awaiting:tr("已登记未交接","Registered, not handed over"),
    handed:tr("已交接","Handed over"),issues:tr("异常与退件","Issues and returns"),
  };
  return {zh,tr,channel,filters,stages,blocked};
}

const ends = (carton:Row) => ["handed_over","return_received"].includes(carton.dispatch_state);
function stage(job:Row) {
  if (job.returned_count || ["cancelled","superseded","repack_required"].includes(job.status)) return "issues";
  if (job.handed_count && !job.item_count) return "handed";
  if (job.awaiting_count) return "awaiting";
  if (job.booked_count) return "booked";
  if (job.batch_state==="paid") return "ready";
  return "check";
}

export function WarehouseDispatchDesk() {
  const {tr,channel,filters}=useDispatchLabels();
  const [filter, setFilter] = useState("all");
  const [reference, setReference] = useState("");
  const [current, choose] = useState("");
  const [revision, refresh] = useState(0);
  const list = useLoad("/staff/packing/jobs"+(reference ? "?reference="+encodeURIComponent(reference) : ""));
  useEffect(()=>{
    const code = new URLSearchParams(location.search).get("job")?.trim();
    if(code){ setReference(code); choose(code); }
  },[]);
  const jobs:Row[] = list.error ? [] : list.data?.items ?? [];
  const rows = jobs.filter(j=>filter==="all" || filter===stage(j));
  const selected = rows.find(j=>j.job_code===current);
  const select = (code:string) => {
    choose(code);
    history.replaceState(history.state,"",location.pathname+(code ? "?job="+encodeURIComponent(code) : ""));
  };
  const reload = () => { list.reload(); refresh(x=>x+1); };
  return <>
    <div className="page-head row">
      <div><h1>{tr("寄件与逐箱交接","Shipping and carton handover")}</h1>
        <p className="muted">{tr("在菜鸟或其他平台人工寄件。登记运单不扣库存，逐箱核对实物并交给承运商后才出库。","Book on Cainiao or another shipping platform. Recording a waybill does not release inventory. Scan each carton when you physically hand it to the carrier.")}</p>
      </div>
      <div className="head-actions"><Link className="button sm" href="/wh/packing">{tr("拣货与打包","Pick and pack")}</Link>
        <Link className="button sm" href="/wh/logistics">{tr("查询物流","Track a shipment")}</Link>
        <button type="button" className="button sm" onClick={reload}>{tr("重新核验","Refresh checks")}</button></div>
    </div>
    <WaybillImport reload={reload}/>
    <div className={styles.desk}>
      <aside className={styles.block}>
        <h2>{tr("寄件队列","Shipping queue")}</h2>
        <form className="form" key={reference} onSubmit={event=>{
          event.preventDefault(); setReference(text(new FormData(event.currentTarget),"code")); setFilter("all"); select("");
        }}>
          <label>{tr("任务、箱贴或运单号","Job, carton label or waybill")}<input name="code" maxLength={100} placeholder={tr("输入完整编号","Enter the full number")} defaultValue={reference}/></label>
          <div className={styles.row}><button type="submit" className="button sm">{tr("查询","Search")}</button>
            {reference&&<button type="button" className="button sm" onClick={()=>{ setReference(""); select(""); }}>{tr("返回队列","Back to queue")}</button>}</div>
        </form>
        <label>{tr("处理阶段","Stage")}<select value={filter} onChange={e=>{setFilter(e.target.value); select("");}}>
          {Object.entries(filters).map(([value,label])=><option key={value} value={value}>{label}</option>)}
        </select></label>
        {list.error?<ErrorBlock error={list.error}/>:!list.data?<p role="status">{tr("正在读取队列…","Loading jobs…")}</p>:
          <small>{reference ? tr("匹配任务","Matches") : tr("最近 100 项内","Latest 100 jobs")} · {tr(`当前 ${rows.length} 项`, `Showing ${rows.length}`)}</small>}
        <div className={styles.queue}>
          {rows.map(j=><button key={j.id} type="button" className={styles.ticket} aria-pressed={j.id===selected?.id} onClick={()=>select(j.job_code)}>
            <strong>{j.job_code}</strong><span>{filters[stage(j)]} · {channel[j.exit_channel]}</span>
            <small>{tr(`未交接 ${j.item_count} 件`, `Pending ${j.item_count}`)} · {tr(`已交接 ${j.handed_count} 件`, `Handed over ${j.handed_count}`)}</small>
          </button>)}
        </div>
      </aside>
      {selected?<Shipment key={selected.id+":"+revision} selected={selected} reload={list.reload}/>:
        <section className={styles.card}><h2>{reference&&!rows.length&&list.data?tr("未找到匹配任务","No matching job"):tr("选择寄件任务","Select a shipping job")}</h2>
          <p>{tr("核对任务编号、箱内实物和费用状态。更早的任务可按完整任务号、箱号或运单号查询。","Check the job number, carton contents and payment. To find older jobs, search for a full job, carton or waybill number.")}</p></section>}
    </div>
  </>;
}

function Shipment({selected,reload}:{selected:Row;reload:()=>void}) {
  const {tr,channel,stages,blocked}=useDispatchLabels();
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
    catch(e) { setError(e instanceof Error ? e.message : tr("操作未确认，请重新核验。","The result is unclear. Refresh before retrying.")); }
    finally { reread(); }
  }
  if(sheet.error || details.error) return <ErrorBlock error={sheet.error || details.error}/>;
  if(!active || !info) return <p role="status">{tr("正在核对放行条件…","Checking release conditions…")}</p>;
  const cartons:Row[]=active.cartons;
  const carton=cartons.find(c=>c.carton_id===cartonId) ?? cartons.find(c=>!ends(c)) ?? cartons[0];
  const release=active.release_eligibility, closed=cartons.length>0&&cartons.every(ends);
  const blockers=Array.from(new Set<string>(release.blockers.map((b:Row)=>blocked[b.code]??tr("出库条件有变化，请核对异常。","Release conditions changed. Review the hold."))));
  return <>
    <div className={styles.body}>
      <section className={styles.card}>
        <h2>{selected.job_code}</h2>
        <p>{channel[selected.exit_channel]} · {tr(`${cartons.length} 箱`, cartons.length === 1 ? `${cartons.length} carton` : `${cartons.length} cartons`)} · {tr(`未交接 ${release.remaining_item_count} 件`, `Pending ${release.remaining_item_count}`)}</p>
        <div className={closed||release.eligible ? styles.ok : styles.warning}>
          <strong>{closed?tr("已无待交接箱","No cartons awaiting handover"):release.eligible?tr("费用与出库资格已通过","Payment and release checks passed"):tr("未放行，暂停寄件","Release blocked. Do not ship yet.")}</strong>
          {!closed && blockers.map(b=><p key={b}>{b}</p>)}
        </div>
        {message&&<div role="status" className={styles.ok}>{message}</div>}
        {error&&<ErrorBlock error={error}/>}
        {cartons.map(c=><button key={c.carton_id} type="button" className={styles.ticket} aria-pressed={carton?.carton_id===c.carton_id}
          onClick={()=>{setCarton(c.carton_id);setMessage("");setError("");}}>
          <strong>{c.carton_no}</strong><span>{stages[c.dispatch_state]??tr("待核对","Needs review")} · {c.items.length}{tr(' 件',c.items.length===1?' item':' items')}</span>
          <small>{c.weight_kg} kg · {c.length_cm} × {c.width_cm} × {c.height_cm} cm</small>
          {c.tracking_norm&&<span>{c.carrier_code} · {c.tracking_norm}</span>}
        </button>)}
        {carton&&<>
          <h3>{tr("本箱实物清单","Carton contents")}</h3>
          <p>{tr("内箱贴：","Internal label: ")}{carton.internal_label_code}</p>
          <ul className={styles.list}>{carton.items.map((it:Row)=><li key={it.id}>{it.code}</li>)}</ul>
          {carton.handed_over_at&&<p>{tr("交接时间：","Handed over: ")}{stamp(carton.handed_over_at)}</p>}
          {carton.external_cancel_notice&&<p className={styles.warning}>{tr("已清除站内登记。外部订单不会自动取消，请到原渠道核实。","Local registration cleared. Verify cancellation directly with the shipping platform.")}</p>}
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
  const {tr,zh}=useDispatchLabels();
  const base="/staff/packing/jobs/"+sheet.job.id;
  const path=base+"/cartons/"+carton.carton_id;
  const can=sheet.permissions;
  const released=sheet.release_eligibility.eligible && !ends(carton) && carton.pack_status==="sealed";
  const channels:Record<string,string>={cainiao_merchant:tr("菜鸟商家寄件","Cainiao Merchant"),external_other:tr("其他寄件平台","Other shipping platform"),seller_prepaid_label:tr("卖家预付面单","Seller prepaid label"),authorized_pickup:tr("获准自提","Authorized pickup")};
  const pickup=["customer_self_pickup","customer_courier_pickup","forwarder_pickup"].includes(sheet.job.exit_channel);
  const [carrier,setCarrier]=useState(carton.carrier_code??"");
  const [suggestions,setSuggestions]=useState("");
  const [copyState,copied]=useState("");
  const staged=useRef(new Map<string,Promise<string>>());
  const sign=useSignatureUpload();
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
      const {value}=await request(base+"/copy-shipping-field","POST",{carton_id:carton.carton_id,field:group+"."+field});
      if(!value || value!==sheet[group]?.[field]) {
        copied(tr("资格或资料已变更，请重新核对。","The details or release status changed. Refresh and check again.")); reload(); return;
      }
      await navigator.clipboard.writeText(value); copied(tr("已复制，请在寄件平台核对。","Copied. Check the pasted details on the shipping platform."));
    } catch { copied(tr("未复制，请检查权限和出库状态。","Not copied. Check your permissions and release status.")); reload(); }
  }
  const tracking=carton.tracking_norm, shippingChannel=carton.external_channel??(pickup?"authorized_pickup":"cainiao_merchant");
  const carrierOptions=sheet.enabled_carriers.map((c:Row)=><option key={c.code} value={c.code}>{(zh?c.labels?.["zh-CN"]:c.labels?.["en-US"]??c.labels?.en)??c.code} · {c.code}</option>);
  const phoneRule=sheet.enabled_carriers.find((c:Row)=>c.code===carrier)?.phone_rule;
  return <section className={styles.card}>
    <h2>{carton.carton_no}</h2>
    {!released&&!ends(carton)&&<p className={styles.warning}>
      {sheet.release_eligibility.eligible
        ?tr("请先核实本箱是否封箱，再刷新放行结果。","Check the carton seal, then refresh the release decision.")
        :tr("本箱尚未放行。请先处理列出的阻断原因，再重新核验。","This carton is on hold. Resolve the listed issues and refresh checks.")}
    </p>}
    {released&&!pickup&&<>
      <h3>{tr("寄件资料","Shipping details")}</h3>
      {can.copy?<div className={styles.row}>
        <button className="button sm" type="button" disabled={!sheet.copy_blocks?.recipient_copy_text} onClick={()=>copy("copy_blocks","recipient_copy_text")}>{tr("复制完整收件资料","Copy recipient details")}</button>
        <button className="button sm" type="button" disabled={!sheet.copy_blocks?.sender_copy_text} onClick={()=>copy("copy_blocks","sender_copy_text")}>{tr("复制寄件资料","Copy sender details")}</button>
      </div>:<p>{tr("当前岗位没有寄件资料复制权限，请联系有权限的寄件员。","Your role cannot copy shipping details. Ask an authorized operator.")}</p>}
      {can.copy&&!sheet.copy_blocks?.sender_copy_text&&<p className={styles.warning}>{tr("本仓寄件信息不完整，请联系仓库主管核实。不可借用其他仓地址。","Sender details are missing. Ask the warehouse supervisor. Do not use another warehouse’s address.")}</p>}
      {copyState&&<p role="status">{copyState}</p>}
      <dl>{[[tr("收件人","Recipient"),"recipient","recipient_name"],[tr("联系电话","Phone"),"recipient","phone"],[tr("详细地址","Address"),"recipient","address"],
        [tr("集运识别","Forwarding reference"),"recipient","identification_code"],[tr("客户备注","Customer note"),"recipient","note"],[tr("寄件人","Sender"),"sender","contact_name"],
        [tr("寄件电话","Sender phone"),"sender","contact_phone"],[tr("寄出地址","Sender address"),"sender","address_zh"]].map(([title,g,k])=>sheet[g]?.[k]?
          <div key={title}><dt>{title}</dt><dd>{sheet[g][k]}{can.copy&&<button className="button sm" type="button" aria-label={tr("复制","Copy ")+title} onClick={()=>copy(g,k)}>{tr("复制","Copy")}</button>}</dd></div>:null)}</dl>
    </>}
    {carton.external_label_media_ids?.length>0 && (released||ends(carton)) && carton.external_label_media_ids.map((id:string,index:number)=>
      <a key={id} target="_blank" rel="noreferrer" href={"/api/v1/media/"+id}>{tr("查看或打印承运商原始面单","View or print original carrier label")} {index+1} ↗</a>)}
    {released&&!tracking&&can.register&&<>
      <h3>{tr("登记外部单据","Register external booking")}</h3>
      <Form idempotent label={tr("保存寄件登记，不扣库存","Save booking without releasing stock")} run={async(f,key)=>{
        const number=text(f,"tracking"),ref=text(f,"reference");
        if (!number&&!ref) throw new Error(tr("请登记外部订单号，或同时填写承运商与运单。","Enter an external order number or both carrier and waybill."));
        if (number&&!carrier) throw new Error(tr("请确认承运商。","Confirm the carrier."));
        await send("waybill",{external_channel:text(f,"channel"),external_order_ref:ref||undefined,
          ...(number?{carrier_code:carrier,tracking_no:number}:{}),external_label_media_ids:await file(f,"label",key)},
          number?tr("已登记运单，待实际交接。","Waybill saved. Physical handover is pending."):tr("外部订单已登记，取得运单后继续。","Booking saved. Continue when the waybill is available."),key);
      }}>
        <label>{tr("外部渠道","Platform")}<select name="channel" defaultValue={shippingChannel}>{Object.entries(channels).filter(([k])=>
          pickup?k==="authorized_pickup":k!=="authorized_pickup"&&(k!=="seller_prepaid_label"||sheet.job.exit_channel==="return_to_seller"))
          .map(([k,l])=><option key={k} value={k}>{l}</option>)}</select></label>
        <label>{tr("外部订单号（可选）","External order number (optional)")}<input name="reference" minLength={2} maxLength={128} defaultValue={carton.external_order_ref??""}/></label>
        <label>{tr("粘贴或扫描运单号","Paste or scan waybill")}<input name="tracking" minLength={5} maxLength={80} autoComplete="off" onChange={()=>setSuggestions("")}
          onBlur={async e=>{
            const input=e.currentTarget, number=input.value.trim(); if(number.length<5)return;
            try {const result=await request("/staff/outbound/carriers/suggest","POST",{tracking_no:number});
              if(number===input.value.trim()) setSuggestions(result.suggested_carriers.map((c:Row)=>zh?c.name_zh:c.name_en).join(zh?"、":", ")||tr("未识别，请手动选择","No match. Select manually"));
            }catch{setSuggestions(tr("未识别，请手动选择","No match. Select manually"));}
          }}/></label>
        {suggestions&&<small>{tr("承运商建议：","Suggested carrier: ")}{suggestions}{tr("。请以实物面单为准。",". Check the printed label.")}</small>}
        <label>{tr("确认承运商","Confirm carrier")}<select name="carrier" value={carrier} onChange={e=>setCarrier(e.target.value)}><option value="">{tr("手动选择","Select manually")}</option>{carrierOptions}</select></label>
        <label>{tr("承运商面单（图片或 PDF，可选）","Carrier label (image or PDF, optional)")}<input name="label" type="file" accept="image/*,application/pdf"/></label>
      </Form>
    </>}
    {released&&pickup&&can.handover&&sheet.pickup&&<>
      <Form idempotent label={tr("核验本箱授权并确认签收出库","Verify and release signed carton")}
        run={async(f,key)=>send("handover",{
          ...await sign(sheet.job.id,carton.carton_id,f,sheet.job.exit_channel,key,text(f,"scan")),
          expected_item_ids:carton.items.map((it:Row)=>it.id),
        },tr("本箱已核验签收，其他箱件须分别核验。","Collection verified. Verify each remaining carton separately."),key)}>
        <label>{tr("扫描内部箱贴","Scan internal carton label")}<input required name="scan" autoComplete="off" maxLength={80}/></label>
        <PickupEvidenceFields method={sheet.job.exit_channel} appointment={sheet.pickup}/>
        <label>{tr("本箱签收底单（勿上传身份证件）","Signed proof for this carton (not an ID photo)")}
          <input required type="file" name="signed" accept="image/*"/></label>
      </Form>
    </>}
    {released&&!pickup&&tracking&&can.handover&&<>
      <h3>{tr("逐箱交接","Carton handover")} · {carrier} / {tracking}</h3>
      <Form idempotent label={tr("确认已交给承运商并出库","Confirm carrier handover and release stock")} run={async(f,key)=>send("handover",{
        scanned_carton_code:text(f,"scan"),tracking_no:text(f,"tracking"),carrier_code:carrier,
        phone:text(f,"phone")||undefined, expected_item_ids:carton.items.map((it:Row)=>it.id),evidence_ids:await file(f,"handover",key,"dispatch"),
      },tr("本箱交接已保存，未交接箱仍在仓。","Handover saved. Other cartons stay in stock until handed over."),key)}>
        <label>{tr("扫描内部箱贴","Scan internal carton label")}<input required name="scan" autoComplete="off" maxLength={80}/></label>
        <label>{tr("再次扫描承运商运单","Rescan carrier waybill")}<input required name="tracking" autoComplete="off" maxLength={80}/></label>
        {phoneRule?.required&&<label>{phoneRule.format==="last4"?tr("面单手机号后四位","Last four phone digits on label"):tr("面单验证电话","Phone number on label")}<input required name="phone" inputMode="tel" autoComplete="off"/></label>}
        <label>{tr("本箱交接照片","Handover photo for this carton")}<input required type="file" name="handover" accept="image/*"/></label>
      </Form>
    </>}
    {!ends(carton)&&can.register&&(tracking||carton.external_order_ref)&&<details>
      <summary>{tr("撤回本地登记","Clear local booking")}</summary>
      <Form idempotent label={tr("确认撤回站内登记","Confirm local cancellation")} run={(f,key)=>send("cancel-booking",{
        reason:text(f,"reason"),confirmed_external_manual_cancel:true},tr("已撤回本地登记，系统不会自动取消外部寄件。","Local registration cleared. The external booking is not cancelled automatically."),key)}>
        <label>{tr("撤回原因","Reason")}<input required name="reason" minLength={2} maxLength={400}/></label>
        <label><input required type="checkbox"/> {tr("已在外部平台核实取消，本系统不会代为撤单。","I verified cancellation with the platform. This action cannot cancel an external order.")}</label>
      </Form>
    </details>}
    {carton.cost_recorded?<p className={styles.ok}>{tr("成本已入账","Cost recorded")}{can.read_cost?" · ¥"+(carton.actual_shipping_cost_cny_cents/100).toFixed(2):tr("（金额仅授权岗位可见）"," (amount restricted)")}</p>:
      can.record_cost&&(tracking||carton.external_order_ref||ends(carton))&&<details>
        <summary>{tr("登记实际寄件成本","Record actual shipping cost")}</summary>
        <Form idempotent label={tr("确认实付成本，不改变客户售价","Save actual cost without changing customer price")} run={async(f,key)=>send("actual-cost",{
          external_channel:shippingChannel,external_ref:text(f,"ref")||undefined,actual_shipping_cost_cny_cents:yuanToCents(text(f,"amount"),tr),
          voucher_note:text(f,"note"),cost_voucher_media_ids:await file(f,"voucher",key),
        },tr("实际成本已登记，调整须走财务复核。","Cost saved. Changes require a finance review."),key)}>
          <label>{tr("实付金额（CNY 元）","Amount paid (CNY)")}<input required name="amount" inputMode="decimal" placeholder={tr("例如 18.50","e.g. 18.50")}/></label>
          <label>{tr("外部流水或运单号","External payment or waybill number")}<input required name="ref" defaultValue={tracking??carton.external_order_ref} minLength={2} maxLength={128}/></label>
          <label>{tr("凭证说明","Receipt notes")}<input required name="note" minLength={2} maxLength={500}/></label>
          <label>{tr("成本凭证（图片或 PDF）","Receipt (image or PDF)")}<input name="voucher" type="file" accept="image/*,application/pdf"/></label>
        </Form>
      </details>}
  </section>;
}
