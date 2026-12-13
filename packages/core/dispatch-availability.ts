import {guard} from "./common";

// Same customer-facing domestic defaults as the warehouse control panel.
// Null is unknown, not a permission. Never expose staff notes or policy history.
export const domesticDefaults={to_forwarder:true,return_to_seller:true,to_domestic_address:true} as const;
const pickupDefaults={customer_self_pickup:false,forwarder_pickup:false,customer_courier_pickup:false} as const;
export function availableChannelsSql(warehouse:string,pickup=false) {
  const entries=Object.entries(pickup ? pickupDefaults : domesticDefaults)
    .map(([name,enabled])=>"CASE WHEN COALESCE(ch."+name+","+enabled+") THEN '"+name+"' END").join(",");
  return "(SELECT array_remove(ARRAY["+entries+"]::text[],NULL) FROM warehouses wh_avail "+
    "LEFT JOIN warehouse_dispatch_channel_policies ch ON ch.warehouse_id=wh_avail.id WHERE wh_avail.id="+warehouse+
    " AND wh_avail.status='active' AND wh_avail.allow_dispatch)";
}
// A disagreement between physical location and intake warehouse is not proof.
export function itemWarehouseSql(location:string,parcel:string) {
  return "(CASE WHEN "+location+".warehouse_id IS NULL OR "+parcel+".warehouse_id IS NULL OR "+
    location+".warehouse_id="+parcel+".warehouse_id THEN COALESCE("+location+".warehouse_id,"+parcel+".warehouse_id) END)";
}
export function assertNewChannel(channels:string[]|null,action:string) {
  const channel=action==="forward_domestic"?"to_domestic_address":action;
  guard(channels?.includes(channel),"DISPATCH_CHANNEL_DISABLED","Verify the warehouse and available delivery options.",409);
}
