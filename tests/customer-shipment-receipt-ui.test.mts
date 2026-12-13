import assert from "node:assert/strict";
import test from "node:test";
import {createElement} from "react";
import {renderToStaticMarkup} from "react-dom/server";
import {CustomerShipmentHandover,CustomerShipmentLink,shipmentPresentation} from "../app/customer-shipment-receipt";

const shipment={id:"out-01",action:"to_domestic_address",shipped_at:"2026-12-01T21:01:03Z",state:"shipped",weight_g:1540};
const signed_at="2026-12-01T21:01:01Z";
const destination_snapshot={recipient:"原收件人",address:"广东省深圳市",member_code:"MB-900"};
const en="en-US",zh="zh-CN";
function render(row:Record<string,unknown>,locale:typeof en|typeof zh) {
  let calls=0;
  const props={shipment:row,locale};
  const detail=renderToStaticMarkup(createElement(CustomerShipmentHandover,{
    ...props,stamp:value=>String(value),support:"Contact-Support",children:"Sample-S0823",
    renderTracking:()=>{calls++;return "Tracking-Component";},
  }));
  const link=renderToStaticMarkup(createElement(CustomerShipmentLink,{...props,onPreview:()=>{}}));
  const scoped=renderToStaticMarkup(createElement(CustomerShipmentLink,{...props,href:"/orders/ABC/shipments/out-01"}));
  return {detail,link,scoped,calls};
}
for(const [channel,english,chinese] of [
  ["customer_self_pickup","Customer or delegate pickup","客户或授权人自提"],
  ["forwarder_pickup","Consolidator pickup","集运商到仓提货"],
] as const) {
  test(channel+": scoped receipt in both languages, no tracking mount or carrier action",()=>{
    for(const locale of [en,zh] as const) {
      // A stale waybill or capability flag must never turn a signed walk-in
      // receipt into a tracking request.
      const row={...shipment,pickup_receipt:{channel,signed_at,item_count:2},tracking_available:true,
        tracking_norm:"Unrelated-waybill",carrier_code:"Other-carrier",destination_snapshot,
        pickup_authorization_code:"Private-code",evidence_ids:["Media-id"]};
      const {detail,link,scoped,calls}=render(row,locale);
      assert.equal(calls,0);
      assert.ok(detail.includes(locale===en?english:chinese));
      assert.ok(detail.includes(locale===en?"Signed for at the warehouse":"已现场签收"));
      assert.ok(detail.includes(locale===en?"Items checked":"核对件数"));
      assert.ok(detail.includes(signed_at));
      assert.match(detail,/<dd>2<\/dd>/);
      assert.match(detail,/Contact-Support/);
      assert.match(detail,/Sample-S0823/);
      assert.match(link,/href="\/shipments\/out-01"/);
      assert.match(scoped,/href="\/orders\/ABC\/shipments\/out-01"/);
      assert.doesNotMatch(detail+link+scoped,/Tracking|carrier|运单|承运商|Other-carrier|Unrelated-waybill|原收件人|Private-code|Media-id|<button|21:01:03/);
    }
  });
}

test("customer-arranged courier shows actual waybill, separates collection from delivery and opens live tracking only with a tracker",()=>{
  for(const locale of [en,zh] as const) {
    const row={...shipment,pickup_receipt:{channel:"customer_courier_pickup",signed_at,item_count:1},
      tracking_available:true,tracking_norm:"ZTO66PKZ001",carrier_code:"zto",destination_snapshot};
    const {detail,link,calls}=render(row,locale);
    assert.equal(calls,1);
    assert.match(link,/button.+ZTO66PKZ001/);
    assert.match(detail,/zto.+ZTO66PKZ001/);
    assert.ok(detail.includes(locale===en?"Customer-arranged courier pickup":"客户预约快递上门取件"));
    assert.ok(detail.includes(locale===en?"Collected by courier":"快递已取件"));
    assert.doesNotMatch(detail,/原收件人|Delivered|已送达/);
    const closed=render({...row,tracking_available:false},locale);
    assert.equal(closed.calls,0);
    assert.match(closed.link,/href="\/shipments\/out-01".+ZTO66PKZ001/);
    assert.doesNotMatch(closed.link,/button/);
    assert.equal(render({...row,tracking_norm:null},locale).calls,0);
  }
});

test("ordinary dispatch, return and older records retain destinations and do not infer pickup",()=>{
  for(const [action,method] of [["to_forwarder","Send to freight forwarder"],["to_domestic_address","Send to a domestic address"],["return_to_seller","Return to seller"]]) {
    const row={...shipment,action,state:"returned",pickup_receipt:null,tracking_norm:"LEGACY01",tracking_available:true,destination_snapshot};
    const {detail,calls}=render(row,en);
    assert.equal(calls,1);
    assert.ok(detail.includes(method));
    assert.match(detail,/原收件人 · 广东省深圳市 · MB-900/);
    assert.match(detail,/Returned to warehouse/);
    assert.doesNotMatch(detail,/Pickup receipt/);
  }
  const legacy=render({...shipment,tracking_norm:null,destination_snapshot},en);
  assert.equal(legacy.calls,0);
  assert.match(legacy.detail,/Warehouse handover recorded/);
  assert.doesNotMatch(legacy.detail+legacy.link,/pickup|Signed for|Handed to carrier|<button|Packing/i);
  const packed=render({...shipment,shipped_at:null,state:"packed",tracking_norm:"PREPARED",tracking_available:true},zh);
  assert.doesNotMatch(packed.link,/href|button|PREPARED/);
  assert.match(packed.link,/打包中/);
  assert.equal(packed.calls,0);
  assert.equal(shipmentPresentation({...shipment,pickup_receipt:{channel:"unrecognized",signed_at},tracking_available:true,tracking_norm:"UNKNOWN"},en).canTrack,false);
});
