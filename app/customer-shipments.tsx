"use client";

import Link from "next/link";
import { useLocale } from "./i18n-client";
import { ErrorBlock, Panel, Tag, useLoad, useWorkspaceStamp, type Row } from "./ui";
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
  const { data,error,reload }=useLoad("/me/outbound-shipments");
  const rows:Row[]=data?.items??[];

  return <div className="stack">
    <div className="page-head row">
      <div>
        <h1>{l("发运与合箱进度","Shipments and consolidation")}</h1>
        <p className="muted">{l("查看封箱、称重、签发报价和每箱实际交寄。运单登记和仓库实际交寄是两件事。",
          "Follow packing, weighing, quotes and each carton's handover. A recorded waybill does not mean the warehouse has handed over the parcel.")}</p>
      </div>
      <div className="head-actions"><button type="button" className="button sm" onClick={reload}>{l("刷新","Refresh")}</button></div>
    </div>
    {error&&<ErrorBlock error={error}/>}
    {!data&&!error&&<p role="status">{l("正在读取发运进度…","Loading shipment progress…")}</p>}
    {data&&!rows.length&&<Panel title={l("暂无发运申请","No shipment requests yet")}>
      <p>{l("可从已经完成质检的订单选择发运或退回商家。","Once an order's inspection is complete, choose shipment or return to seller from the order.")}</p>
      <Link className="button sm" href="/orders">{l("查看我的订单","View my orders")}</Link>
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
