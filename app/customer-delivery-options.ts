import type { Row } from "./ui";

const domestic=["return_to_seller","to_forwarder","to_domestic_address"];
export function commonChannels(items:Row[]) {
  if(!items.length)return [];
  return domestic.filter(channel=>items.every(row=>Array.isArray(row.enabled_dispatch_channels)&&
    row.enabled_dispatch_channels.includes(channel)));
}
export const pickupMethods=["customer_self_pickup","forwarder_pickup","customer_courier_pickup"] as const;
export type PickupMethod=typeof pickupMethods[number];
export function isPickupMethod(value:string):value is PickupMethod {
  return pickupMethods.some(c=>c===value);
}
// Pickup requires a proven common physical warehouse, not just equal switches.
export function availableDeliveryMethods(items:Row[]) {
  const site=items[0]?.pickup_warehouse_id;
  const pickup=site && items.every(i=>i.pickup_warehouse_id===site) ?
    pickupMethods.filter(m=>items.every(i=>Array.isArray(i.enabled_pickup_channels)&&i.enabled_pickup_channels.includes(m))) : [];
  return [...commonChannels(items),...pickup];
}
export function exitChannel(action:string) {
  return action==="forward_domestic"?"to_domestic_address":action;
}
export function enteredSeller(id:string,name:string) {
  return {...(id.trim()?{seller_id:id.trim()}:{}),...(name.trim()?{seller_name:name.trim()}:{})};
}
export function approvedAddress(dest:Row) {
  return dest.address_snapshot_id
    ?{address_book_id:dest.address_book_id,address_snapshot_id:dest.address_snapshot_id}
    :{destination:dest};
}
// Keep the approved address text, seller identity and client-selected
// channel together. Do not parse, append or independently edit member IDs.
export function reviewedDisposition(row:Row,orderId:string,termsId:string) {
  const action=exitChannel(row.exit_action);
  if(row.status!=="approved_for_exit"||row.reason!=="cancelled_before_inspection"||row.item_ids?.length!==1||
    !row.can_withdraw||!row.destination_snapshot||!termsId||!commonChannels([row]).includes(action))return null;
  return {order_id:orderId,item_id:row.item_ids[0],terms_version_id:termsId,action,
    ...approvedAddress(row.destination_snapshot),
    ...(action==="return_to_seller"?{return_info:{
      ...row.seller_identity,requested_from_seller:true,customer_pays_shipping:true,
      ...(row.return_deadline_at?{deadline:new Date(row.return_deadline_at).toISOString()}:{})
    }}:{})};
}
