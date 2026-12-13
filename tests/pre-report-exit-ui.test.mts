import assert from "node:assert/strict";
import test from "node:test";
import {createElement} from "react";
import {renderToStaticMarkup} from "react-dom/server";
import {LocaleContext} from "../app/locale-context";
import {CustomerEarlyExit} from "../app/pre-report-exits";
import {commonChannels,enteredSeller,reviewedDisposition} from "../app/customer-delivery-options";
import {deliveryNotes,initialSellerReturn,SellerReturnInputs} from "../app/seller-return-inputs";

const seller={seller_id:"SHOP-009",seller_name:"Keqiao Textiles"};
const unit={code:"S-009",item_id:"unit",package_code:"P-31",reason_keys:["cancelled_before_inspection"],
  enabled_dispatch_channels:["return_to_seller","to_forwarder"]};
const destination={recipient:"原文 00958",phone:"13800001111",address:"深圳市宝安区转运路 A栋"};
const grant={id:"req",status:"approved_for_exit",item_codes:[unit.code],item_ids:[unit.item_id],
  reason:unit.reason_keys[0],exit_action:"return_to_seller",seller_identity:seller,can_withdraw:true,
  enabled_dispatch_channels:unit.enabled_dispatch_channels,destination_snapshot:destination};
function html(locale:"en-US"|"zh-CN",channels:string[]|null,request:Record<string,unknown>=grant) {
  return renderToStaticMarkup(createElement(LocaleContext.Provider,{value:{locale,saving:false,switchLocale:async()=>{}}},
    createElement(CustomerEarlyExit,{orderId:"order",units:[{...unit,enabled_dispatch_channels:channels}],fees:[],
      requests:[{...request,enabled_dispatch_channels:channels}],busy:false,refresh:()=>{}})));
}
test("Approved return UI shows reviewed seller and prepaid inputs, not an independent member field",()=>{
  for(const locale of ["en-US","zh-CN"] as const) {
    const content=html(locale,unit.enabled_dispatch_channels);
    assert.match(content,/name="seller_name"/);
    assert.match(content,/name="seller_id"/);
    assert.match(content,/SHOP-009/);
    assert.match(content,/Keqiao Textiles/);
    assert.match(content,/name="seller_prepaid"/);
    assert.match(content,locale==="zh-CN"?/与其他订单合并寄件/:/Combine with other orders/);
    assert.doesNotMatch(content,/name="member_code"/);
    const disabled=html(locale,["to_forwarder"]);
    assert.doesNotMatch(disabled,/value="return_to_seller"|name="seller_prepaid"|name="seller_id"/);
    assert.match(disabled,/value="to_forwarder"/);
    const missing=html(locale,null);
    assert.doesNotMatch(missing,/value="to_forwarder"|name="seller_prepaid"|name="seller_id"/);
    assert.match(missing,locale==="zh-CN"?/核对仓库/:/Check the warehouse/);
    assert.match(html(locale,[],{...grant,status:"needs_review"}),locale==="zh-CN"?/撤回申请/:/Withdraw request/);
  }
});

test("Intersection and instruction reuse the exact approved seller, destination and snapshot; no inferred membership",()=>{
  const both=[unit,{enabled_dispatch_channels:["to_forwarder","to_domestic_address"]}];
  assert.deepEqual(commonChannels(both),["to_forwarder"]);
  assert.deepEqual(commonChannels([...both,{enabled_dispatch_channels:null}]),[]);
  assert.deepEqual(commonChannels([...both,{enabled_dispatch_channels:["return_to_seller"]}]),[]);
  assert.deepEqual(commonChannels([]),[]);
  assert.deepEqual(enteredSeller(" SHOP-009 "," Keqiao Textiles "),seller);
  assert.deepEqual(reviewedDisposition(grant,"order","terms"),{item_id:"unit",order_id:"order",action:"return_to_seller",
    terms_version_id:"terms",destination,return_info:{...seller,requested_from_seller:true,customer_pays_shipping:true}});
  const forward={...grant,exit_action:"to_forwarder"};
  assert.deepEqual(reviewedDisposition(forward,"order","terms"),{item_id:"unit",order_id:"order",action:"to_forwarder",
    terms_version_id:"terms",destination});
  for(const change of [{enabled_dispatch_channels:[]},{item_ids:["a","b"]},{status:"withdrawn"},{can_withdraw:false}])
    assert.equal(reviewedDisposition({...grant,...change},"order","terms"),null);
  const address={address_book_id:"book",address_snapshot_id:"snap"};
  const stored=reviewedDisposition({...forward,destination_snapshot:{...destination,...address}},"order","terms");
  assert.deepEqual(stored,{item_id:"unit",order_id:"order",action:"to_forwarder",terms_version_id:"terms",...address});
  const legacy={...destination,member_code:"HISTORICAL"};
  assert.deepEqual(reviewedDisposition({...forward,destination_snapshot:legacy},"order","terms"),
    {item_id:"unit",order_id:"order",action:"to_forwarder",terms_version_id:"terms",destination:legacy});
});

test("Prepaid UI submits no verification flag or waiver and enforces real carrier, waybill and an unambiguous future deadline",()=>{
  const en=(_:string,value:string)=>value;
  const draft={...initialSellerReturn,prepaid:true,reference:"RMA-09",carrier:"sf_express",waybill:"SF9823221",deadline:"2099-06-01T12:30"};
  const form=renderToStaticMarkup(createElement(SellerReturnInputs,{draft,change:()=>{}}));
  assert.match(form,/name="waybill_no"/);assert.match(form,/name="carrier_code"/);
  assert.match(form,/name="return_deadline_at"/);assert.match(form,/name="seller_return_ref"/);
  const body=deliveryNotes(draft,true,en);
  assert.equal(Date.parse(body.prepaid_label_info!.return_deadline_at),Date.parse(draft.deadline));
  assert.deepEqual(body,{prepaid_label_info:{carrier_code:"sf_express",waybill_no:"SF9823221",
    return_deadline_at:body.prepaid_label_info!.return_deadline_at,seller_return_ref:"RMA-09"}});
  for(const bad of [{carrier:""},{waybill:""},{deadline:""},{deadline:"2000-01-01T11:00"}])
    assert.throws(()=>deliveryNotes({...draft,...bad},true,en));
  assert.deepEqual(deliveryNotes(draft,false,en),{});
});
