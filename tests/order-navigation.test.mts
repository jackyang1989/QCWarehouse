import assert from "node:assert/strict";
import { test } from "node:test";
import {measurementPointChanges,taskMatchesInstructionScope,type ScopedTaskCandidate} from "../packages/core/instruction-scope";
import {confirmedInstructionSpecs,instructionTarget,linesForInstruction,missingComparisonPosition,instructionChargeIsOpen,isOpenSample,linkedMismatch,orderActionTarget} from "../app/order-action-targets";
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

test("UX-C04: each customer action targets the exact current object, never the only unrelated mismatch",()=>{
  for(const [kind,prefix] of [["parcel_discrepancy","parcel-discrepancy"],["sample_mismatch","sample-mismatch"],["instruction","instruction"]]) {
    assert.equal(orderActionTarget({kind,id,order_public_no:order}),`/orders/${order}#${prefix}-${id}`);
    assert.equal(orderActionTarget({kind,id:id+"?token=other",order_public_no:order}),"/actions");
    assert.equal(orderActionTarget({kind,id,order_public_no:"//other.invalid/"}),"/actions");
  }
  assert.equal(orderActionTarget({kind:"support",id,order_public_no:order}),null);
  const current={id,revision:8,state:"on_hold"};
  const position={id:advice,item_id:tracker,in_scope:true,mismatch_pending:true,
    declared_fields:{mismatch_note:"Earlier evidence",accepted_mismatch:true}};
  const exception={order_id:id,state:"waiting_customer",category:"receipt_mismatch",details:{expected_item_id:advice,item_id:tracker}};
  const detail={kind:"ticket",order:current,exception};
  const scope={order:current,positions:[position]};
  assert.equal(linkedMismatch(detail,scope),position,"a new current block is not hidden by a previous acceptance");
  assert.equal(isOpenSample({...position,mismatch_pending:false},current.state),false);
  for(const bad of [{order_id:tracker},{state:"closed"},{category:"payment_refund"},{details:{}},
    {details:{expected_item_id:advice,item_id:id}},{details:{item_id:tracker}}])
    assert.equal(linkedMismatch({...detail,exception:{...exception,...bad}},scope),undefined);
  assert.equal(linkedMismatch(detail,{...scope,order:{...current,revision:7}}),undefined);
  assert.equal(linkedMismatch(detail,{...scope,positions:[position,position]}),undefined);
  assert.equal(linkedMismatch(detail,{...scope,positions:[{...position,mismatch_pending:false}]}),undefined);
});

test("UX-C04: only a current confirmed charge and exact quote revision can expose checkout",()=>{
  const due={status:"awaiting_payment",charge_payment_state:"open",supplemental_charge_item_id:id,charge_quote_revision:4};
  assert.equal(instructionChargeIsOpen(due),true);
  for(const state of ["processing","settled","expired","unavailable",null])
    assert.equal(instructionChargeIsOpen({...due,charge_payment_state:state}),false);
  for(const bad of [{charge_quote_revision:0},{charge_quote_revision:undefined},{charge_quote_revision:"1"},
    {charge_quote_revision:2.5},{charge_voided_at:"2026-12-13"},{charge_paid_payment_id:tracker},
    {payment_confirmed_at:"2026-12-13"},{status:"cancelled"},{supplemental_charge_item_id:null}])
    assert.equal(instructionChargeIsOpen({...due,...bad}),false);
});

test("UX-C04: specification choices are confirmed on this order and match an explicit service group",()=>{
  const one={id:"v1",status:"confirmed",order_id:id,service_group_id:tracker};
  const two={...one,id:"v2",service_group_id:advice};
  const rows=[one,two,{...one,id:"draft",status:"draft"},{...one,id:"history",order_id:advice}];
  assert.deepEqual(confirmedInstructionSpecs(rows,id,{service_group_id:tracker}),[one]);
  assert.deepEqual(confirmedInstructionSpecs(rows,id,{}),[one,two]);
  assert.deepEqual(confirmedInstructionSpecs(undefined,id,{}),[]);
});

test("UX-C04: instruction selectors use only live targets from the current order, never a neighboring item",()=>{
  const lines=[
    {id:"a",service:"inspection",options:{service_group_id:"ga"},attributes:{module_coverages:[
      {module_code:"M01",coverage_qty:0},{module_code:"M02",coverage_qty:1}]}},
    {id:"b",service:"compare",options:{service_group_id:"gb"}},
    {id:"c",service:"reference_match"},{id:"removed",service:"inspection"},
  ];
  const items=[
    {id:"item",order_line_id:"a",in_scope:true,declared_fields:{sku_code:"SAME"}},
    {id:"adjacent",order_line_id:"b",in_scope:true,declared_fields:{sku_code:"SAME"}},
    {id:"golden",order_line_id:"c",in_scope:true},{id:"old",order_line_id:"removed",in_scope:false},
  ];
  assert.deepEqual(linesForInstruction(lines,items,"comparison_group"),[lines[1],lines[2]]);
  assert.deepEqual(linesForInstruction(lines,items,"module"),[lines[0]]);
  assert.deepEqual(linesForInstruction(lines,items,"service_group"),lines.slice(0,2));
  for(const scope of ["service_group","order_line","comparison_group","module","expected_item"]) {
    assert.equal(instructionTarget(lines,items,{target_scope_type:scope}),null);
  }
  const exact={target_scope_type:"expected_item",order_line_id:"a",expected_item_id:"item",target_sku_ref:"SAME"};
  assert.deepEqual(instructionTarget(lines,items,exact),exact);
  assert.equal(instructionTarget(lines,items,{...exact,expected_item_id:"adjacent"}),null);
  assert.equal(instructionTarget(lines,items.slice(1),exact),null);
  assert.equal(instructionTarget(lines,items,{...exact,target_sku_ref:"GONE"}),null);
  const group={target_scope_type:"service_group",order_line_id:"a",service_group_id:"ga"};
  assert.deepEqual(instructionTarget(lines,items,group),group);
  assert.equal(instructionTarget(lines,items,{...group,service_group_id:"gb"}),null);
  const module={target_scope_type:"module",order_line_id:"a",target_module_code:"M02"};
  assert.deepEqual(instructionTarget(lines,items,module),module);
  assert.equal(instructionTarget(lines,items,{...module,target_module_code:"M01"}),null);
  assert.equal(instructionTarget(lines,items,{...module,order_line_id:"b"}),null);
  assert.equal(instructionTarget(lines,items,{target_scope_type:"order",order_line_id:"a"}),null);
  const direct={id:"d",order_id:id,status:"confirmed"};
  const grouped={...direct,id:"g",service_group_id:"ga"};
  assert.deepEqual(confirmedInstructionSpecs([direct,grouped],id,{target_scope_type:"order"}),[direct]);
  assert.deepEqual(confirmedInstructionSpecs([direct,grouped],id,group),[grouped]);
});

test("UX-C04: scoped task and point matching keeps module, size, SKU and physical position independent",()=>{
  const task={order_line_id:"line",compiled_modules:["M02"],line_service_group_id:"group",
    expected_item_id:"item",declared_sku_code:"SAME",member_expected_item_ids:[],member_sku_codes:[]} as unknown as ScopedTaskCandidate;
  const selection={target_scope_type:"module",target_module_code:"M02",order_line_id:"line"};
  assert.equal(taskMatchesInstructionScope(task,selection),true);
  assert.equal(taskMatchesInstructionScope({...task,compiled_modules:["M01"]},selection),false);
  assert.equal(taskMatchesInstructionScope(task,{...selection,order_line_id:null}),false);
  assert.equal(taskMatchesInstructionScope(task,{target_scope_type:"expected_item",expected_item_id:"other",target_sku_ref:"SAME"}),false);
  assert.equal(taskMatchesInstructionScope(task,{target_scope_type:"service_group",service_group_id:"other"}),false);
  const first={point_code:"chest",sku_ref:"T",size_label:"M",item_index:1,target_value:52,row_id:"r1"};
  const other={...first,item_index:2};
  const large={...first,size_label:"L"};
  const otherSku={...first,sku_ref:"U"};
  const sleeve={...first,point_code:"sleeve"};
  const changes=measurementPointChanges([first,other,large,otherSku,sleeve],
    [otherSku,{...large,row_id:"reordered"},other,{...first,target_value:54},{...first,point_code:"length"}]);
  assert.deepEqual(changes.map(r=>[r.change,r.point]),[["modified","chest"],["added","length"],["removed","sleeve"]]);
  assert.deepEqual(changes[0].previous,first);
  assert.equal(measurementPointChanges([{pom_code:"chest",target:1}],[{pom_code:"chest",target:2}])[0].change,"modified");
});

test("UX-C04: only a same-order shortage with a unique missing comparison position offers conversion",()=>{
  const order={id,state:"awaiting_samples",revision:2};
  const exception={order_id:id,state:"waiting_customer",details:{discrepancy_type:"shortage"}};
  const positions=[0,1,2].map(index=>({service:"compare",line_id:advice,id:"p"+index,
    in_scope:true,item_id:index===2?null:"received"+index}));
  const target=(exc:Record<string,unknown>,rows:Record<string,unknown>[]=positions)=>
    missingComparisonPosition({order,exception:exc},{order,positions:rows});
  assert.equal(target(exception)?.id,"p2");
  assert.equal(target({...exception,order_id:tracker}),undefined);
  assert.equal(target({...exception,state:"resolved"}),undefined);
  assert.equal(target({...exception,details:{discrepancy_kind:"damaged_outer"}}),undefined);
  assert.equal(target({...exception,details:{discrepancy_type:"shortage",expected_item_id:"p1"}}),undefined);
  assert.equal(target(exception,[...positions,{service:"inspection",in_scope:true,line_id:tracker}]),undefined);
  assert.equal(target(exception,positions.map(p=>({...p,item_id:null}))),undefined);
});
