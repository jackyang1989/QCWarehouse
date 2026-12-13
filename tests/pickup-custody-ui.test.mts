import assert from "node:assert/strict";
import test from "node:test";
import {createElement,type ReactElement} from "react";
import {renderToStaticMarkup} from "react-dom/server";
import {LocaleContext} from "../app/locale-context";
import {availableDeliveryMethods,pickupMethods} from "../app/customer-delivery-options";
import {AppointmentFields,buildAppointment,CancelBooking,CartonPass,emptyAppointment} from "../app/pickup-appointments";
import {PickupEvidenceFields,pickupEvidence} from "../app/warehouse-pickup";

const [self,forward,courier]=pickupMethods;
const draft={...emptyAppointment,name:" Test Collector ",phone:"+12345678",from:"2096-06-01T10:00",
  until:"2096-06-01T11:00",arranged:true,courier:"zto",forwarder:" Test Forwarder "};
const copy=(_:string,en:string)=>en;
function html(locale:"en-US"|"zh-CN",child:ReactElement) {
  return renderToStaticMarkup(createElement(LocaleContext.Provider,{value:{locale,saving:false,switchLocale:async()=>{}}},child));
}

test("SHP-04 | offer only intersecting pickup methods in a single verified warehouse; never infer approval",()=>{
  const eligible={enabled_dispatch_channels:["return_to_seller"],enabled_pickup_channels:[...pickupMethods],pickup_warehouse_id:"A"};
  assert.deepEqual(availableDeliveryMethods([]),[]);
  assert.deepEqual(availableDeliveryMethods([eligible]),["return_to_seller",...pickupMethods]);
  assert.deepEqual(availableDeliveryMethods([eligible,{...eligible,enabled_pickup_channels:[forward]}]),["return_to_seller",forward]);
  for(const other of [{pickup_warehouse_id:"B"},{pickup_warehouse_id:null},{enabled_pickup_channels:null},{enabled_pickup_channels:[]}])
    assert.deepEqual(availableDeliveryMethods([eligible,{...eligible,...other}]),["return_to_seller"]);
  assert.deepEqual(availableDeliveryMethods([{enabled_pickup_channels:[self]}]),[]);
});

test("SHP-04 | appointment uses local offset, requires a named collector and consent, excludes stale method fields",()=>{
  for(const method of pickupMethods) {
    const data=buildAppointment(method,draft,copy);
    assert.equal(data.person_name,"Test Collector");
    assert.equal(data.customer_arranged,true);
    assert.equal(data.carrier_code,method===courier?"zto":undefined);
    assert.equal(data.forwarder_name,method===forward?"Test Forwarder":undefined);
    assert.equal(Date.parse(data.starts_at),Date.parse(draft.from));
    assert.equal(Date.parse(data.expires_at),Date.parse(draft.until));
    assert.match(data.starts_at,/[+-]\d\d:\d\d$/);
    for(const change of [{phone:"+1234"},{arranged:false},{name:"   "},{from:draft.until},{until:"2000-01-01T09:00"},
      {from:"2096-02-30T10:00"}])
      assert.throws(()=>buildAppointment(method,{...draft,...change},copy));
  }
  assert.throws(()=>buildAppointment("return_to_seller",draft,copy));
  assert.throws(()=>buildAppointment(forward,{...draft,forwarder:" "},copy));
  assert.throws(()=>buildAppointment(courier,{...draft,courier:""},copy));
});

test("SHP-04 | localized booking and staff controls distinguish in-person receipt from actual courier waybill",()=>{
  const form=new FormData();
  for(const [key,value] of Object.entries({pickupName:"Test Collector",pickupCode:"synthetic",pickupLast4:"5678",
    pickupCount:"2",pickupScans:"S-123\nS-456",pickupCompany:"Test Forwarder",pickupCarrier:"zto",pickupTracking:"ZTO123456"}))
    form.set(key,value);
  assert.equal(pickupEvidence(form,self).identity_checked,false);
  assert.equal(pickupEvidence(form,self).signature_confirmed,false);
  form.set("pickupIdentity","on");
  form.set("pickupSigned","on");
  for(const method of pickupMethods) {
    const scan=pickupEvidence(form,method);
    assert.deepEqual(scan.scanned_item_codes,["S-123","S-456"]);
    assert.equal(scan.counted_items,2);
    assert.ok(scan.identity_checked && scan.signature_confirmed);
    assert.equal(scan.external_channel,"authorized_pickup");
    assert.equal(scan.pickup_forwarder_name,method===forward?"Test Forwarder":undefined);
    assert.equal(scan.tracking_no,method===courier?"ZTO123456":undefined);
    assert.equal(scan.carrier_code,method===courier?"zto":undefined);
    assert.ok(!("actual_shipping_cost_cny_cents" in scan));
    for(const locale of ["zh-CN","en-US"] as const) {
      const book=html(locale,createElement(AppointmentFields,{method,draft:emptyAppointment,change:()=>{}}));
      const staff=html(locale,createElement(PickupEvidenceFields,{method}));
      for(const field of ["pickup_person","pickup_contact","pickup_start","pickup_end","customer_arranged"])
        assert.ok(book.includes('name="'+field+'"'));
      for(const field of ["pickupName","pickupLast4","pickupCode","pickupScans","pickupCount","pickupIdentity","pickupSigned"])
        assert.ok(staff.includes('name="'+field+'"'));
      assert.match(staff,/type="password"/);
      assert.match(book,locale==="zh-CN"?/不会代叫快递/:/does not book a courier/);
      assert.match(staff,locale==="zh-CN"?/不上传身份证件/:/not ID documents/);
      assert.equal(book.includes('name="pickup_forwarder"'),method===forward);
      assert.equal(staff.includes('name="pickupCompany"'),method===forward);
      assert.equal(book.includes('name="pickup_carrier"'),method===courier);
      assert.equal(staff.includes('name="pickupTracking"'),method===courier);
    }
  }
  assert.throws(()=>pickupEvidence(form,"to_domestic_address"));
  assert.equal(html("zh-CN",createElement(PickupEvidenceFields,{method:"to_domestic_address"})),"");
});

test("SHP-04 | passes are not pre-rendered; expiry, replacement, partial cancellation and payment holds stay distinct",()=>{
  const pass={carton_id:"carton",action:"issue",id:"private-pass",code:"never-render-this"};
  const booking={appointment_id:"binding",expires_at:"2096-06-01T11:00:00Z",passes:[pass]};
  const view=(data:Record<string,unknown>)=>html("en-US",createElement(CartonPass,{booking:data,jobId:"job",
    cartonId:"carton",reload:()=>{}}));
  const current=view(booking);
  assert.match(current,/Show this carton/);
  assert.match(current,/Revoke this carton/);
  assert.doesNotMatch(current,/private-pass|never-render-this/);
  const expired=view({...booking,expires_at:"2000-01-01T00:00:00Z"});
  assert.match(expired,/Reschedule/);
  assert.doesNotMatch(expired,/Show this carton|<button/);
  const revoked=view({...booking,passes:[{...pass,action:"revoke"}]});
  assert.match(revoked,/Issue one-time/);
  assert.doesNotMatch(revoked,/Show this carton/);
  const visible=(state:string)=>html("en-US",createElement(CancelBooking,{entry:{pickup:booking,receivables:[{state}]},cancelled:()=>{}}));
  assert.match(visible("paid"),/Signed handovers stand.*not automatic refund/);
  for(const state of ["processing","partially_paid","disputed","refunding","refunded","partially_refunded"]) {
    assert.match(visible(state),/contact support/);
    assert.doesNotMatch(visible(state),/name="reason"/);
  }
});
