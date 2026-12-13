"use client";

import Link from "next/link";
import type { ReactNode } from "react";
import type { EnabledLocale } from "../packages/core/locale-contract";
import { customerFulfillmentCopy } from "./customer-fulfillment-copy";
import { CodeButton, Panel, Tag, type Row } from "./ui";

type ShipmentProps={shipment:Row;locale:EnabledLocale};
type Preview=(target:{kind:"shipments";id:string;code:string})=>void;

// Only the scoped signed receipt establishes how collection happened. A
// legacy shipment missing a waybill is not evidence of customer pickup.
export function shipmentPresentation(shipment:Row,locale:EnabledLocale) {
  const {copy,handling}=customerFulfillmentCopy(locale);
  const receipt=shipment.pickup_receipt;
  const channel=receipt?.signed_at?receipt.channel:null;
  const onsite=channel==="customer_self_pickup"||channel==="forwarder_pickup";
  const courier=channel==="customer_courier_pickup";
  const signed=onsite||courier;
  const method=channel==="customer_self_pickup"?copy("客户或授权人自提","Customer or delegate pickup")
    :channel==="forwarder_pickup"?copy("集运商到仓提货","Consolidator pickup")
    :courier?copy("客户预约快递上门取件","Customer-arranged courier pickup")
    :handling(shipment.action);
  const handedAt=signed?receipt.signed_at:shipment.shipped_at;
  const waybill=!onsite&&typeof shipment.tracking_norm==="string"&&shipment.tracking_norm.trim()
    ?shipment.tracking_norm:undefined;
  const canTrack=Boolean(handedAt&&waybill&&shipment.tracking_available===true&&(!receipt||courier));
  const status=shipment.state==="returned"?copy("已退回仓库","Returned to warehouse")
    :shipment.state==="delivered"?copy("已送达","Delivered")
    :!handedAt?copy("打包中","Packing")
    :onsite?copy("已现场签收","Signed for at the warehouse")
    :courier?copy("快递已取件","Collected by courier")
    :copy("仓库已交接","Warehouse handover recorded");
  return {method,signed,onsite,handedAt,waybill,canTrack,status};
}

// A receipt link is always safe for a completed shipment. A carrier preview
// is a different action: opening it creates a polling request.
export function CustomerShipmentLink({shipment,locale,href,onPreview,onNavigate,withMethod=true}:ShipmentProps&{
  href?:string;onPreview?:Preview;onNavigate?:()=>void;withMethod?:boolean;
}) {
  const {copy}=customerFulfillmentCopy(locale);
  const {method,signed,handedAt,waybill,canTrack,status}=shipmentPresentation(shipment,locale);
  if(!handedAt) return <span>{status}</span>;
  if(canTrack&&waybill&&onPreview) return <CodeButton code={waybill} title={copy("预览发出包裹轨迹","Preview outbound tracking")}
    onClick={()=>onPreview({kind:"shipments",id:shipment.id,code:waybill})}/>;
  return <Link href={href??"/shipments/"+shipment.id} className={waybill?"code":undefined} onClick={onNavigate}>
    {waybill??(signed&&withMethod?method+" · "+status:status)}
  </Link>;
}

export function CustomerShipmentHandover({shipment,locale,stamp,support,children,renderTracking}:ShipmentProps&{
  stamp:(value?:string)=>string;support?:ReactNode;children?:ReactNode;renderTracking:()=>ReactNode;
}) {
  const {copy}=customerFulfillmentCopy(locale);
  const {method,signed,onsite,handedAt,waybill,canTrack,status}=shipmentPresentation(shipment,locale);
  const destination=!shipment.pickup_receipt&&shipment.destination_snapshot;
  const timeLabel=onsite?copy("现场签收时间","Signed at the warehouse")
    :signed?copy("快递取件签收时间","Courier pickup time")
    :waybill?copy("交接给承运商","Handed to carrier"):copy("仓库交接时间","Warehouse handover");
  return <>
    <Panel title={signed?copy("取件签收记录","Pickup receipt"):copy("仓库交接","Warehouse handover")} badge={<Tag>{status}</Tag>}>
      {support}
      <dl className="location-facts">
        <div><dt>{copy("处置方式","Handling")}</dt><dd>{method}</dd></div>
        <div><dt>{timeLabel}</dt><dd>{stamp(handedAt)}</dd></div>
        {signed&&<div><dt>{copy("核对件数","Items checked")}</dt><dd>{shipment.pickup_receipt.item_count}</dd></div>}
        {!onsite&&shipment.carrier_code&&<div><dt>{copy("承运商代码","Carrier code")}</dt><dd className="code">{shipment.carrier_code}</dd></div>}
        {waybill&&<div><dt>{copy("运单号","Tracking number")}</dt><dd className="code">{waybill}</dd></div>}
        <div><dt>{copy("记录重量","Recorded weight")}</dt><dd>{shipment.weight_g==null?"—":shipment.weight_g+" g"}</dd></div>
        {destination&&<div><dt>{copy("目的地","Destination")}</dt><dd>{destination.recipient} · {destination.address}{destination.member_code?" · "+destination.member_code:""}</dd></div>}
      </dl>
      {children}
    </Panel>
    {canTrack&&renderTracking()}
  </>;
}
