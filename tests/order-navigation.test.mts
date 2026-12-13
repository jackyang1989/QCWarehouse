import assert from "node:assert/strict";
import { test } from "node:test";
import {
  customerLinks, customerOrderQuery, fromOrders, isPublishedOrderReport,
  orderNumberFrom, scopedReportOrder, staffOrderQuery, staffTrackerRef,
} from "../app/order-navigation";

const order="QW261213701";
const id="5bfc7cb9-7d63-4841-9560-fa7bf176111f";
const tracker="ceb0ac3e-a0ef-4802-80d1-d8a7e9ab77ed";
const advice="cb419a9c-f523-4c2f-a18d-41c34f267211";
const query=(path:string)=>new URL(path,"https://local.invalid").searchParams;
const encoded=(value:unknown)=>Buffer.from(JSON.stringify(value)).toString("base64url");

test("UX-C03: scoped parcel, physical item and both report paths preserve only the original order filters",()=>{
  const filters=customerOrderQuery(new URLSearchParams("q=SKU+蓝色-08&state=inspecting&page=3&token=discard&panel=ignore"));
  const links=customerLinks(order,filters);
  for(const path of [links.detail,links.onOrder("/orders/"+order+"/parcels"),links.legacyReport,
    links.onOrder("/orders/"+order+"/report/versions/2"),links.businessReports,links.parcel(advice),links.item("S-A12345")]) {
    assert.doesNotMatch(path,/token|discard|panel|ignore/);
    const restored=customerOrderQuery(fromOrders(query(path)));
    assert.deepEqual(Object.fromEntries(new URLSearchParams(restored)),{q:"SKU 蓝色-08",state:"inspecting",page:"3"});
    assert.equal(customerLinks(order,restored).list,"/orders?"+filters);
  }
  assert.equal(scopedReportOrder(query(links.businessReports)),order);
  assert.equal(orderNumberFrom(query(links.parcel(advice))),order);
  assert.equal(orderNumberFrom(query(links.item("S-A12345"))),order);
  assert.equal(links.onOrder("/orders/"+order+"#scope-"+id),links.detail+"#scope-"+id);
  const sku=customerOrderQuery(new URLSearchParams({q:"A+01/XL",state:"awaiting_samples",page:"2"}));
  const skuReturn=customerOrderQuery(fromOrders(query(customerLinks(order,sku).businessReports)));
  assert.deepEqual(Object.fromEntries(new URLSearchParams(skuReturn)),{q:"A+01/XL",state:"awaiting_samples",page:"2"});
});

test("UX-C03: no arbitrary return locations, nested private state or duplicate filter interpretation",()=>{
  const links=customerLinks(order,"q=agent%40example.invalid&checkout=returned&session=discard&state=special&page=10001");
  assert.equal(links.list,"/orders");
  for(const raw of ["//bad.invalid","https://bad.invalid","/orders/"+order+"/../account","/orders/"+order+"?token=bad",
    "/orders/"+order+"/report/versions/0","/orders/"+order+"/payment#id"]) assert.equal(links.onOrder(raw),links.detail);
  assert.equal(customerOrderQuery(new URLSearchParams("q=a&q=b&state=queued&state=closed&page=0")),"");
  assert.equal(customerOrderQuery(new URLSearchParams("q=SKU%26secret%3Dabc")),"");
  assert.equal(customerOrderQuery(fromOrders(new URLSearchParams("from_orders=q%3Da&from_orders=q%3Db"))),"");
  assert.equal(orderNumberFrom(new URLSearchParams("from_order=//bad.invalid")),"");
});

test("UX-C03: dedicated report navigation never matches a similarly numbered order, a draft or a revoked release",()=>{
  const row={order_public_no:order,report_code:"RP-C03",latest_release:{release_id:id,published_at:"2026-12-13T12:00:00Z"},
    release_lifecycle_status:"valid"};
  assert.equal(isPublishedOrderReport(row,order),true);
  assert.equal(isPublishedOrderReport({...row,release_lifecycle_status:"under_revision"},order),true);
  for(const other of [{...row,report_code:order,order_public_no:order+"0"},{...row,order_public_no:order.slice(0,-1)},
    {...row,latest_release:null},{...row,latest_release:{release_id:id}},{...row,release_lifecycle_status:"revoked"},
    {...row,release_lifecycle_status:"draft"}]) assert.equal(isPublishedOrderReport(other,order),false);
  for(const raw of ["reference="+order,"exact_order=1","exact_order=0&reference="+order,
    "exact_order=1&reference="+order+"&reference="+order,"exact_order=1&exact_order=1&reference="+order,
    "exact_order=1&reference="+order+"%2Fpayment"]) {
    const selected=scopedReportOrder(new URLSearchParams(raw));
    assert.equal(selected,"");
    assert.equal(isPublishedOrderReport(row,selected),false);
  }
});

test("UX-C03: staff returns retain valid date, queue and cursor fields and omit contact searches or non-canonical cursors",()=>{
  const body={at:"2026-12-13T09:00:00.123456Z",id,filter:"a".repeat(64)};
  const good={query:order,state:"inspecting",test:"test",from:"2026-12-01",to:"2026-12-13",exception:"1",cursor:encoded(body)};
  const outbound=staffOrderQuery(new URLSearchParams({...good,token:"private",limit:"30",href:"/other"}));
  const restored=staffOrderQuery(fromOrders(new URLSearchParams({from_orders:outbound.toString()})));
  assert.deepEqual(Object.fromEntries(restored),good);
  for(const tag of ["@QCW-9A34@", "@91320@"]) {
    const filters={...good,query:tag};
    const route=staffOrderQuery(new URLSearchParams(filters)).toString();
    assert.deepEqual(Object.fromEntries(staffOrderQuery(fromOrders(new URLSearchParams({from_orders:route})))),filters);
  }
  for(const fields of [{query:"prefix @QCW-9A34@ address"}, {query:"agent@example.invalid"},{query:"a\n12345"},{from:"2026-02-30"},{from:"2027-01-01"},
    {state:"bad"},{test:"other"},{cursor:"unknown"},{cursor:encoded({...body,token:"private"})},
    {cursor:encoded({...body,at:"2026-02-30T09:00:00.000000Z"})},{cursor:encoded({...body,id:"not-an-id"})}]) {
    const safe=staffOrderQuery(new URLSearchParams({...good,...fields}));
    assert.equal(safe.has("cursor"),false);
    assert.doesNotMatch(safe.toString(),/example|private|bad|other|2026-02-30/);
  }
});

test("UX-C03: order-bound tracking reference fits the existing object-summary contract with or without a notice",()=>{
  const ref=staffTrackerRef(id,advice,tracker);
  assert.equal(ref,"tracker:"+id+":"+advice+":"+tracker);
  assert.ok(ref.length<=120);
  assert.equal(staffTrackerRef(id,null,tracker),"tracker:"+id+":-:"+tracker);
});
