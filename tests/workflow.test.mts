import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { createHash, createHmac, generateKeyPairSync, randomBytes, randomUUID, sign } from "node:crypto";
import { createRequire } from "node:module";
import { after, before, test } from "node:test";
import sharp from "sharp";
import Stripe from "stripe";
import { assertCoreCoverage, assertCoreResponse } from "./core-responses";
import { canOpenStaffPage, customerDestination, resolvePortalRoute, staffDestination, staffTabs } from "../packages/core/portal-routes";
import { assertIdempotencyContract, authorizeOwnerBootstrap } from "../packages/core/authz-contract";
import { resetTestPublicSchema } from "./_helpers/reset-public-schema";
import { extractPdfText, inspectPdf } from "./_helpers/pdf-inspection";

const target=process.env.TEST_DATABASE_URL;
assert(target,"Set TEST_DATABASE_URL to an isolated qcw_test database.");
const targetUrl=URL.parse(target);
assert(targetUrl && ["postgres:","postgresql:"].includes(targetUrl.protocol),"Expected a PostgreSQL test URL.");
const databaseName=decodeURIComponent(targetUrl.pathname.slice(1));
assert(/^qcw_test(?:-[a-z0-9-]+)?$/.test(databaseName),"Use a dedicated qcw_test database.");
const appDatabase=process.env.DATABASE_URL?URL.parse(process.env.DATABASE_URL):null;
assert.notEqual(databaseName,appDatabase&&decodeURIComponent(appDatabase.pathname.slice(1)),
  "The test database must be separate from the application database.");
process.env.DATABASE_URL=target;
process.env.QCW_DEMO="1";
process.env.NODE_ENV="test";
const origin=new URL(process.env.APP_URL??"http://localhost:3000").origin;
const {handle}=await import("../packages/core/http");
const {pool,transaction}=await import("../packages/db");
const {expireCheckout,scheduleCheckoutExpirations}=await import("../packages/core/payments");
const {workOnce}=await import("../packages/core/worker");
const {syncTrackingOnce}=await import("../packages/core/logistics");
const {encryptSecret,decryptSecret,passwordHash}=await import("../packages/core/auth");
const {businessDeadline}=await import("../packages/core/orders");
// Use a separate range from generated five-digit production-style codes.
let fixtureSampleSequence=10_000_000;
const newSampleCode=()=>`S${fixtureSampleSequence++}`;

before(async()=>{
  const actual=await pool.query<{name:string}>("select current_database() name");
  assert.equal(actual.rows[0].name,databaseName,"Connected to a different database than expected.");
  await resetTestPublicSchema(pool);
  for(const args of [["--env-file-if-exists=.env","scripts/migrate.mjs"],["--env-file-if-exists=.env","--import","tsx","scripts/demo.ts"]])
    execFileSync(process.execPath,args,{env:process.env,stdio:"pipe"});
  await pool.query(readFileSync(new URL("./shadow-categories.sql",import.meta.url),"utf8"));
  await pool.query("delete from verification_challenges where target_email::text = any($1::text[])",[
    ["receiving","inspector","reviewer","admin"].map(name=>name+"@qcw.test")
  ]);
});
after(()=>pool.end());
const { archivedOrderScenario, historicalTemplateRates, historicalSkuVersion } = await import("./_helpers/archived-orders");

class Client {
  readonly replayHistoricalOrder = archivedOrderScenario(() => this.jar.get("session"), this.fetch.bind(this));
  private jar=new Map<string,string>();
  seedArchivedTariff(sku:string,rules:Parameters<typeof historicalSkuVersion>[2]) {
    return historicalSkuVersion(this.jar.get("session"),sku,rules);
  }
  sessionHash() {
    const secret=this.jar.get("session");
    assert(secret,"Sign in before referencing the session.");
    return createHash("sha256").update(secret).digest("hex");
  }
  async fetch(path:string,body?:unknown,method=body===undefined?"GET":"POST",expected=200,key=randomUUID()) {
    const multipart=body instanceof FormData;
    const rawBinary=body instanceof Uint8Array;
    const csrf=this.jar.get("qcw_csrf");
    const req=new Request(origin+"/api/v1"+path,{method,headers:{
      cookie:[...this.jar].map(([k,v])=>k+"="+v).join("; "),
      ...(method!=="GET"?{origin,"Idempotency-Key":key,...(csrf?{"x-csrf-token":csrf}:{}),...(!multipart&&!rawBinary?{"content-type":"application/json"}:rawBinary?{"content-type":"image/png"}:{})}:{})
    },...(body!==undefined?{body:multipart?body:rawBinary?new Uint8Array(body):JSON.stringify(body)}:{})});
    const response=await handle(req,path.split("?")[0]);
    for(const c of response.headers.getSetCookie()) {
      const match=c.match(/^([^=]+)=([^;]*)/);
      if(match)this.jar.set(match[1],match[2]);
    }
    if(response.status===303&&expected===303) return {location:response.headers.get("location")};
    if(response.headers.get("content-type")?.startsWith("application/pdf")) {
      assert.equal(response.status,expected,path);
      return {pdf:Buffer.from(await response.arrayBuffer()),disposition:response.headers.get("content-disposition")};
    }
    if(response.headers.get("content-type")?.startsWith("image/")) {
      assert.equal(response.status,expected,path);
      return {image:Buffer.from(await response.arrayBuffer())};
    }
    if(response.headers.get("content-type")?.startsWith("text/csv")) {
      assert.equal(response.status,expected,path);
      return {csv:await response.text()};
    }
    const data=await response.json();
    assertCoreResponse(method,path,response.status,data);
    assert.equal(response.status,expected,path+" "+JSON.stringify(data));
    return data;
  }
  async login(email:string) {
    const otp=await this.fetch("/auth/otp/request",{email},"POST",202);
    return this.fetch("/auth/otp/verify",{challenge_id:otp.challenge_id,code:otp.demo_code});
  }
  async photo(kind:string) {
    const b=await sharp({create:{width:100,height:80,channels:3,background:"#11736d"}}).png().toBuffer();
    const f=new FormData();
    f.set("photo",new Blob([new Uint8Array(b)],{type:"image/png"}),"proof.png");f.set("kind",kind);
    return (await this.fetch("/staff/media",f,"POST",201)).id;
  }
}

// The legacy /items write records one or more units, not an end-of-carton scan.
// Call this only when the fixture has physically accounted for the entire parcel.
// Completing a parcel does not confirm its order positions or any other parcel.
async function completeRecordedParcel(
  receiver:Client, packageId:string, intake:{revision:number;item_ids:string[]}, expectedUnits:number,
) {
  assert(expectedUnits>0);
  assert.equal(intake.item_ids.length,expectedUnits);
  assert.equal(new Set(intake.item_ids).size,expectedUnits);
  const path=`/staff/packages/${packageId}`;
  const {parcel,items}=await receiver.fetch(path);
  assert.equal(parcel.unpack_status,"in_progress");
  assert.equal(parcel.revision,intake.revision);
  assert.equal(parcel.received_quantity,expectedUnits);
  assert.deepEqual(items.map((item:{id:string})=>item.id).sort(),[...intake.item_ids].sort());

  const completed=await receiver.fetch(`/staff/receiving/packages/${packageId}/unpack`,{
    revision:intake.revision,complete_unpack:true,
  },"POST",201);
  assert.equal(completed.package_id,packageId);
  assert.equal(completed.revision,intake.revision+1);
  assert.equal(completed.unpack_status,"contents_mapped");
  assert.equal(completed.physical_units_created,0);
  assert.equal(completed.components_created,0);
  assert.deepEqual(completed.items,[]);
  assert.equal(completed.summary.physical_unit_count,expectedUnits);
  assert.equal((await receiver.fetch(path)).parcel.unpack_status,"contents_mapped");
  return completed.revision as number;
}

async function reviewCandidate(reviewer:Client,path:string,revision:number,inspect?: (bytes:Buffer,pages:number)=>Promise<void>) {
  const base=["reviewed_en","evidence_checked"];
  await reviewer.fetch(path+"/approve",{revision,checklist:base},"POST",409);
  const candidate=await reviewer.fetch(path+"/prepare-candidate",{revision},"POST",200);
  const versionId=path.split("/").at(-1)!;
  const versionTarget=await reviewer.fetch("/staff/reports/qa-target/"+versionId);
  assert.equal(versionTarget.kind,"legacy");
  assert.equal(versionTarget.version_id,versionId);
  const pinned=await reviewer.fetch("/staff/reports/qa-target/"+candidate.id);
  assert.equal(pinned.version_id,versionId);
  assert.equal(pinned.revision,revision);
  assert.equal(pinned.candidate_id,candidate.id);
  const checklist=[...base,"pdf_sha256:"+candidate.pdf_sha256,"pages_reviewed:"+candidate.page_count];
  // Knowing the hash is not a substitute for opening the candidate as the reviewer.
  await reviewer.fetch(path+"/approve",{revision,checklist},"POST",409);
  const {pdf}=await reviewer.fetch(path+"/candidate-pdf?revision="+revision,undefined,"GET",200);
  assert.equal(createHash("sha256").update(pdf).digest("hex"),candidate.pdf_sha256);
  if (inspect) await inspect(pdf,candidate.page_count);
  await reviewer.fetch(path+"/approve",{revision,checklist:[...base,"pdf_sha256:"+"0".repeat(64),"pages_reviewed:"+candidate.page_count]},"POST",409);
  const approved=await reviewer.fetch(path+"/approve",{revision,checklist},"POST",202);
  const row=(await pool.query("select pdf_sha256,pdf_key from report_versions where id=$1",[approved.id])).rows[0];
  assert.equal(row.pdf_sha256,candidate.pdf_sha256);
  assert.equal(row.pdf_key,null);
  return approved;
}
const staffSessions=new Map<string,Client>();
async function staffLogin(name:string) {
  const existing=staffSessions.get(name);
  if(existing) return existing;
  const client=new Client();
  assert.equal((await client.login(name+"@qcw.test")).kind,"staff");
  staffSessions.set(name,client);
  return client;
}
async function signCustomer() {
  const c=new Client();
  const email=randomUUID()+"@qcw.test";
  const result=await c.login(email);
  assert.equal(result.state,"onboarding");
  const {terms}=await c.fetch("/public/terms");
  const registration=await c.fetch("/auth/registration/complete",{terms_version_ids:terms.filter((t:{kind:string})=>["terms","privacy"].includes(t.kind)).map((t:{id:string})=>t.id)});
  assert.match(registration.receiving_code,/^QCW\d{5}$/);
  assert.equal(registration.warehouse_address_status,"available");
  return {c,registration,terms,email};
}
async function createAndPay(c:Client,lines:object[],terms:{id:string}[],storagePromise?:Record<string,unknown>) {
  const draft=await c.replayHistoricalOrder("/orders",{lines},"POST",201);
  // An archived order may predate the current commercial checkout. Establish
  // its original promise in the draft fixture, never after payment or release.
  if(storagePromise) assert.equal((await pool.query(
    "update orders set commercial_snapshot=$2 where id=$1 and state='draft'",
    [draft.id,{storage_policy_snapshot:storagePromise}])).rowCount,1);
  assert.match(draft.public_no,/^QW\d{6}\d{3,4}$/);
  const quote=await c.replayHistoricalOrder("/orders/"+draft.id+"/quotes",{revision:draft.revision},"POST",201);
  const consent={scope_notice:true,samples_not_batch:true,seller_refund_is_mine:true,no_certification:true,restricted_items:true};
  const body={revision:draft.revision,quote_id:quote.id,terms_version_ids:terms.map(t=>t.id),acknowledgements:consent};
  const key=randomUUID();
  const submitted=await c.replayHistoricalOrder("/orders/"+draft.id+"/submit",body,"POST",200,key);
  const replay=await c.fetch("/orders/"+draft.id+"/submit",body,"POST",200,key);
  assert.equal(submitted.charge.charge_item_id,replay.charge.charge_item_id);
  await c.fetch("/orders/"+draft.id+"/submit",{...body,revision:99},"POST",409,key);
  const pay=await c.fetch("/charges/"+submitted.charge.charge_item_id+"/checkout",{quote_revision:quote.revision});
  assert.equal(pay.state,"requires_payment");
  await c.fetch("/checkout/demo/"+pay.attempt_id,{});
  await c.fetch("/checkout/demo/"+pay.attempt_id,{});
  return {draft,quote,submitted,pay};
}

// The historical seed predates named warehouses. Give only the parcels in
// these cases an actual receiving bin at check-in, never a post-hoc assignment.
async function reviewedExitBin() {
  const wh=randomUUID(),bin=randomUUID();
  await pool.query(`INSERT INTO warehouses(id,warehouse_code,name_zh,name_en,status,allow_dispatch,allow_fulfillment)
    VALUES($1,$2,'测试退货仓','Test returns','active',true,true)`,[wh,"WH-EXIT-"+wh.slice(0,8)]);
  await pool.query(`INSERT INTO storage_locations(id,code,zone,warehouse_id)
    VALUES($1,$2,'receiving',$3)`,[bin,"Z-EXIT-"+bin.slice(0,8),wh]);
  return bin;
}

async function reviewCancelledItem(customer:Client,order:string,item:string,destination:Record<string,string>,
    seller_identity?:{seller_id:string;seller_name:string}) {
  const supervisor=await staffLogin("receiving");
  const request=await customer.fetch("/orders/"+order+"/send-items/exit-request",{
    item_ids:[item],reason:"cancelled_before_inspection",exit_action:destination.member_code?"to_forwarder":"return_to_seller",
    destination,seller_identity,customer_note:"Please return or forward this specific unit from my cancelled order.",
  },"POST",201);
  assert.equal(request.status,"pending_warehouse_review");
  const approval=await supervisor.fetch("/staff/exit-requests/"+request.id+"/review",{
    decision:"approve",note:"Verified the physical item, customer ownership, receipt, cancellation and destination.",
  });
  assert.equal(approval.status,"approved_for_exit");
  return request.id;
}

type InspectionView = {
  content:{checks:{key:string;method:string;unit?:string;type:string;required:boolean}[]};
  components:{id:string}[];
};
async function submitRequiredChecks(inspector:Client,taskId:string,revision:number,view:InspectionView) {
  const results=[];
  for(const member of view.components) for(const check of view.content.checks.filter(c=>c.required)) {
    results.push({
      item_key:check.key,component:member.id,attempt:1,status:"RECORDED",method:check.method,
      typed_value:check.type==="number"?0:check.type==="boolean"?false:"Observed",
      ...(check.unit?{unit:check.unit}:{}),is_final:true,evidence_ids:[await inspector.photo("shot")],
    });
  }
  const path="/staff/inspection-tasks/"+taskId;
  const saved=await inspector.fetch(path+"/results",{revision,results},"PUT");
  await inspector.fetch(path+"/submit",{revision:saved.revision});
}
async function shipOne(c:Client,staff:Client,rate:string,instructionId:string,itemId:string,
  beforeRelease?:(path:string,hand:Record<string,unknown>)=>Promise<void>) {
  const batch=await c.fetch("/dispatch-batches",{disposition_ids:[instructionId]},"POST",201);
  const detailPath="/staff/dispatch-batches/"+batch.batch_id;
  const queue=(state:string,reference:string=batch.batch_id)=>"/staff/dispatch-batches?"+new URLSearchParams({state,reference});
  await c.fetch(detailPath,undefined,"GET",403);
  await c.fetch(queue("weighing"),undefined,"GET",403);
  assert.deepEqual((await staff.fetch(queue("weighing"))).rows,[]);
  await (await staffLogin("inspector")).fetch(detailPath,undefined,"GET",403);
  await staff.fetch(detailPath,undefined,"GET",404);
  const confirmed=await c.fetch("/dispatch-batches/"+batch.batch_id+"/confirm",{revision:batch.revision});
  const ready=await staff.fetch(detailPath);
  assert.equal(ready.batch.state,"confirmed");
  assert.equal((await staff.fetch(queue("weighing"))).rows[0].id,batch.batch_id);
  assert.equal(ready.batch.items[0].id,itemId);
  const quote=await staff.fetch("/staff/dispatch-batches/"+batch.batch_id+"/quote",{revision:confirmed.revision,rate_version_id:rate,parcels:[{item_ids:[itemId],weight_g:540}]});
  assert.equal((await staff.fetch(queue("payment"))).rows[0].id,batch.batch_id);
  assert.deepEqual((await staff.fetch(queue("packing"))).rows,[]);
  const packedPhoto=await staff.photo("dispatch");
  const packing={revision:quote.revision,quote_id:quote.quote_id,item_ids:[itemId],weight_g:540,packed_media_ids:[packedPhoto],operation_note:"Packed with cardboard protection."};
  await staff.fetch("/staff/dispatch-batches/"+batch.batch_id+"/parcels",packing,"POST",409);
  const fee=await c.fetch("/quotes/"+quote.quote_id+"/accept",{revision:quote.revision});
  const payment=await c.fetch("/charges/"+fee.charge_item_id+"/checkout",{quote_revision:quote.revision});
  await c.fetch("/checkout/demo/"+payment.attempt_id,{});
  assert.equal((await staff.fetch(detailPath)).batch.state,"paid");
  assert.equal((await staff.fetch(queue("packing"))).rows[0].id,batch.batch_id);
  await pool.query("update charge_items set voided_at=now() where id=$1",[fee.charge_item_id]);
  try {
    assert.deepEqual((await staff.fetch(queue("packing"))).rows,[]);
    assert.equal((await staff.fetch(queue("blocked"))).rows[0].id,batch.batch_id);
  } finally {
    await pool.query("update charge_items set voided_at=null where id=$1",[fee.charge_item_id]);
  }
  await staff.fetch("/staff/dispatch-batches/"+batch.batch_id+"/parcels",{...packing,revision:quote.revision+1,item_ids:[randomUUID()]},"POST",409);
  const original=(await pool.query(`select revision,location_id,identity_state,condition_state from warehouse_items where id=$1`,[itemId])).rows[0];
  async function quarantineFixture() {
    const {revision}=(await pool.query("select revision from warehouse_items where id=$1",[itemId])).rows[0];
    await staff.fetch(`/staff/items/${itemId}/quarantine`,{revision,reason:"Test warehouse isolation before dispatch."});
  }
  const restoreFixture=()=>pool.query(`update warehouse_items set location_id=$2,identity_state=$3,condition_state=$4 where id=$1`,
    [itemId,original.location_id,original.identity_state,original.condition_state]);
  await quarantineFixture();
  const deniedPacking=await staff.fetch("/staff/dispatch-batches/"+batch.batch_id+"/parcels",{...packing,revision:quote.revision+1},"POST",409);
  assert.equal(deniedPacking.error.code,"SHIPMENT_BLOCKED");
  assert.deepEqual((await staff.fetch(queue("packing"))).rows,[]);
  assert.equal((await staff.fetch(queue("blocked"))).rows[0].has_quarantine,true);
  assert.equal((await staff.fetch(detailPath)).shipments.length,0);
  await restoreFixture();
  const shipment=await staff.fetch("/staff/dispatch-batches/"+batch.batch_id+"/parcels",{...packing,revision:quote.revision+1},"POST",201);
  const packed=await staff.fetch(detailPath);
  assert.equal(packed.shipments[0].items[0].id,itemId);
  assert.equal(packed.shipments[0].tracking_norm,null);
  assert.deepEqual(packed.shipments[0].evidence_ids,[packedPhoto]);
  assert.equal(packed.shipments[0].operation_notes[0].body,packing.operation_note);
  assert.equal((await staff.fetch(queue("handover"))).rows[0].packed,1);
  assert.deepEqual((await staff.fetch(queue("packing"))).rows,[]);
  const actual="YTO"+randomUUID().slice(0,8).toUpperCase();
  const hand={revision:shipment.revision,item_ids:[itemId],carrier_code:"yto",tracking_no:actual,evidence_ids:[await staff.photo("dispatch")],handed_at:new Date().toISOString(),operation_note:"Collected from the dispatch desk."};
  await quarantineFixture();
  const deniedHandover=await staff.fetch("/staff/shipments/"+shipment.shipment_id+"/handover",hand,"POST",409);
  assert.equal(deniedHandover.error.code,"SHIPMENT_BLOCKED");
  assert.deepEqual((await staff.fetch(queue("handover"))).rows,[]);
  assert.equal((await staff.fetch(detailPath)).shipments[0].state,"packed");
  await restoreFixture();
  await beforeRelease?.("/staff/shipments/"+shipment.shipment_id+"/handover",hand);
  await staff.fetch("/staff/shipments/"+shipment.shipment_id+"/handover",hand);
  await staff.fetch("/staff/shipments/"+shipment.shipment_id+"/handover",hand,"POST",409);
  const done=await staff.fetch(detailPath);
  assert.equal(done.batch.state,"completed");
  assert.equal(done.shipments[0].tracking_norm,actual);
  assert.equal(done.shipments[0].transport_state,"unknown");
  assert.equal(done.shipments[0].tracking_events,null);
  assert.equal(done.shipments[0].evidence_ids.length,2);
  assert.deepEqual(done.shipments[0].operation_notes.map((note:{body:string})=>note.body),[hand.operation_note,packing.operation_note]);
  assert.equal((await c.fetch(`/shipments/${shipment.shipment_id}`)).operation_notes,undefined);
  assert.equal((await staff.fetch(queue("shipped",actual.toLowerCase()))).rows[0].id,batch.batch_id);
  return {shipment,actual};
}

test("portal routing preserves valid deep links and limits staff pages by role",()=>{
  const id=randomUUID();
  const routes=[
    ["/services/compare","public","catalog"],
    ["/orders/QW-A123/report","customer","report"],
    ["/parcels/"+id,"customer","parcel"],
    ["/wh/task/"+id,"warehouse","task"],
    ["/admin/logistics","admin","logistics"],
    ["/admin/integrations/logistics","admin","logistics-configuration"],
  ];
  for(const [path,area,view] of routes) {
    const route=resolvePortalRoute(path);
    assert.equal(route?.area,area,path);
    assert.equal(route.view,view,path);
  }
  for(const path of ["/orders/not-an-order","/parcels/"+id+"/extra","/admin/finance/extra","/wh/task/abc"])
    assert.equal(resolvePortalRoute(path),undefined,path);
  const next="/orders/new?offer="+id+"#items";
  assert.equal(resolvePortalRoute("/orders/QW-A123/report/versions/2")?.version,2);
  for(const section of ["payment","parcels","dispositions","storage"])
    assert.equal(resolvePortalRoute("/orders/QW-A123/"+section)?.section,section);
  assert.equal(resolvePortalRoute("/orders/QW-A123/report/versions/2147483648"),undefined);
  assert.equal(customerDestination(next),next);
  for(const path of ["/staff/login","/admin","/checkout/demo/"+id,"//example.test/orders","/\\example.test/orders","https://example.test/orders"])
    assert.equal(customerDestination(path),null,path);
  const staffNext="/wh/intake?tracking=fixture#intake-waybill";
  assert.equal(staffDestination(staffNext,["receiver"]),staffNext);
  assert.equal(staffDestination("/admin/finance",["receiver"]),null);
  assert.equal(staffDestination("/\t/example.test/wh/intake",["receiver"]),null);
  const permits=(path:string,roles:string[])=>canOpenStaffPage(path,resolvePortalRoute(path)!,roles);
  assert(permits("/wh/intake",["receiver"]));
  assert(!permits("/wh/task/"+id,["receiver"]));
  assert(permits("/wh/task/"+id,["reviewer"]));
  assert(permits("/admin/logistics",["receiver"]));
  assert(!permits("/admin/integrations/logistics",["receiver"]));
  assert(permits("/admin/integrations/logistics",["super_admin"]));
  assert.deepEqual(staffTabs("admin",["finance"]).map(([path])=>path),["/admin","/admin/finance"]);
  assert.deepEqual(staffTabs("admin",["support"]).map(([path])=>path),["/admin","/admin/orders","/admin/tickets","/admin/logistics"]);
  assert.deepEqual(staffTabs("admin",["template_admin"]).map(([path])=>path),["/admin","/admin/settings","/admin/translations"]);
});

test("an interrupted inspection checkout resumes the current charge and requotes the same order after expiry",async()=>{
  const {c,terms}=await signCustomer(),another=(await signCustomer()).c;
  const offer=(await c.fetch("/catalog")).offers.find((o:{sku_code:string})=>o.sku_code==="apparel-inspection-1");
  const draft=await c.replayHistoricalOrder("/orders",{lines:[{category_id:offer.category_id,offer_id:offer.offer_id,quantity:1}]},"POST",201);
  const orderPath="/orders/"+draft.id,paymentPath=orderPath+"/payment";
  const acknowledgements={scope_notice:true,samples_not_batch:true,seller_refund_is_mine:true,no_certification:true,restricted_items:true};
  async function accept(revision:number,shortLived=false) {
    const quote=await c.replayHistoricalOrder(orderPath+"/quotes",{revision},"POST",201);
    if(shortLived) await pool.query("update inspection_quotes set expires_at=now()+interval '2 seconds' where id=$1",[quote.id]);
    const submitted=await c.replayHistoricalOrder(orderPath+"/submit",{revision,quote_id:quote.id,terms_version_ids:terms.map(t=>t.id),acknowledgements});
    return {quote,submitted,checkoutPath:"/charges/"+submitted.charge.charge_item_id+"/checkout"};
  }
  assert.deepEqual(await c.fetch(paymentPath),{state:"not_due",charge:null});
  assert.equal((await c.fetch("/actions")).rows.find((action:{id:string})=>action.id===draft.id).state,"draft");
  assert(!(await another.fetch("/actions")).rows.some((action:{id:string})=>action.id===draft.id));
  await another.fetch(paymentPath,undefined,"GET",404);
  const first=await accept(draft.revision,true);
  const due=await c.fetch(paymentPath);
  assert.equal(due.state,"open");
  assert.equal(due.charge.id,first.submitted.charge.charge_item_id);
  const params={quote_revision:due.charge.quote_revision};
  const start=await c.fetch(first.checkoutPath,params);
  const restored=await c.fetch(first.checkoutPath,params);
  assert.equal(restored.attempt_id,start.attempt_id);
  await pool.query("update payments set state='processing' where id=$1",[start.attempt_id]);
  assert.equal((await c.fetch(paymentPath)).state,"processing");
  assert(!(await c.fetch("/actions")).rows.some((action:{id:string})=>action.id===draft.id));
  assert.equal((await c.fetch(first.checkoutPath,params)).state,"processing");
  assert.equal((await c.fetch(orderPath)).state,"awaiting_payment");
  await pool.query("update payments set state='canceled' where id=$1",[start.attempt_id]);
  await pool.query("select pg_sleep(greatest(0,extract(epoch from expires_at-clock_timestamp()))+.02) from inspection_quotes where id=$1",[first.quote.id]);
  assert.equal((await c.fetch(paymentPath)).state,"expired");
  await c.fetch(first.checkoutPath,params,"POST",409);
  const second=await accept(first.submitted.order.revision);
  assert.equal(second.submitted.order.id,draft.id);
  assert.notEqual(second.submitted.charge.charge_item_id,due.charge.id);
  assert.equal((await c.fetch(paymentPath)).charge.id,second.submitted.charge.charge_item_id);
  await c.fetch(first.checkoutPath,params,"POST",409);
  const retry=await c.fetch(second.checkoutPath,{quote_revision:second.quote.revision});
  await c.fetch("/checkout/demo/"+retry.attempt_id,{});
  assert.equal((await c.fetch(paymentPath)).state,"paid");
  assert.equal((await c.fetch(orderPath)).state,"awaiting_samples");
  assert.equal((await c.fetch("/actions")).rows.find((action:{id:string})=>action.id===draft.id).state,"awaiting_samples");
});

test("a price version change requires a new quote on the same inspection order",async()=>{
  const {c,terms}=await signCustomer();
  const offer=(await historicalTemplateRates(await c.fetch("/catalog"))).offers.find((o:{sku_code:string})=>o.sku_code==="apparel-inspection-1");
  const draft=await c.replayHistoricalOrder("/orders",{lines:[{category_id:offer.category_id,offer_id:offer.offer_id,quantity:1}]},"POST",201);
  const orderPath="/orders/"+draft.id;
  const oldQuote=await c.replayHistoricalOrder(orderPath+"/quotes",{revision:draft.revision},"POST",201);
  const versionId=randomUUID(),newUnit=offer.rules.unit_cents+137;
  await pool.query(`insert into sku_prices(id,offer_id,version,currency,rules,effective_from)
    select $1,$2,max(version)+1,'USD',$3,now() from sku_prices where offer_id=$2`,
    [versionId,offer.offer_id,{...offer.rules,unit_cents:newUnit}]);
  try {
    const body={revision:draft.revision,quote_id:oldQuote.id,terms_version_ids:terms.map(t=>t.id),
      acknowledgements:{scope_notice:true,samples_not_batch:true,seller_refund_is_mine:true,no_certification:true,restricted_items:true}};
    const stale=await c.replayHistoricalOrder(orderPath+"/submit",body,"POST",409);
    assert.equal(stale.error.code,"QUOTE_STALE");
    assert.deepEqual(await c.fetch(orderPath+"/payment"),{state:"not_due",charge:null});
    const updated=await c.replayHistoricalOrder(orderPath+"/quotes",{revision:draft.revision},"POST",201);
    assert.equal(updated.amount_cents,newUnit);
    assert.equal(updated.line_snapshot[0].price_version,versionId);
    const accepted=await c.replayHistoricalOrder(orderPath+"/submit",{...body,quote_id:updated.id});
    assert.equal(accepted.order.id,draft.id);
    assert.equal(accepted.charge.amount_cents,newUnit);
  } finally {
    await pool.query("update sku_prices set effective_to=now() where id=$1",[versionId]);
  }
});

test("an order keeps the terms it accepted when new policies take effect",async()=>{
  const {c,terms}=await signCustomer(),other=(await signCustomer()).c,publicClient=new Client();
  const original=terms.find(t=>t.kind==="terms");
  assert(original);
  const offer=(await c.fetch("/catalog")).offers.find((o:{service:string})=>o.service==="inspection");
  const {draft}=await createAndPay(c,[{category_id:offer.category_id,offer_id:offer.offer_id,quantity:1}],terms);
  const current=randomUUID(),draftPolicy=randomUUID(),future=randomUUID();
  const body="Temporary policy fixture.";
  await pool.query(`insert into terms_versions(id,kind,version,effective_at,content_md,content_hash)
    values($1::uuid,'terms',$1::uuid::text,now(),$4,$5),($2::uuid,'terms',$2::uuid::text,null,$4,$5),
    ($3::uuid,'terms',$3::uuid::text,now()+interval '1 year',$4,$5)`,[current,draftPolicy,future,body,createHash("sha256").update(body).digest("hex")]);
  try {
    const path="/public/terms/terms";
    assert.equal((await publicClient.fetch(path)).terms[0].version,current);
    const old=(await publicClient.fetch(path+"?"+new URLSearchParams({version:original.version}))).terms[0];
    assert.equal(old.id,original.id);
    assert(old.effective_at);
    await publicClient.fetch(path+"?version="+draftPolicy,undefined,"GET",404);
    await publicClient.fetch(path+"?version="+future,undefined,"GET",404);
    await publicClient.fetch("/public/terms/privacy?version="+current,undefined,"GET",404);
    await publicClient.fetch(path+"?version=&version="+current,undefined,"GET",422);
    const orderPath="/orders/"+draft.id;
    const saved=await c.fetch(orderPath);
    assert.equal(saved.consents.length,1);
    assert.equal(saved.consents[0].policies.length,4);
    assert.deepEqual(saved.consents[0].policies.find((t:{kind:string})=>t.kind==="terms"),{kind:"terms",version:original.version});
    await other.fetch(orderPath,undefined,"GET",404);
  } finally {
    await pool.query("delete from terms_versions where id=any($1::uuid[])",[[current,draftPolicy,future]]);
  }
});

for(const category of ["Apparel","Bags","Home goods"]) {
test(category+": customer to warehouse to PDF to dispatch on the same records",async()=>{
  const {c,registration,terms,email}=await signCustomer();
  const another=await signCustomer();
  const relogin=new Client();
  assert.equal((await relogin.login(email)).state,"signed_in");
  assert.equal((await relogin.fetch("/me/receiving-address")).receiving_code,registration.receiving_code);
  const staff=await staffLogin("receiving"),inspector=await staffLogin("inspector"),reviewer=await staffLogin("reviewer");
  const tracking="ZT"+randomUUID().slice(0,8).toUpperCase();
  const advice=await c.fetch("/me/parcels",{address_id:registration.warehouse_address.id,carrier_code:"zto",tracking_no:tracking},"POST",201);
  const track=await c.fetch("/me/parcels/"+advice.id+"/tracking");
  assert.equal(track.warehouse_state,null);
  await another.c.fetch("/me/parcels/"+advice.id+"/tracking",undefined,"GET",404);
  const match=await staff.fetch("/staff/intake/lookup",{tracking_no:tracking});
  assert.equal(match.match_state,"user_only");
  const proof=await staff.photo("intake_outer");
  const request={tracking_no:tracking,advice_id:advice.id,carrier_code:"zto",outer_media_ids:[proof]};
  const pkg=await staff.fetch("/staff/intake/check-in",request,"POST",201);
  const replay=await staff.fetch("/staff/intake/check-in",request,"POST",201);
  assert.equal(replay.id,pkg.id);
  const desk=await staff.fetch("/staff/desk");
  const origin=desk.locations.find((location:{code:string})=>location.code==="R-01"),loc=origin.id;
  const badUuidSample=await staff.fetch("/staff/packages/"+pkg.id+"/items",{revision:pkg.revision,items:[{code:"S-" + randomUUID(),location_id:loc}]},"POST",422);
  assert.equal(badUuidSample.error.code,"SAMPLE_CODE_INVALID");
  const items=await staff.fetch("/staff/packages/"+pkg.id+"/items",{revision:pkg.revision,items:[{code:newSampleCode(),location_id:loc}]},"POST",201);
  const itemId=items.item_ids[0];
  const packagePath="/staff/packages/"+pkg.id;
  const found=await staff.fetch("/staff/intake/lookup",{tracking_no:tracking});
  assert.equal(found.package_id,pkg.id);
  await staff.fetch("/staff/intake/lookup",{tracking_no:"!"},"POST",422);
  const detail=await staff.fetch(packagePath);
  assert.match(detail.parcel.code,/^P\d{5,6}$/);
  const byCode="/staff/packages/by-code/"+detail.parcel.code;
  assert.equal((await staff.fetch(byCode)).parcel.id,pkg.id);
  await c.fetch(byCode,undefined,"GET",403);
  assert.equal(detail.parcel.id,pkg.id);
  assert.equal(detail.parcel.received_quantity,1);
  assert.equal(detail.parcel.revision,items.revision);
  assert.equal(detail.items[0].id,itemId);
  assert.equal(detail.items[0].location,origin.code);
  await c.fetch(packagePath,undefined,"GET",403);
  await inspector.fetch(packagePath,undefined,"GET",403);
  await staff.fetch("/staff/packages/"+randomUUID(),undefined,"GET",404);
  assert.equal((await c.fetch("/me/items")).items[0].item_id,itemId);
  const offer=(await c.fetch("/catalog")).offers.find((o:{service:string;category:{en:string}})=>o.service==="inspection"&&o.category.en===category);
  assert(offer);
  const promisedDays=category==="Apparel"?15:category==="Bags"?30:null;
  const promise=promisedDays===null?undefined:{
    free_days:promisedDays,timezone:"Asia/Shanghai",policy_version:"ARCHIVE-"+promisedDays,
    ...(category==="Apparel"?{rate_schedule:{currency:"USD",standard_apparel_cents:19}}:{}),
  };
  const {draft}=await createAndPay(c,[{category_id:offer.category_id,offer_id:offer.offer_id,quantity:1}],terms,promise);
  await another.c.fetch("/orders/"+draft.id,undefined,"GET",404);
  await c.fetch("/staff/desk",undefined,"GET",403);
  const order=await c.fetch("/orders/"+draft.id);
  assert.equal(order.state,"awaiting_samples");
  const scanPath="/staff/items/by-code?"+new URLSearchParams({code:detail.items[0].code});
  if(category==="Apparel") {
    const unrelated=await createAndPay(another.c,[{category_id:offer.category_id,offer_id:offer.offer_id,quantity:1}],another.terms);
    assert.notEqual(unrelated.draft.id,draft.id);
  }
  const located=await staff.fetch(scanPath);
  assert.equal(located.item.id,itemId);
  assert.equal(located.item.package_code,detail.parcel.code);
  assert.deepEqual(located.positions.map((p:{public_no:string})=>p.public_no),[draft.public_no]);
  await c.fetch(scanPath,undefined,"GET",403);
  await inspector.fetch(scanPath,undefined,"GET",403);
  await staff.fetch("/staff/items/by-code?code=S-UNKNOWN-"+randomUUID(),undefined,"GET",404);
  const e=order.items[0],label=await staff.photo("label_photo");
  const bind={revision:1,order_line_id:e.order_line_id,expected_item_id:e.id,evidence_ids:[label]};
  await staff.fetch("/staff/items/"+itemId+"/assign",bind);
  await staff.fetch("/staff/items/"+itemId+"/assign",bind,"POST",409);
  const identified=await staff.fetch(scanPath);
  assert.equal(identified.item.order_number,draft.public_no);
  assert.deepEqual(identified.positions,[]);
  const nextLocation=desk.locations.find((location:{code:string})=>location.code==="S-01");
  await staff.fetch("/staff/storage/move",{item_id:itemId,revision:identified.item.revision,location_id:nextLocation.id});
  await staff.fetch("/staff/storage/move",{item_id:itemId,revision:identified.item.revision,location_id:loc},"POST",409);
  assert.equal((await staff.fetch(scanPath)).item.location,nextLocation.code);
  const {rows:[task]}=await pool.query(`select t.id,t.revision from inspection_tasks t join order_lines l on l.id=t.order_line_id
    where l.order_id=$1`,[draft.id]);
  assert(task,"Assignment must create an inspection task");
  const started=await inspector.fetch("/staff/inspection-tasks/"+task.id+"/start",{revision:task.revision});
  await inspector.fetch("/staff/inspection-tasks/"+task.id+"/submit",{revision:started.revision},"POST",409);
  const view=await inspector.fetch("/staff/inspection-tasks/"+task.id);
  assert.equal(view.content.checks[0].label,{"Apparel":"Visible condition","Bags":"Hardware condition","Home goods":"Surface finish"}[category]);
  await submitRequiredChecks(inspector,task.id,started.revision,view);
  const inspecting=await c.fetch("/orders/"+draft.id);
  const submitReportPath="/staff/orders/"+draft.id+"/report/submit";
  let report=await inspector.fetch(submitReportPath,{revision:inspecting.revision,task_ids:[task.id]});
  await c.fetch("/orders/"+draft.id+"/report",undefined,"GET",404);
  if(category==="Bags") {
    const returnedPath="/staff/reports/"+report.id+"/reject";
    const feedback={revision:1,reason:"Recheck whether the latch closes smoothly."};
    await c.fetch(returnedPath,feedback,"POST",403);
    const inspectorId=(await inspector.fetch("/me")).actor.id;
    await pool.query("insert into staff_roles(user_id,role) values($1,'reviewer')",[inspectorId]);
    try {
      const self=await inspector.fetch(returnedPath,feedback,"POST",409);
      assert.equal(self.error.code,"SELF_REVIEW_FORBIDDEN");
    } finally {
      await pool.query("delete from staff_roles where user_id=$1 and role='reviewer'",[inspectorId]);
    }
    const key=randomUUID();
    const [first,replay]=await Promise.all([
      reviewer.fetch(returnedPath,feedback,"POST",200,key),reviewer.fetch(returnedPath,feedback,"POST",200,key),
    ]);
    assert.deepEqual(first,replay);
    await reviewer.fetch("/staff/reports/"+report.id+"/approve",{revision:1,checklist:["reviewed_en","evidence_checked"]},"POST",409);
    const taskPath="/staff/inspection-tasks/"+task.id;
    const correction=await inspector.fetch(taskPath);
    assert.equal(correction.state,"IN_PROGRESS");
    assert.equal(correction.assignee_id,inspectorId);
    assert.equal(correction.review_feedback,feedback.reason);
    const check=correction.content.checks[0];
    const saved=await inspector.fetch(taskPath+"/results",{revision:correction.revision,results:[{
      item_key:check.key,component:correction.components[0].id,attempt:2,status:"RECORDED",method:check.method,
      typed_value:true,is_final:true,evidence_ids:[await inspector.photo("shot")],
    }]},"PUT");
    await inspector.fetch(taskPath+"/submit",{revision:saved.revision});
    const updated=await c.fetch("/orders/"+draft.id);
    report=await inspector.fetch(submitReportPath,{revision:updated.revision,task_ids:[task.id]});
    assert.equal(report.version,2);
    await c.fetch("/orders/"+draft.id+"/report/versions/1",undefined,"GET",404);
  }
  await reviewCandidate(reviewer,"/staff/reports/"+report.id,1);
  await c.fetch("/orders/"+draft.id+"/report",undefined,"GET",404);
  const originalConfig=(await pool.query("select value from app_config where key='storage.free_days'")).rows[0];
  await pool.query("insert into app_config(key,value) values('storage.free_days','77'::jsonb) on conflict(key) do update set value=excluded.value");
  try {
    for(let i=0;i<50;i++){if(!await workOnce())break;}
  } finally {
    if(originalConfig)await pool.query("update app_config set value=$1::jsonb where key='storage.free_days'",[JSON.stringify(originalConfig.value)]);
    else await pool.query("delete from app_config where key='storage.free_days'");
  }
  const storageReport=await c.fetch(`/orders/${draft.public_no}/storage`);
  const {rows:[clock]}=await pool.query(`select w.storage_until,o.report_published_at,sc.id,sc.free_started_at,sc.free_until_at,sc.free_window_days,
    sc.locked_policy_snapshot,seg.unit_rate_cents,seg.billing_mode,
    (select count(*)::int from storage_reminder_dispatches where clock_id=sc.id and stage_code='report_published_free_started') reminders,
    (select count(*)::int from storage_fee_accruals where clock_id=sc.id) accruals
    from warehouse_items w join orders o on o.id=$2 and o.org_id=w.org_id
    left join storage_custody_clocks sc on sc.warehouse_item_id=w.id and sc.clock_kind='post_report_free'
    left join storage_billing_segments seg on seg.clock_id=sc.id
    where w.id=$1`,[itemId,draft.id]);
  assert(clock.report_published_at);
  assert.equal(clock.accruals,0);
  assert.equal(storageReport.total_outstanding_cents,0);
  if(promisedDays!==null) {
    assert.equal(clock.free_window_days,promisedDays);
    assert.equal(+clock.free_started_at,+clock.report_published_at);
    assert.equal(+clock.free_until_at,+clock.storage_until);
    assert.equal(+clock.storage_until-+clock.report_published_at,promisedDays*86400000);
    assert.equal(clock.locked_policy_snapshot.legacy_report_version_id,report.id);
    assert.equal(clock.reminders,1);
    assert.equal(clock.unit_rate_cents,category==="Apparel"?19:0);
    assert.equal(clock.billing_mode,category==="Apparel"?"per_item":"special_manual_quote");
    if(category==="Bags") {
      assert.equal(storageReport.pending_reviews[0].reason,"rate_unverified");
      const admin=await staffLogin("admin");
      const denied=await admin.fetch(`/staff/storage/clocks/${clock.id}/segment`,{
        tier_code:"light_item",reason:"Unpriced historical order must not inherit a current rate.",
      },"POST",409);
      assert.equal(denied.error.code,"STORAGE_CLOCK_INVALID_STATE");
    }
    // Drive the authentic timer twice, then roll this hypothetical future
    // interval back so subsequent dispatch exercises the unexpired order.
    const {runStorageAccrualAndReminderCycle}=await import("../packages/core/ordinary-storage");
    const client=await pool.connect();
    try {
      await client.query("begin");
      await runStorageAccrualAndReminderCycle(client,{clockIds:[clock.id],asOf:new Date(+clock.free_until_at-1000)});
      assert.equal((await client.query("select count(*)::int n from storage_fee_accruals where clock_id=$1",[clock.id])).rows[0].n,0);
      for(let i=0;i<2;i++) await runStorageAccrualAndReminderCycle(client,{clockIds:[clock.id],asOf:new Date(+clock.free_until_at+60000)});
      const billed=(await client.query("select coalesce(sum(amount_cents),0)::int n from storage_fee_accruals where clock_id=$1",[clock.id])).rows[0];
      assert.equal(billed.n,category==="Apparel"?19:0);
    } finally {
      await client.query("rollback");
      client.release();
    }
  } else {
    assert.equal(clock.storage_until,null);
    assert.equal(clock.id,null);
    assert.equal(clock.reminders,0);
    assert.equal(storageReport.pending_reviews[0].reason,"terms_unverified");
    await another.c.fetch(`/orders/${draft.public_no}/storage`,undefined,"GET",404);
    const admin=await staffLogin("admin");
    const pending=(await admin.fetch("/staff/storage/clocks")).pending_reviews;
    assert(pending.some((r:any)=>r.order_public_no===draft.public_no&&r.reason==="terms_unverified"));
  }
  const pdfPath="/orders/"+draft.id+"/report/versions/"+report.version;
  await another.c.fetch("/orders/"+draft.id+"/report",undefined,"GET",404);
  const {rows:[privatePhoto]}=await pool.query("select id from media_assets where task_id=$1 and result_id is not null limit 1",[task.id]);
  assert(privatePhoto);
  await another.c.fetch("/media/"+privatePhoto.id,undefined,"GET",404);
  const ticket=await c.fetch(pdfPath+"/pdf");
  const url=new URL(ticket.url);
  const download=url.pathname.slice("/api/v1".length)+url.search;
  const pdf=await c.fetch(download);
  assert.equal(pdf.pdf.subarray(0,4).toString(),"%PDF");
  assert(pdf.pdf.includes(Buffer.from("/Subtype /Image")));
  await c.fetch(pdfPath+"/file",undefined,"GET",403);
  await c.fetch(download.replace(/expires=\d+/,"expires=1"),undefined,"GET",403);
  await another.c.fetch(download,undefined,"GET",404);
  const forward=category==="Home goods";
  const destination=forward?{recipient:"Forwarder",phone:"00000000000",address:"Forwarder test address",member_code:"TEST-QCW"}
    :{recipient:"Seller",phone:"00000000000",address:"Seller test address"};
  const orderEntry=category==="Apparel";
  const instructionPath=orderEntry?"/orders/"+draft.id+"/dispositions":"/me/items/"+itemId+"/dispositions";
  const instr=await c.fetch(instructionPath,{action:forward?"to_forwarder":"return_to_seller",
    ...(orderEntry?{item_id:itemId}:{}),terms_version_id:terms.find((t:{kind:string})=>t.kind==="terms").id,destination,
    ...(!forward?{return_info:{requested_from_seller:true,customer_pays_shipping:true}}:{})},"POST",201);
  const {shipment,actual}=await shipOne(c,staff,desk.rates[0].id,instr.id,itemId);
  const outbound=await c.fetch("/shipments/"+shipment.shipment_id+"/tracking");
  assert.equal(outbound.tracking_no,actual);assert.equal(outbound.direction,forward?"outbound_forward":"outbound_return");assert.equal(outbound.warehouse_state,"shipped");
  await another.c.fetch("/shipments/"+shipment.shipment_id+"/tracking",undefined,"GET",404);
  await another.c.fetch("/shipments/"+shipment.shipment_id,undefined,"GET",404);
  if(category==="Apparel") {
    const admin=await staffLogin("admin");
    const staffPath="/staff/orders/by-number/"+draft.public_no;
    const search=(query:string)=>"/staff/orders?"+new URLSearchParams({query});
    for(const identifier of [draft.public_no.toLowerCase(),tracking,detail.items[0].code]) {
      assert.deepEqual((await admin.fetch(search(identifier))).rows.map((row:{id:string})=>row.id),[draft.id]);
    }
    assert.deepEqual((await admin.fetch(search("NO-MATCH-"+randomUUID()))).rows,[]);
    await admin.fetch("/staff/orders/by-number/QW-000000000000",undefined,"GET",404);
    await c.fetch(staffPath,undefined,"GET",403);
    await inspector.fetch(staffPath,undefined,"GET",403);
    await staff.fetch(search(tracking),undefined,"GET",403);
    const staffView=await admin.fetch(staffPath);
    assert.equal(staffView.items[0].custody_state,"outbound");
    assert.equal(staffView.items[0].location,null);
    assert(staffView.paid_at);
    assert(staffView.report_published_at);
    assert.equal(staffView.parcels[0].code,detail.parcel.code);
    assert(staffView.parcels[0].received_at);
    assert.equal(staffView.shipments[0].tracking_norm,actual);
    assert(!("destination_snapshot" in staffView.shipments[0]));
    assert(staffView.activity.some((entry:{action:string})=>entry.action==="submit_order"));
    await assert.rejects(pool.query("update tracking_records set org_id=$2 where id=$1",
      [outbound.tracking_id,another.registration.org_id]),{code:"23503"});
  }
  assert.equal((await c.fetch("/me/items")).items[0].custody_state,"outbound");
  const returned={revision:shipment.revision+1,item_ids:[itemId],location_id:loc,evidence_ids:[await staff.photo("dispatch")],received_at:new Date().toISOString()};
  const confirmedReturn=await staff.fetch("/staff/shipments/"+shipment.shipment_id+"/receive-return",returned);
  const repeated=await staff.fetch("/staff/shipments/"+shipment.shipment_id+"/receive-return",returned);
  assert.equal(confirmedReturn.return_status,"complete");assert.equal(repeated.revision,confirmedReturn.revision);
  assert.equal((await c.fetch("/me/items")).items[0].custody_state,"stored");
  const customerReturn=await c.fetch("/shipments/"+shipment.shipment_id);
  assert.equal(customerReturn.state,"returned");
  assert.equal(Date.parse(customerReturn.items[0].returned_at),Date.parse(returned.received_at));
  const dispatchDetail=await staff.fetch("/staff/dispatch-batches/"+(await pool.query("select batch_id from shipments where id=$1",[shipment.shipment_id])).rows[0].batch_id);
  assert.equal(dispatchDetail.shipments[0].state,"returned");
  assert.equal((await staff.fetch("/staff/dispatch-batches?state=returned&reference="+actual)).rows[0].returns,1);
  assert(dispatchDetail.shipments[0].items[0].received_at);
  if(category==="Apparel") {
    const {rows:[reference]}=await pool.query(`insert into reference_samples(id,item_id,org_id,revision,authorization_snapshot,expires_at,state)
      values($1,$2,$3,1,'{}',now()+interval '1 day','active') returning id`,[randomUUID(),itemId,registration.org_id]);
    assert.equal((await c.fetch("/me/reference-samples")).items[0].reference_id,reference.id);
    assert.deepEqual((await another.c.fetch("/me/reference-samples")).items,[]);
  }
});
}

test("33 physical items from three parcels share one order, report and selective return",async()=>{
  const {c,terms,registration}=await signCustomer();
  const offers=(await historicalTemplateRates(await c.fetch("/catalog"))).offers;
  const ordered=[
    {sku:"apparel-inspection-1",quantity:28},
    {sku:"bags-shadow",quantity:1},
    {sku:"home-shadow",quantity:1},
    {sku:"apparel-compare-3",quantity:3},
  ].map(({sku,quantity})=>{
    const offer=offers.find((o:{sku_code:string})=>o.sku_code===sku);
    assert(offer,"Missing offer "+sku);
    return {offer,quantity};
  });
  const tracks=Array.from({length:3},()=>("ZT"+randomUUID().slice(0,8).toUpperCase()));
  const {draft,quote}=await createAndPay(c,ordered.map(({offer,quantity})=>({
    category_id:offer.category_id,offer_id:offer.offer_id,quantity,
    ...(offer.service==="compare"?{items:tracks.map((tracking_no,index)=>({supplier_alias:`Supplier ${index+1}`,tracking_no}))}:{}),
  })),terms,{free_days:90,timezone:"Asia/Shanghai",policy_version:"HISTORICAL-90"});
  const amount=ordered.reduce((total,{offer,quantity})=>total+(offer.rules.package_cents??offer.rules.unit_cents*quantity),0);
  assert.equal(quote.amount_cents,amount);
  const path="/orders/"+draft.id;
  const order=await c.fetch(path);
  assert.equal(order.items.length,33);
  assert.deepEqual(order.parcels,[]);
  const separate=await c.replayHistoricalOrder("/orders",{lines:[{category_id:ordered[0].offer.category_id,offer_id:ordered[0].offer.offer_id,quantity:1}]},"POST",201);
  const withoutOrder={category:"receipt_mismatch",subject:"Review the declared quantities",message:"Check this order's seller waybills."};
  const issue={...withoutOrder,order_id:draft.id};
  const other=(await signCustomer()).c;
  await other.fetch("/me/cases",issue,"POST",404);
  await c.fetch("/me/cases",withoutOrder,"POST",422);
  const createdCase=await c.fetch("/me/cases",issue);
  assert.deepEqual((await c.fetch(path)).cases,[{id:createdCase.id,public_no:createdCase.public_no,subject:issue.subject,state:"open"}]);
  assert.deepEqual((await c.fetch("/orders/"+separate.id)).cases,[]);
  await c.fetch("/cases/"+createdCase.id+"?order="+draft.public_no);
  await c.fetch("/cases/"+createdCase.id+"?order="+separate.public_no,undefined,"GET",404);

  const staff=await staffLogin("receiving"),inspector=await staffLogin("inspector"),reviewer=await staffLogin("reviewer");
  const desk=await staff.fetch("/staff/desk");
  const location=desk.locations.find((row:{code:string})=>row.code==="R-01").id;
  const itemIds:string[]=[],inbound:{adviceId:string;tracking:string}[]=[];
  const individual=order.items.filter((row:{service:string})=>row.service==="inspection");
  const comparison=order.items.filter((row:{service:string})=>row.service==="compare");
  for(const [batch,tracking] of tracks.entries()) {
    const advice=await c.fetch("/me/parcels",{address_id:registration.warehouse_address.id,carrier_code:"zto",tracking_no:tracking,order_ids:[draft.id]},"POST",201);
    inbound.push({adviceId:advice.id,tracking});
    const beforeIntake=(await c.fetch(path)).parcels.find((p:{id:string})=>p.id===advice.id);
    assert.equal(beforeIntake.transport_state,"unknown");
    assert.equal(beforeIntake.warehouse_state,null);
    const match=await staff.fetch("/staff/intake/lookup",{tracking_no:tracking,carrier_code:"zto"});
    assert.deepEqual(match.order_ids,[draft.id]);
    const pkg=await staff.fetch("/staff/intake/check-in",{tracking_no:tracking,advice_id:advice.id,carrier_code:"zto",outer_media_ids:[await staff.photo("intake_outer")]},"POST",201);
    const positions=[...individual.slice(batch*10,batch*10+10),comparison[batch]];
    const listed=positions.map(()=>({code:newSampleCode(),location_id:location}));
    const intake=await staff.fetch("/staff/packages/"+pkg.id+"/items",{revision:pkg.revision,items:listed},"POST",201);
    const {item_ids}=intake;
    assert.equal(item_ids.length,11);
    itemIds.push(...item_ids);
    for(const [index,position] of positions.entries()) {
      await staff.fetch("/staff/items/"+item_ids[index]+"/assign",{revision:1,order_line_id:position.order_line_id,
        expected_item_id:position.id,evidence_ids:[await staff.photo("label_photo")]});
    }
    assert.equal((await c.fetch(path)).state,"awaiting_samples","Assigning the last item must not close a parcel");
    await completeRecordedParcel(staff,pkg.id,intake,11);
    assert.equal((await c.fetch(path)).state,batch<2?"awaiting_samples":"queued");
  }
  assert.equal((await c.fetch(path)).parcels.length,3);
  const admin=await staffLogin("admin");
  const staffView=await admin.fetch("/staff/orders/by-number/"+draft.public_no);
  assert.deepEqual(staffView.parcels.map((p:{tracking_norm:string})=>p.tracking_norm),inbound.map(p=>p.tracking).sort());
  assert.equal(staffView.items.length,33);
  assert.equal(staffView.tickets[0].id,createdCase.id);
  assert(!(await c.fetch("/actions")).rows.some((action:{id:string})=>action.id===draft.id));
  assert.deepEqual((await c.fetch("/orders/"+separate.id)).parcels,[]);
  assert.equal(new Set(itemIds).size,33);
  const {rows:tasks}=await pool.query(`select t.id,t.revision,t.assignment_id,t.group_id
    from inspection_tasks t join order_lines l on l.id=t.order_line_id where l.order_id=$1 order by t.id`,[draft.id]);
  assert.equal(tasks.filter(task=>task.assignment_id).length,30);
  assert.equal(tasks.filter(task=>task.group_id).length,1);
  for(const [index,task] of tasks.entries()) {
    const taskPath="/staff/inspection-tasks/"+task.id;
    const started=await inspector.fetch(taskPath+"/start",{revision:task.revision});
    const view=await inspector.fetch(taskPath);
    assert.equal(view.components.length,task.group_id?3:1);
    if(index===tasks.length-1) {
      const pending=await c.fetch(path);
      const incomplete=await inspector.fetch("/staff/orders/"+draft.id+"/report/submit",{
        revision:pending.revision,task_ids:tasks.map(t=>t.id)
      },"POST",409);
      assert.equal(incomplete.error.code,"REPORT_INCOMPLETE");
    }
    if(task.group_id) {
      const members=(await c.fetch(path)).items.filter(item=>item.service==="compare");
      assert.equal(members.length,3);assert(members.every(item=>item.inspection_stage==="in_inspection"));
      for(const item of members)assert.equal((await staff.fetch("/staff/items/by-code?code="+item.code)).item.inspection_stage,"in_inspection");
    }
    await submitRequiredChecks(inspector,task.id,started.revision,view);
    if(task.group_id)assert((await c.fetch(path)).items.filter(item=>item.service==="compare").every(item=>item.inspection_stage==="inspected"));
  }
  const current=await c.fetch(path);
  const report=await inspector.fetch("/staff/orders/"+draft.id+"/report/submit",{revision:current.revision,task_ids:tasks.map(t=>t.id)});
  const reviewedBytes = new Map<number,Buffer>();
  const inspectLegacy = (version:number) => async (bytes:Buffer,pages:number) => {
    assert(pages > 1);
    const text = await inspectPdf(bytes, `
import sys, io
from pypdf import PdfReader
r=PdfReader(io.BytesIO(sys.stdin.buffer.read()))
assert r.metadata.producer == "pdf-lib-v4-reviewed"
assert len(r.pages)==int(sys.argv[1])
assert len(r.outline)==int(sys.argv[2])
destinations=[]
for n,page in enumerate(r.pages):
    for f in page["/Resources"]["/Font"].values():
        face=f.get_object()
        assert face["/ToUnicode"].get_data()
        desc=face["/DescendantFonts"][0].get_object()["/FontDescriptor"]
        assert 0 < len(desc["/FontFile2"].get_data()) < 500000
    for a in page.get("/Annots",[]):
        d=a.get_object().get("/Dest")
        if d: destinations.append(d)
    text=page.extract_text()
    assert f"Page {n+1} of {len(r.pages)}" in text
    print(text)
assert len(destinations)==len(r.outline)
for link,bookmark in zip(destinations,r.outline):
    assert link[0] == r.pages[r.get_destination_page_number(bookmark)].indirect_reference
    assert link[1] == "/XYZ" and link[3] == bookmark.top
`,String(pages),String(tasks.length+1));
    assert(text.includes("Contents") && text.includes("Scope & Exclusions"));
    if (version===2) for (const mark of ["Ø", "±0.5", "3 × 4", "20°"]) assert(text.includes(mark),mark);
    reviewedBytes.set(version,bytes);
    if (process.env.QCW_CAPTURE_REPORT_FIXTURES==="1") {
      const { mkdirSync, writeFileSync } = await import("node:fs");
      mkdirSync(".next/qc-report-review",{recursive:true});
      writeFileSync(`.next/qc-report-review/legacy-reviewed-v${version}.pdf`,bytes);
    }
  };
  const assertDelivery = async (version:number) => {
    const meta=await c.fetch(path+"/report/versions/"+version+"/pdf");
    const url=new URL(meta.url,origin);
    const file=await c.fetch(url.pathname.slice("/api/v1".length)+url.search);
    const reviewed=reviewedBytes.get(version);
    assert(reviewed && reviewed.equals(file.pdf),"The buyer must receive the independently reviewed file for v"+version);
    if (process.env.QCW_CAPTURE_REPORT_FIXTURES==="1") {
      const { writeFileSync } = await import("node:fs");
      writeFileSync(`.next/qc-report-review/legacy-delivered-v${version}.pdf`,file.pdf);
    }
  };
  await reviewCandidate(reviewer,"/staff/reports/"+report.id,1,inspectLegacy(1));
  for(let i=0;i<100;i++){if(!await workOnce())break;}
  await assertDelivery(1);
  const readStorage=async()=> (await pool.query(`select id,warehouse_item_id,free_started_at,free_until_at,free_window_days from storage_custody_clocks
    where order_id=$1 and clock_kind='post_report_free' order by warehouse_item_id`,[draft.id])).rows;
  const initialClocks=await readStorage();
  assert.equal(initialClocks.length,33);
  assert(initialClocks.every(row=>row.free_window_days===90));
  const published=await c.fetch(path+"/report");
  const sections=published.snapshot.sections as {service:string;results:{label:string;item:string}[]}[];
  assert.equal(sections.filter(s=>s.service==="inspection").length,30);
  const group=sections.find(s=>s.service==="compare");
  assert(group);
  assert.equal(new Set(group.results.map(r=>r.item)).size,3);
  const compared=current.items.filter((item:{service:string})=>item.service==="compare");
  assert.equal(new Set(compared.map((item:{package_code:string})=>item.package_code)).size,3);
  assert.deepEqual(compared.map((item:{declared_fields:{supplier_alias:string}})=>item.declared_fields.supplier_alias),
    ["Supplier 1","Supplier 2","Supplier 3"]);
  const labels=sections.flatMap(s=>s.results.map(r=>r.label));
  for(const expected of ["Visible condition","Hardware condition","Surface finish"]) assert(labels.includes(expected));
  assert.deepEqual(published.versions.map((v:{version:number})=>v.version),[1]);

  const reportId=(await pool.query("select report_id from report_versions where id=$1",[report.id])).rows[0].report_id;
  const amendReason="Clarified evidence captions. Ø 3 × 4 mm, ±0.5 mm at 20°.",amendPath="/staff/reports/"+reportId+"/amend";
  const amendBody={base_version:1,reason:amendReason},amendKey=randomUUID();
  const orderBeforeAmend=await c.fetch(path);
  await c.fetch(amendPath,amendBody,"POST",403);
  await inspector.fetch(amendPath,amendBody,"POST",403);
  const [amended,replayed]=await Promise.all([
    staff.fetch(amendPath,amendBody,"POST",200,amendKey),staff.fetch(amendPath,amendBody,"POST",200,amendKey),
  ]);
  assert.deepEqual(amended,replayed);
  assert.equal(amended.version,2);
  const pending=await staff.fetch(amendPath,amendBody,"POST",409);
  assert.equal(pending.error.code,"AMENDMENT_PENDING");
  const revisionId=amended.id,revisionPath="/staff/reports/"+revisionId;
  assert((await staff.fetch("/staff/reports?order="+draft.public_no)).rows.some((v:{id:string})=>v.id===revisionId));
  const preview=await staff.fetch(revisionPath);
  assert.equal(preview.base_snapshot.order_no,draft.public_no);
  assert.deepEqual(preview.snapshot.sections,published.snapshot.sections);
  await c.fetch(revisionPath,undefined,"GET",403);
  await staff.fetch(revisionPath+"/submit-revision",{revision:1},"POST",409);
  const edit={revision:1,changes:[{section:0,result:0,status:"NOT_TESTED",typed_value:null,reason:"The original result needs clarification."}]};
  await reviewer.fetch(revisionPath,edit,"PATCH",409);
  await staff.fetch(revisionPath,{...edit,changes:[{...edit.changes[0],section:999}]},"PATCH",422);
  const corrected=await staff.fetch(revisionPath,edit,"PATCH");
  await staff.fetch(revisionPath,edit,"PATCH",409);
  const submitted=await staff.fetch(revisionPath+"/submit-revision",{revision:corrected.revision});
  const staffId=(await staff.fetch("/me")).actor.id;
  await pool.query("insert into staff_roles(user_id,role) values($1,'reviewer')",[staffId]);
  try {
    assert.equal((await staff.fetch(revisionPath+"/approve",{revision:submitted.revision,
      checklist:["reviewed_en","evidence_checked"]},"POST",409)).error.code,"SELF_REVIEW_FORBIDDEN");
  } finally {
    await pool.query("delete from staff_roles where user_id=$1 and role='reviewer'",[staffId]);
  }
  const returned=await reviewer.fetch(revisionPath+"/reject",{revision:submitted.revision,reason:"Clarify the revised observation."});
  const draftAgain=await staff.fetch(revisionPath);
  assert.equal(draftAgain.review_feedback,"Clarify the revised observation.");
  assert.equal(draftAgain.state,"draft");
  const resubmitted=await staff.fetch(revisionPath+"/submit-revision",{revision:draftAgain.revision});
  assert.equal(returned.state,"draft");
  await c.fetch(path+"/report/versions/2",undefined,"GET",404);
  assert.deepEqual((await c.fetch(path+"/report")).versions.map((v:{version:number})=>v.version),[1]);
  await reviewCandidate(reviewer,revisionPath,resubmitted.revision,inspectLegacy(2));
  await staff.fetch(revisionPath,{...edit,revision:resubmitted.revision},"PATCH",409);
  const mediaId=published.snapshot.sections[0].results[0].evidence_ids[0];
  const mediaFile=(await pool.query("select f.key,f.data from private_files f join media_assets m on m.object_key=f.key where m.id=$1",[mediaId])).rows[0];
  await pool.query("update private_files set data=$2 where key=$1",[mediaFile.key,Buffer.from("transient unreadable evidence fixture")]);
  try {
    await assert.rejects(workOnce());
    assert.equal((await c.fetch(path+"/report")).version,1);
    assert.equal((await staff.fetch(revisionPath)).state,"qa_approved");
    assert.equal((await pool.query("select count(*)::int n from private_files where key=$1",["reports/"+revisionId+".pdf"])).rows[0].n,0);
    assert.equal((await pool.query("select count(*)::int n from notifications where order_id=$1 and template='report.amended'",[draft.id])).rows[0].n,0);
  } finally {
    await pool.query("update private_files set data=$2 where key=$1",[mediaFile.key,mediaFile.data]);
    await pool.query("update outbox_events set attempts=10,next_attempt_at=now() where type='report.render' and payload->>'version_id'=$1",[revisionId]);
  }
  const job=(await pool.query("select id from outbox_events where type='report.render' and payload->>'version_id'=$1",[revisionId])).rows[0];
  const recoveryAdmin=await staffLogin("admin");
  const failures=await recoveryAdmin.fetch("/staff/admin/jobs");
  assert.equal(failures.max_attempts,10);
  const listedJob=failures.rows.find((j:{id:string})=>j.id===job.id);
  assert.equal(listedJob.order_number,draft.public_no);
  assert(!("payload" in listedJob));
  const retryPath="/staff/admin/jobs/"+job.id+"/retry";
  const repair={attempts:10,reason:"Restored the temporarily unreadable evidence image."};
  await c.fetch("/staff/admin/jobs",undefined,"GET",403);
  await staff.fetch(retryPath,repair,"POST",403);
  await recoveryAdmin.fetch(retryPath,{...repair,attempts:9},"POST",409);
  await pool.query("update sessions set mfa_at=now()-interval '11 minutes' where token_hash=$1",[recoveryAdmin.sessionHash()]);
  assert.equal((await recoveryAdmin.fetch(retryPath,repair,"POST",403)).error.code,"STAFF_REAUTH_REQUIRED");
  await recoveryAdmin.login("admin@qcw.test");
  const retryKey=randomUUID();
  const [scheduled,retryReplay]=await Promise.all([
    recoveryAdmin.fetch(retryPath,repair,"POST",200,retryKey),recoveryAdmin.fetch(retryPath,repair,"POST",200,retryKey),
  ]);
  assert.deepEqual(scheduled,retryReplay);
  assert.equal(scheduled.state,"pending");
  await recoveryAdmin.fetch(retryPath,repair,"POST",409);
  assert.equal((await pool.query("select count(*)::int n from audit_events where action='retry_outbox' and after->>'job_id'=$1",[job.id])).rows[0].n,1);
  for(let i=0;i<100;i++){if(!await workOnce())break;}
  await recoveryAdmin.fetch(retryPath,repair,"POST",409);
  assert.equal((await c.fetch(path)).state,orderBeforeAmend.state);
  assert.equal((await c.fetch(path)).revision,orderBeforeAmend.revision);
  assert.equal((await pool.query("select count(*)::int n from notifications where order_id=$1 and template='report.amended'",[draft.id])).rows[0].n,1);
  const latest=await c.fetch(path+"/report"),history=await c.fetch(path+"/report/versions/1");
  assert.deepEqual(await readStorage(),initialClocks,"Publishing a correction cannot restart the 33 original custody periods.");
  assert.equal(latest.version,2);
  assert.equal(latest.amend_reason,amendReason);
  assert.deepEqual(latest.versions.map((v:{version:number})=>v.version),[2,1]);
  const reportList="/me/reports?reference="+draft.public_no;
  const versions=(await c.fetch(reportList)).rows;
  assert.deepEqual(versions.map((v:{version:number;is_current:boolean})=>[v.version,v.is_current]),[[2,true],[1,false]]);
  assert.deepEqual((await c.fetch(reportList+"&version=1")).rows.map((v:{version:number})=>v.version),[1]);
  assert.match(published.snapshot.report_no,/^RP\d{6}\d{3,4}$/);
  assert.equal(published.snapshot.report_no,"RP"+draft.public_no.slice(2));
  assert.equal((await c.fetch("/me/reports?reference="+published.snapshot.report_no)).rows.length,2);
  assert.deepEqual((await other.fetch(reportList)).rows,[]);
  await c.fetch(reportList+"&version=0",undefined,"GET",422);
  assert.deepEqual((await c.fetch(reportList+"&page=1")).rows,versions);
  assert.deepEqual(await c.fetch(reportList+"&page=2"),{rows:[],page:2,has_more:false});
  assert.deepEqual((await c.fetch(reportList+"&latest=1&page=1")).rows.map(row=>row.version),[2]);
  await c.fetch(reportList+"&page=0",undefined,"GET",422);
  assert.equal(history.state,"superseded");
  assert.deepEqual(history.snapshot,published.snapshot);
  await assertDelivery(2);
  await assertDelivery(1);
  // Simulate a same-length storage fault in this disposable database.
  // Preserve both approved records; a newer version cannot substitute for v1.
  for (const [version,versionId] of [[1,report.id],[2,revisionId]] as const) {
    const reviewed=reviewedBytes.get(version)!;
    const stored=(await pool.query("select pdf_key,pdf_sha256 from report_versions where id=$1",[versionId])).rows[0];
    assert.equal(stored.pdf_sha256,createHash("sha256").update(reviewed).digest("hex"));
    const ticket=await c.fetch(path+"/report/versions/"+version+"/pdf");
    const url=new URL(ticket.url,origin);
    const download=url.pathname.slice("/api/v1".length)+url.search;
    await other.fetch(download,undefined,"GET",404);
    await c.fetch(path+"/report/versions/"+(3-version)+"/file"+url.search,undefined,"GET",403);
    const altered=Buffer.from(reviewed);
    altered[altered.length-1]^=1;
    const replace=async (from:Buffer,to:Buffer)=>{
      const result=await pool.query("update private_files set data=$2 where key=$1 and data=$3",[stored.pdf_key,to,from]);
      assert.equal(result.rowCount,1);
    };
    await replace(reviewed,altered);
    try {
      const fault=await c.fetch(download,undefined,"GET",502);
      assert.equal(fault.error.code,"ARTIFACT_INTEGRITY_MISMATCH");
      assert(!JSON.stringify(fault).includes(stored.pdf_sha256) && !JSON.stringify(fault).includes(stored.pdf_key));
      await assertDelivery(3-version);
    } finally { await replace(altered,reviewed); }
    assert((await c.fetch(download)).pdf.equals(reviewed));
  }
  const sharesPath=path+"/report/versions/1/shares";
  const anonymous=new Client();
  const shareSetting=process.env.REPORT_SHARING_ENABLED;
  try {
    process.env.REPORT_SHARING_ENABLED="0";
    assert.equal((await c.fetch(sharesPath)).enabled,false);
    await c.fetch(sharesPath,{days:7},"POST",403);
    process.env.REPORT_SHARING_ENABLED="1";
    await other.fetch(sharesPath,undefined,"GET",404);
    await other.fetch(sharesPath,{days:7},"POST",404);
    await c.fetch(path+"/report/versions/99/shares",{days:7},"POST",404);
    await c.fetch(sharesPath,{days:2},"POST",422);
    const shareKey=randomUUID();
    const [shared,replayed]=await Promise.all([
      c.fetch(sharesPath,{days:7},"POST",201,shareKey),c.fetch(sharesPath,{days:7},"POST",201,shareKey),
    ]);
    assert.deepEqual(shared,replayed);
    await c.fetch(sharesPath,{days:30},"POST",409,shareKey);
    const token=new URL(shared.url).pathname.split("/").at(-1)!;
    const publicPath="/public/report-shares/"+token,photoPath=publicPath+"/photos/0/0/0";
    assert.equal(token.length,43);
    const response=await handle(new Request(origin+"/api/v1"+publicPath),publicPath);
    assert.equal(response.headers.get("cache-control"),"private, no-store");
    assert.equal(response.headers.get("x-robots-tag"),"noindex, nofollow");
    assert.equal(response.headers.get("referrer-policy"),"no-referrer");
    const publicReport=await response.json();
    assert.equal(publicReport.version,1);
    assert.equal(publicReport.order_number,draft.public_no);
    assert(!JSON.stringify(publicReport).includes(mediaId));
    assert(!("inspector_id" in publicReport.sections[0]));
    assert.equal(publicReport.sections[0].results[0].reason,undefined);
    assert((await anonymous.fetch(photoPath)).image.length>0);
    await anonymous.fetch(publicPath+"/photos/0/0/999999",undefined,"GET",404);
    await anonymous.fetch("/media/"+mediaId,undefined,"GET",401);
    const expiry=await c.fetch(sharesPath,{days:1},"POST",201);
    await pool.query("update report_shares set expires_at=now()-interval '1 minute' where id=$1",[expiry.id]);
    await anonymous.fetch("/public/report-shares/"+new URL(expiry.url).pathname.split("/").at(-1),undefined,"GET",404);
    const {rows:[saved]}=await pool.query(`select s.token_hash,k.response::text receipt from report_shares s
      join idempotency_keys k on k.key=$2 where s.id=$1`,[shared.id,shareKey]);
    assert.equal(saved.token_hash,createHash("sha256").update(token).digest("hex"));
    assert(!saved.receipt.includes(token));
    const revoke="/me/report-shares/"+shared.id;
    await other.fetch(revoke,{},"DELETE",404);
    const revoked=await c.fetch(revoke,{},"DELETE");
    assert.deepEqual(await c.fetch(revoke,{},"DELETE"),revoked);
    await anonymous.fetch(publicPath,undefined,"GET",404);
    await anonymous.fetch(photoPath,undefined,"GET",404);
    const unavailable=await handle(new Request(origin+"/api/v1"+photoPath),photoPath);
    assert.equal(unavailable.headers.get("cache-control"),"private, no-store");
    assert.equal(unavailable.headers.get("referrer-policy"),"no-referrer");
    assert.equal((await c.fetch(sharesPath)).shares.find((s:{id:string})=>s.id===shared.id).state,"revoked");
    assert.equal((await c.fetch(path+"/report/versions/1")).version,1);
  } finally {
    if(shareSetting===undefined)delete process.env.REPORT_SHARING_ENABLED;
    else process.env.REPORT_SHARING_ENABLED=shareSetting;
  }
  await c.fetch(path+"/report/versions/1/pdf");
  await other.fetch(path+"/report/versions/1",undefined,"GET",404);
  await assert.rejects(pool.query("update report_versions set amend_reason='mutate history' where id=$1",[report.id]),{code:"23514"});

  const itemId=itemIds[0],termsVersion=terms.find((t:{kind:string})=>t.kind==="terms").id;
  const returnIntent={action:"return_to_seller",terms_version_id:termsVersion,
    return_info:{requested_from_seller:true,customer_pays_shipping:true}};
  const returnPath="/me/items/"+itemId+"/dispositions";
  await c.fetch(returnPath,returnIntent,"POST",422);
  const returnBody={...returnIntent,item_id:itemId,destination:{recipient:"Seller",phone:"00000000000",address:"Seller test address"}};
  await c.fetch("/orders/"+separate.id+"/dispositions",returnBody,"POST",404);
  await other.fetch(path+"/dispositions",returnBody,"POST",404);
  await c.fetch(path+"/dispositions",{...returnBody,return_info:{...returnIntent.return_info,deadline:"2000-01-01T00:00:00.000Z"}},"POST",409);
  const instruction=await c.fetch(path+"/dispositions",returnBody,"POST",201);
  const active=(await c.fetch(path)).items.find((item:{item_id:string})=>item.item_id===itemId).instruction;
  assert.deepEqual(active,{id:instruction.id,action:"return_to_seller",state:"requested",can_cancel:true,awaiting_batch:true});
  const {shipment,actual}=await shipOne(c,staff,desk.rates[0].id,instruction.id,itemId);
  assert.equal((await c.fetch("/shipments/"+shipment.shipment_id+"/tracking")).tracking_no,actual);
  assert.deepEqual((await c.fetch(path)).shipments.map((record:{tracking_norm:string})=>record.tracking_norm),[actual]);
  assert.deepEqual((await c.fetch("/orders/"+separate.id)).shipments,[]);
  for(const {adviceId,tracking} of inbound) assert.equal((await c.fetch("/me/parcels/"+adviceId+"/tracking")).tracking_no,tracking);
  const {items}=await c.fetch("/me/items");
  assert.equal(items.filter((x:{custody_state:string})=>x.custody_state==="outbound").length,1);
  assert.equal(items.filter((x:{custody_state:string})=>x.custody_state==="stored").length,32);
  await pool.query("update orders set state='closed',closed_at=now() where id=$1",[draft.id]);
  const closedBefore=await c.fetch(path);
  const secondAmend=await reviewer.fetch(amendPath,{base_version:2,reason:"Clarified the published measurement explanation."});
  const secondPath="/staff/reports/"+secondAmend.id;
  const secondSaved=await reviewer.fetch(secondPath,{revision:1,changes:[{
    section:0,result:0,status:"NOT_TESTED",typed_value:null,reason:"Measurement was outside the commissioned scope.",
  }]},"PATCH");
  const secondSubmitted=await reviewer.fetch(secondPath+"/submit-revision",{revision:secondSaved.revision});
  const reportAdmin=await staffLogin("admin");
  await reportAdmin.fetch("/media/"+mediaId);
  await reviewCandidate(reportAdmin,secondPath,secondSubmitted.revision,inspectLegacy(3));
  for(let i=0;i<100;i++){if(!await workOnce())break;}
  await assertDelivery(3);
  await assertDelivery(2);
  await assertDelivery(1);
  const closedAfter=await c.fetch(path);
  assert.equal((await c.fetch(path+"/report")).version,3);
  const reportUpdates=(await c.fetch("/me/notifications")).rows.filter((n:{order_number:string;report_version:number})=>
    n.order_number===draft.public_no&&n.report_version);
  assert.deepEqual(reportUpdates.map((n:{report_version:number})=>n.report_version),[3,2,1]);
  assert.equal(closedAfter.state,"closed");
  assert.equal(closedAfter.revision,closedBefore.revision);
  assert.equal((await c.fetch("/me/items")).items.find((i:{item_id:string})=>i.item_id===itemId).custody_state,"outbound");

  const retained=itemIds[4],missingReturn=itemIds[5];
  const previous=(await c.fetch("/me/desk")).items.find((item:{item_id:string})=>item.item_id===retained);
  await c.fetch("/me/items/"+missingReturn+"/dispositions",returnIntent,"POST",422);
  const selected=itemIds.slice(1,4);
  const destination={recipient:"Forwarder",phone:"00000000000",address:"Fixture address",member_code:"TEST-FORWARDER"};
  const instructions=await Promise.all(selected.map(item=>c.fetch("/me/items/"+item+"/dispositions",{
    action:"to_forwarder",terms_version_id:termsVersion,destination,
  },"POST",201)));
  const batch=await c.fetch("/dispatch-batches",{disposition_ids:instructions.map(i=>i.id)},"POST",201);
  const confirmed=await c.fetch("/dispatch-batches/"+batch.batch_id+"/confirm",{revision:batch.revision});
  const batchPath="/staff/dispatch-batches/"+batch.batch_id;
  const parcels=[{item_ids:[selected[0],selected[2]],weight_g:620},{item_ids:[selected[1]],weight_g:380}];
  const quoteBody={revision:confirmed.revision,rate_version_id:desk.rates[0].id,parcels};
  await staff.fetch(batchPath+"/quote",{...quoteBody,parcels:[parcels[0],{...parcels[1],item_ids:[selected[0]]}]},"POST",409);
  const originalQuote=await staff.fetch(batchPath+"/quote",quoteBody);
  await staff.fetch(batchPath+"/quote",{...quoteBody,revision:originalQuote.revision},"POST",409);
  await pool.query("update dispatch_quote_versions set expires_at=now()-interval '1 minute' where id=$1",[originalQuote.quote_id]);
  const expiredQuote=await c.fetch(path+"/quotes/"+originalQuote.quote_id);
  assert.equal(expiredQuote.state,"expired");
  await c.fetch("/quotes/"+originalQuote.quote_id+"/accept",{revision:originalQuote.revision},"POST",409);
  const splitQuote=await staff.fetch(batchPath+"/quote",{...quoteBody,revision:originalQuote.revision});
  assert.equal(splitQuote.revision,originalQuote.revision+1);
  const scopedQuote=path+"/quotes/"+splitQuote.quote_id;
  assert.equal((await c.fetch(scopedQuote)).state,"open");
  assert.deepEqual(await c.fetch("/quotes/"+splitQuote.quote_id),await c.fetch(scopedQuote));
  await other.fetch("/quotes/"+splitQuote.quote_id,undefined,"GET",404);
  await c.fetch("/orders/"+separate.id+"/quotes/"+splitQuote.quote_id,undefined,"GET",404);
  await other.fetch(scopedQuote,undefined,"GET",404);
  const savedQuote=(await c.fetch("/me/desk")).quotes.find((q:{id:string})=>q.id===splitQuote.quote_id);
  assert.equal(savedQuote.snapshot.destination.member_code,destination.member_code);
  assert.deepEqual(savedQuote.snapshot.parcels.map(({amount_cents,...parcel}:{amount_cents:number})=>{
    assert(amount_cents>0);return parcel;
  }),parcels);
  assert.equal(savedQuote.snapshot.parcels.reduce((sum:number,p:{amount_cents:number})=>sum+p.amount_cents,savedQuote.snapshot.handling_cents),splitQuote.amount_cents);
  assert.deepEqual(Object.keys(savedQuote.item_codes).sort(),selected.slice().sort());
  assert((await c.fetch("/actions")).rows.some((action:{id:string})=>action.id===splitQuote.quote_id));
  assert(!(await other.fetch("/me/desk")).quotes.some((q:{id:string})=>q.id===splitQuote.quote_id));
  for(let i=0;i<150;i++) {if(!await workOnce()) break;}
  assert((await c.fetch("/me/notifications")).rows.some(row=>row.template==="dispatch.quoted"&&row.quote_id===splitQuote.quote_id));
  const charge=await c.fetch("/quotes/"+splitQuote.quote_id+"/accept",{revision:splitQuote.revision});
  assert(!(await c.fetch("/actions")).rows.some((action:{id:string})=>action.id===splitQuote.quote_id));
  assert((await c.fetch("/actions")).rows.some((action:{id:string})=>action.id===charge.charge_item_id));
  const checkout=await c.fetch("/charges/"+charge.charge_item_id+"/checkout",{quote_revision:splitQuote.revision});
  await c.fetch("/checkout/demo/"+checkout.attempt_id,{});
  assert.equal((await c.fetch(scopedQuote)).state,"paid");
  assert(!(await c.fetch("/actions")).rows.some((action:{id:string})=>action.id===charge.charge_item_id));
  const heldItem=parcels[1].item_ids[0];
  const originalHold=(await pool.query("select revision,location_id,identity_state,condition_state from warehouse_items where id=$1",[heldItem])).rows[0];
  await staff.fetch(`/staff/items/${heldItem}/quarantine`,{revision:originalHold.revision,reason:"Second outbound parcel requires fixture verification."});
  const dispatchQueue=(state:string)=>"/staff/dispatch-batches?"+new URLSearchParams({state,reference:batch.batch_id});
  assert.equal((await staff.fetch(dispatchQueue("packing"))).rows[0].id,batch.batch_id);
  assert.equal((await staff.fetch(dispatchQueue("blocked"))).rows[0].has_quarantine,true);
  const shipments=[];
  for(const parcel of parcels) {
    if(parcel===parcels[1]) {
      assert.deepEqual((await staff.fetch(dispatchQueue("packing"))).rows,[]);
      assert.equal((await staff.fetch(dispatchQueue("handover"))).rows[0].id,batch.batch_id);
      await pool.query("update warehouse_items set location_id=$2,identity_state=$3,condition_state=$4 where id=$1",
        [heldItem,originalHold.location_id,originalHold.identity_state,originalHold.condition_state]);
    }
    shipments.push(await staff.fetch(batchPath+"/parcels",{...parcel,revision:splitQuote.revision+1,quote_id:splitQuote.quote_id,
      packed_media_ids:[await staff.photo("dispatch")]},"POST",201));
  }
  const work=(await staff.fetch("/staff/desk")).batches.find((b:{id:string})=>b.id===batch.batch_id);
  assert.deepEqual(work.packed_item_ids.sort(),selected.slice().sort());
  await c.fetch("/shipments/"+shipments[0].shipment_id,undefined,"GET",404);
  const outboundWaybills=new Set<string>();
  for(const [index,packed] of shipments.entries()) {
    const tracking="YTO"+randomUUID().slice(0,8).toUpperCase();
    await staff.fetch("/staff/shipments/"+packed.shipment_id+"/handover",{revision:packed.revision,item_ids:parcels[index].item_ids,
      carrier_code:"yto",tracking_no:tracking,evidence_ids:[await staff.photo("dispatch")],handed_at:new Date().toISOString()});
    const record=await c.fetch("/shipments/"+packed.shipment_id+"/tracking");
    assert.equal(record.direction,"outbound_forward");
    assert.equal(record.tracking_no,tracking);
    outboundWaybills.add(record.tracking_no);
    const details=await c.fetch(path+"/shipments/"+packed.shipment_id);
    assert.deepEqual(await c.fetch("/shipments/"+packed.shipment_id),details);
    assert.equal(details.tracking_norm,tracking);
    assert.equal(details.weight_g,parcels[index].weight_g);
    assert.equal(details.items.length,parcels[index].item_ids.length);
    await c.fetch("/orders/"+separate.id+"/shipments/"+packed.shipment_id,undefined,"GET",404);
    await other.fetch(path+"/shipments/"+packed.shipment_id,undefined,"GET",404);
  }
  assert.equal(outboundWaybills.size,2);
  const deliveredBatch=(await c.fetch("/me/desk")).active_batches.find((row:{id:string})=>row.id===batch.batch_id);
  assert.deepEqual(deliveredBatch.outbound_shipments.map((shipment:{id:string})=>shipment.id).sort(),
    shipments.map(shipment=>shipment.shipment_id).sort());
  assert.equal(deliveredBatch.quote_amount_cents,splitQuote.amount_cents);
  const retention=await c.fetch("/me/items/"+retained+"/dispositions",{action:"retain",terms_version_id:termsVersion},"POST",201);
  const storage=await staff.fetch("/staff/dispositions/"+retention.id+"/storage-quote",{});
  const storageQuote=(await c.fetch("/me/desk")).quotes.find((q:{id:string})=>q.id===storage.quote_id);
  assert.equal(storageQuote.snapshot.days,30);
  assert.equal((await c.fetch(path+"/quotes/"+storage.quote_id)).purpose,"storage");
  assert.deepEqual(Object.keys(storageQuote.item_codes),[retained]);
  await pool.query("update storage_quotes set expires_at=now()+interval '2 seconds' where id=$1",[storage.quote_id]);
  const previousFee=await c.fetch("/quotes/"+storage.quote_id+"/accept",{revision:storage.revision});
  const previousStorageCheckout=await c.fetch("/charges/"+previousFee.charge_item_id+"/checkout",{quote_revision:storage.revision});
  await pool.query("select pg_sleep(2)");
  const storagePath=path+"/quotes/"+storage.quote_id;
  const issueStorage="/staff/dispositions/"+retention.id+"/storage-quote";
  const startPreviousStorage="/charges/"+previousFee.charge_item_id+"/checkout";
  assert.equal((await c.fetch(storagePath)).state,"expired");
  assert.deepEqual(await c.fetch("/quotes/"+storage.quote_id),await c.fetch(storagePath));
  assert(!(await c.fetch("/actions")).rows.some(row=>row.id===previousFee.charge_item_id));
  assert.equal((await c.fetch(startPreviousStorage,{quote_revision:storage.revision},"POST",409)).error.code,"QUOTE_EXPIRED");
  const stripeSession="cs_test_"+randomUUID();
  await pool.query("update payments set provider_ref=$2 where id=$1",[previousStorageCheckout.attempt_id,stripeSession]);
  const {actor:storageOwner}=await c.fetch("/me");
  async function sendStorageEvent(kind:string,paid:boolean) {
    const keys=["QCW_DEMO","STRIPE_SECRET_KEY","STRIPE_WEBHOOK_SECRET"] as const;
    const previous=keys.map(key=>process.env[key]);
    try {
      [process.env.QCW_DEMO,process.env.STRIPE_SECRET_KEY,process.env.STRIPE_WEBHOOK_SECRET]=["0","sk_test_fixture","whsec_fixture"];
      const body=JSON.stringify({id:"evt_fixture_"+randomUUID(),object:"event",livemode:false,type:kind,data:{object:{
        id:stripeSession,amount_total:previousFee.amount_cents,currency:"usd",payment_status:paid?"paid":"unpaid",
        payment_intent:paid?"pi_fixture_"+randomUUID():null,metadata:{payment_id:previousStorageCheckout.attempt_id,
          charge_item_id:previousFee.charge_item_id,org_id:storageOwner.org},
      }}});
      const signature=Stripe.webhooks.generateTestHeaderString({payload:body,secret:"whsec_fixture"});
      const endpoint="/webhooks/stripe";
      for(let i=0;i<2;i++) {
        const response=await handle(new Request(origin+"/api/v1"+endpoint,{method:"POST",body,headers:{"stripe-signature":signature}}),endpoint);
        assert.equal(response.status,200);
      }
    } finally {
      for(const [index,key] of keys.entries()) {
        if(previous[index]===undefined) delete process.env[key];
        else process.env[key]=previous[index];
      }
    }
  }
  assert.equal((await c.fetch(storagePath)).state,"processing");
  assert(!(await staff.fetch("/staff/desk")).retain.some(row=>row.id===retention.id));
  await staff.fetch(issueStorage,{},"POST",409);
  await sendStorageEvent("checkout.session.expired",false);
  assert((await staff.fetch("/staff/desk")).retain.some(row=>row.id===retention.id&&row.renewal));
  const renewed=await staff.fetch(issueStorage,{});
  assert.equal(renewed.revision,storage.revision+1);
  assert.equal(renewed.amount_cents,storage.amount_cents);
  await staff.fetch(issueStorage,{},"POST",409);
  assert.equal((await c.fetch(storagePath)).state,"inactive");
  assert((await c.fetch("/actions")).rows.some(row=>row.id===renewed.quote_id&&row.kind==="quote"));
  await other.fetch(path+"/quotes/"+renewed.quote_id,undefined,"GET",404);
  await other.fetch("/quotes/"+renewed.quote_id,undefined,"GET",404);
  await staff.fetch("/quotes/"+renewed.quote_id,undefined,"GET",403);
  for(let i=0;i<150;i++) {if(!await workOnce()) break;}
  const storageNotices=(await pool.query("select dedupe_key from notifications where dedupe_key=any($1::text[])",[
    ["storage.quoted:"+storage.quote_id,"storage.quoted:"+renewed.quote_id],
  ])).rows;
  assert.deepEqual(storageNotices,[{dedupe_key:"storage.quoted:"+renewed.quote_id}]);
  assert((await c.fetch("/me/notifications")).rows.some(row=>row.template==="storage.quoted"&&row.quote_id===renewed.quote_id));
  const foreignUser=(await other.fetch("/me")).actor.id,foreignNotice=randomUUID();
  await pool.query(`insert into notifications(id,user_id,template,locale,payload,dedupe_key)
    values($1,$2,'storage.quoted','en',$3,$4)`,[foreignNotice,foreignUser,{quote_id:renewed.quote_id},"isolation:"+foreignNotice]);
  assert.equal((await other.fetch("/me/notifications")).rows.find(row=>row.id===foreignNotice).quote_id,null);
  const storageFee=await c.fetch("/quotes/"+renewed.quote_id+"/accept",{revision:renewed.revision});
  const storageCheckout=await c.fetch("/charges/"+storageFee.charge_item_id+"/checkout",{quote_revision:renewed.revision});
  await c.fetch("/checkout/demo/"+storageCheckout.attempt_id,{});
  await c.fetch("/checkout/demo/"+storageCheckout.attempt_id,{});
  assert.equal((await c.fetch("/quotes/"+renewed.quote_id)).state,"paid");
  await sendStorageEvent("checkout.session.async_payment_succeeded",true);
  assert.equal((await pool.query("select count(*)::int n from tickets where category='payment_refund' and details->>'payment_id'=$1",[previousStorageCheckout.attempt_id])).rows[0].n,1);
  const storageBill=(await c.fetch("/me/billing")).charges.find((row:{charge_item_id:string})=>row.charge_item_id===storageFee.charge_item_id);
  assert.deepEqual(storageBill.order_ids,[draft.id]);
  assert(storageBill.posted_at);
  assert.equal((await pool.query("select count(*)::int n from storage_periods where charge_id=any($1::uuid[])",[[previousFee.charge_item_id,storageFee.charge_item_id]])).rows[0].n,1);
  const inventory=(await c.fetch("/me/desk")).items;
  const retainedNow=inventory.find((item:{item_id:string})=>item.item_id===retained);
  assert.equal(retainedNow.custody_state,"stored");
  const previousDeadline=previous.storage_until?Date.parse(previous.storage_until):0;
  assert(Date.parse(retainedNow.storage_until)>Math.max(previousDeadline,Date.now()));
  assert.equal(inventory.find((item:{item_id:string})=>item.item_id===missingReturn).custody_state,"stored");
  const storedDetail=(await c.fetch(path)).items.find((item:{item_id:string})=>item.item_id===retained);
  assert.equal(storedDetail.paid_storage_until,retainedNow.storage_until);
  assert.equal(storedDetail.instruction,null);
  assert.equal((await pool.query("select 1 from storage_periods where charge_id=$1",[storageFee.charge_item_id])).rowCount,1);

  const compareItemIds=compared.map((item:{item_id:string})=>item.item_id);
  const separateDecisions=[
    {...returnBody,item_id:compareItemIds[0]},
    {action:"retain",terms_version_id:termsVersion,item_id:compareItemIds[1]},
    {action:"to_forwarder",terms_version_id:termsVersion,item_id:compareItemIds[2],destination},
  ];
  for(const decision of separateDecisions) {
    assert.equal((await c.fetch(path+"/dispositions",decision,"POST",201)).state,"requested");
  }
  const compareDecisions=(await c.fetch(path)).items.filter((item:{service:string})=>item.service==="compare");
  assert.deepEqual(compareDecisions.map((item:{instruction:{action:string}})=>item.instruction.action),
    ["return_to_seller","retain","to_forwarder"]);

  const referenceItem=itemIds[6];
  await c.fetch(path+"/dispositions",{action:"reserve_reference",terms_version_id:termsVersion,item_id:referenceItem},"POST",201);
  const {pending_reference_tasks}=await staff.fetch("/staff/storage");
  const task=pending_reference_tasks.find((row:{item_id:string})=>row.item_id===referenceItem);
  const safe=desk.locations.find((row:{code:string})=>row.code==="A-04-02-03");
  assert(task);
  const referenceCode=inventory.find((item:{item_id:string})=>item.item_id===referenceItem).code;
  const sealed=await staff.fetch("/staff/storage/move",{item_id:referenceItem,revision:task.item_revision,
    location_id:safe.id,scanned_item_code:referenceCode,scanned_location_code:safe.code,seal_code:task.seal_code});
  assert.equal(sealed.reference_activated,true);
  const splitInventory=(await c.fetch("/me/desk")).items;
  assert.equal(splitInventory.find((item:{item_id:string})=>item.item_id===referenceItem).reference_sample.state,"active");
  for(const shipped of [itemId,...selected]) {
    assert.equal(splitInventory.find((item:{item_id:string})=>item.item_id===shipped).custody_state,"outbound");
  }
});

test("unmatched intake remains private until a staff evidence decision",async()=>{
  const {c}=await signCustomer(),another=(await signCustomer()).c;
  const staff=await staffLogin("receiving"),support=await staffLogin("admin");
  const tracking="ZT"+randomUUID().slice(0,8).toUpperCase();
  const outer=await staff.photo("intake_outer");
  const input={tracking_no:tracking,carrier_code:"zto",outer_media_ids:[outer]};
  const missingNote=await staff.fetch("/staff/intake/check-in",input,"POST",422);
  assert.equal(missingNote.error.code,"UNMATCHED_PARCEL_NOTE_REQUIRED");
  const pkg=await staff.fetch("/staff/intake/check-in",{...input,condition_note:"Receiving code missing."},"POST",201);
  assert.equal(pkg.state,"unmatched");
  const desk=await staff.fetch("/staff/desk");
  const quarantine=desk.locations.find((location:{code:string})=>location.code==="Q-01");
  const saved=await staff.fetch("/staff/packages/"+pkg.id+"/items",{revision:pkg.revision,items:[{code:newSampleCode(),location_id:quarantine.id}]},"POST",201);
  async function claim(client:Client) {
    const photo=await sharp({create:{width:100,height:80,channels:3,background:"#11736d"}}).png().toBuffer();
    const form=new FormData();
    form.set("photo",new Blob([new Uint8Array(photo)],{type:"image/png"}),"seller.png");
    form.set("tracking_no",tracking);form.set("carrier_code","zto");
    return client.fetch("/me/intake-claims",form,"POST",201);
  }
  const application=await claim(c),competing=await claim(another);
  assert.notEqual(competing.public_no,application.public_no);
  const claimCase="/cases/"+application.id;
  const submitted=await c.fetch(claimCase);
  assert.equal(submitted.ownership_review.tracking_no,tracking);
  assert.equal(submitted.ownership_review.advice_id,null);
  await another.fetch(claimCase,undefined,"GET",404);
  await another.fetch("/media/"+submitted.ownership_review.proof_id,undefined,"GET",404);
  await c.fetch("/media/"+submitted.ownership_review.proof_id);
  await c.fetch(claimCase+"/messages",{revision:submitted.revision,body:"The seller confirmed the shipment label."});
  assert.equal((await claim(c)).id,application.id);
  const pending=(await c.fetch("/me/intake-claims")).rows;
  assert.equal(pending.length,1);
  assert.deepEqual(pending[0],{id:application.id,public_no:application.public_no,state:"waiting_internal",decision:null,
    tracking_no:tracking,carrier_code:"zto",advice_id:null});
  assert.deepEqual((await c.fetch("/me/intake-claims?page=2")).rows,[]);
  assert.equal((await another.fetch("/me/intake-claims")).rows[0].id,competing.id);
  await staff.fetch("/me/intake-claims",undefined,"GET",403);
  assert.equal((await c.fetch("/me/items")).items.length,0);
  await c.fetch("/media/"+outer,undefined,"GET",404);
  const queue=(await support.fetch("/staff/admin/desk")).claims;
  const target=queue.find((x:{public_no:string})=>x.public_no===application.public_no);
  assert.deepEqual(target.outer_photo_ids,[outer]);
  assert.equal(target.can_decide,true);
  await support.fetch("/media/"+outer);
  const other=queue.find((x:{public_no:string})=>x.public_no===competing.public_no);
  const decision={decision:"approve",reason:"Seller proof and physical label were verified."};
  await staff.fetch("/staff/intake-claims/"+target.id+"/decision",decision,"POST",403);
  const decisionPath="/staff/intake-claims/"+target.id+"/decision",decisionKey=randomUUID();
  const [original,replayed]=await Promise.all([
    support.fetch(decisionPath,decision,"POST",200,decisionKey),
    support.fetch(decisionPath,decision,"POST",200,decisionKey),
  ]);
  assert.deepEqual(replayed,original);
  await support.fetch(decisionPath,decision,"POST",409);
  await support.fetch("/staff/intake-claims/"+other.id+"/decision",decision,"POST",409);
  await support.fetch("/staff/intake-claims/"+other.id+"/decision",{decision:"reject",reason:"Private evidence review."});
  assert.equal((await c.fetch("/me/items")).items[0].item_id,saved.item_ids[0]);
  assert.equal((await another.fetch("/me/items")).items.length,0);
  const advices=(await c.fetch("/me/desk")).advices;
  assert.equal(advices[0].tracking_norm,tracking);
  await another.fetch("/me/parcels/"+advices[0].id+"/tracking",undefined,"GET",404);
  const approved=await c.fetch(claimCase);
  assert.equal(approved.ownership_review.advice_id,advices[0].id);
  assert.deepEqual(approved.events.map((row:{body:string})=>row.body),[
    "The seller confirmed the shipment label.","We verified ownership. You can now open the parcel from this case."]);
  assert.equal((await c.fetch("/me/intake-claims")).rows[0].advice_id,advices[0].id);
  const rejected=await another.fetch("/cases/"+other.id);
  assert.equal(rejected.ownership_review.decision,"reject");
  assert.equal(rejected.ownership_review.advice_id,null);
  assert.equal(rejected.events.length,1);
  assert.match(rejected.events[0].body,/could not verify ownership/);
  const decisionKeys=[target.id,other.id].map(id=>"intake-claim.decision:"+id).concat("package.received:"+pkg.id);
  for(let i=0;i<120&&(await pool.query("select 1 from notifications where dedupe_key=any($1::text[])",[decisionKeys])).rowCount!==decisionKeys.length;i++)
    if(!(await workOnce())) break;
  assert.equal((await c.fetch("/me/notifications")).rows.filter((row:{case_id:string})=>row.case_id===application.id).length,1);
  assert.equal((await another.fetch("/me/notifications")).rows.filter((row:{case_id:string})=>row.case_id===other.id).length,1);
  const receivedNotice=(await c.fetch("/me/notifications")).rows.find((row:{advice_id:string})=>row.advice_id===advices[0].id);
  assert.equal(receivedNotice.parcel_tracking_number,tracking);
  assert(!(await another.fetch("/me/notifications")).rows.some((row:{parcel_tracking_number:string})=>row.parcel_tracking_number===tracking));
});

test("tracking verification and signed Chinese carrier delivery stay separate from physical receipt",async()=>{
  const {c,registration}=await signCustomer(),another=(await signCustomer()).c;
  const tracking="SF"+randomUUID().slice(0,8).toUpperCase();
  const advice=await c.fetch("/me/parcels",{address_id:registration.warehouse_address.id,tracking_no:tracking},"POST",201);
  const path="/me/parcels/"+advice.id;
  const {revision}=await c.fetch(path+"/tracking-verification");
  assert.deepEqual((await c.fetch(path+"/tracking")).allowed_actions,["verify_tracking"]);
  await another.fetch(path+"/tracking-verification",undefined,"GET",404);
  await c.fetch(path+"/tracking-verification",{revision,carrier_code:"sf"},"POST",422);
  const phone="13800000000";
  await c.fetch(path+"/tracking-verification",{revision,carrier_code:"sf",phone});
  const t=(await c.fetch(path+"/tracking")).tracking_id;
  const secret=(await pool.query("select source_phone_ciphertext from tracking_records where id=$1",[t])).rows[0].source_phone_ciphertext;
  assert(!secret.includes(Buffer.from(phone)));
  assert.equal(decryptSecret(secret),phone);
  const token=randomBytes(32).toString("hex"),salt=randomBytes(32).toString("hex");
  await pool.query(`insert into tracking_subscriptions(tracker_id,provider,callback_token,salt_ciphertext,credential_version,status)
    values($1,'kuaidi100',$2,$3,'test','active')`,[t,token,encryptSecret(salt)]);
  const callback="/webhooks/tracking/kuaidi100/"+token;
  const param=JSON.stringify({lastResult:{com:"shunfeng",nu:tracking,state:"3",data:[{context:"快件已签收",ftime:"2026-10-30 15:03:00"}]}});
  const signature=createHash("md5").update(param+salt).digest("hex").toUpperCase();
  function notifyProvider(sign:string) {
    return handle(new Request(origin+"/api/v1"+callback,{method:"POST",body:new URLSearchParams({sign,param})}),callback);
  }
  assert.equal((await notifyProvider("0".repeat(32))).status,400);
  assert.equal((await notifyProvider(signature)).status,200);
  assert.equal((await notifyProvider(signature)).status,200);
  for(let i=0;i<100;i++){if(!await workOnce())break;}
  const english=await c.fetch(path+"/tracking?locale=en");
  assert.equal(english.transport_state,"delivered");
  assert.equal(english.warehouse_state,null);
  assert.equal(english.warehouse_receipt,undefined);
  assert.deepEqual(english.events,[]);
  const staff=await staffLogin("receiving");
  const chinese=(await staff.fetch("/staff/tracking")).rows.find((row:{id:string})=>row.id===t);
  assert.equal(chinese.events[0].text,"快件已签收");
  assert.equal((await c.fetch("/me/items")).items.length,0);
  const photo=await staff.photo("intake_outer");
  const conditionNote="Private warehouse handling note";
  const received=await staff.fetch("/staff/intake/check-in",{tracking_no:tracking,carrier_code:"sf",advice_id:advice.id,
    outer_media_ids:[photo],outer_condition:"crushed",condition_note:conditionNote},"POST",201);
  const receipt=(await c.fetch(path+"/tracking")).warehouse_receipt;
  const {rows:[stored]}=await pool.query("select received_at,received_quantity from packages where id=$1",[received.id]);
  assert.deepEqual(receipt,{received_at:stored.received_at.toISOString(),logged_item_count:stored.received_quantity,outer_condition:"crushed"});
  assert(!JSON.stringify(await c.fetch(path+"/tracking")).includes(conditionNote));
  await another.fetch(path+"/tracking",undefined,"GET",404);
  await c.fetch("/media/"+photo,undefined,"GET",404);
});

test("staff quote is versioned, private and can activate 101 positions with explicit zero-charge authorization",async()=>{
  const {c,terms}=await signCustomer(),another=(await signCustomer()).c;
  const offer=(await c.fetch("/catalog")).offers.find((o:{sku_code:string})=>o.sku_code==="apparel-inspection-1");
  const line={category_id:offer.category_id,offer_id:offer.offer_id,quantity:100};
  const original=await c.replayHistoricalOrder("/orders",{lines:[line]},"POST",201);
  const path="/orders/"+original.id;
  const draft=await c.replayHistoricalOrder(path,{revision:original.revision,lines:[{...line,quantity:101}]},"PATCH");
  await c.replayHistoricalOrder(path,{revision:original.revision,lines:[line]},"PATCH",409);
  await c.replayHistoricalOrder(path+"/quotes",{revision:draft.revision},"POST",422);
  await c.replayHistoricalOrder(path+"/manual-quote-request",{revision:draft.revision,reason:"101 units require a custom quote."});
  await another.replayHistoricalOrder(path+"/manual-quote-request",{revision:draft.revision,reason:"Unauthorized."},"POST",404);
  const admin=await staffLogin("admin");
  const entry=(await admin.fetch("/staff/admin/desk")).manualQuotes.find((q:{order_id:string})=>q.order_id===draft.id);
  const termsIds=terms.map((t:{id:string})=>t.id);
  const input={revision:draft.revision,reason:"Approved local zero-charge fixture",expires_at:new Date(Date.now()+3600000).toISOString(),
    terms_version_ids:termsIds,lines:[{order_line_id:entry.lines[0].id,amount_cents:0,business_days:5}]};
  const staffPath="/staff/orders/"+draft.id+"/quotes";
  await (await staffLogin("receiving")).fetch(staffPath,input,"POST",403);
  const previous=await admin.replayHistoricalOrder(staffPath,input,"POST",201);
  const current=await admin.replayHistoricalOrder(staffPath,input,"POST",201);
  assert.notEqual(previous.id,current.id);
  assert.equal((await c.fetch(path)).manual_quote.id,current.id);
  const acknowledgements={scope_notice:true,samples_not_batch:true,seller_refund_is_mine:true,no_certification:true,restricted_items:true};
  const body={revision:draft.revision,terms_version_ids:termsIds,acknowledgements};
  await c.replayHistoricalOrder(path+"/submit",{...body,quote_id:previous.id},"POST",404);
  const result=await c.replayHistoricalOrder(path+"/submit",{...body,quote_id:current.id});
  assert.equal(result.order.state,"awaiting_samples");
  const chargeId=result.charge.charge_item_id;
  const paid=await c.fetch("/charges/"+chargeId+"/checkout",{quote_revision:current.revision});
  assert.equal(paid.state,"paid");
  const {ensureIntegrationProvidersSeeded}=await import("../packages/core/integrations-admin");
  await transaction(ensureIntegrationProvidersSeeded);
  const {rows:[paypal]}=await pool.query("select enabled,lifecycle_state from integration_providers where provider_key='paypal_manual'");
  await pool.query("update integration_providers set enabled=true,lifecycle_state='enabled' where provider_key='paypal_manual'");
  try {
    const rejectedInvoice=await c.fetch("/charges/"+chargeId+"/paypal-invoice",{},"POST",409);
    assert.equal(rejectedInvoice.error.code,"ALREADY_PAID");
  } finally {
    await pool.query("update integration_providers set enabled=$1,lifecycle_state=$2 where provider_key='paypal_manual'",[paypal.enabled,paypal.lifecycle_state]);
  }
  assert.equal((await c.fetch(path)).items.length,101);
  const {rows:[count]}=await pool.query("select count(*)::int n from payments where charge_item_id=$1",[chargeId]);
  assert.equal(count.n,0);
});

test("expired manual inspection quotes can be renewed on the same order without rewriting the accepted charge",async()=>{
  const {c,terms}=await signCustomer(),other=(await signCustomer()).c;
  const admin=await staffLogin("admin");
  const offer=(await c.fetch("/catalog")).offers.find((row:{sku_code:string})=>row.sku_code==="apparel-inspection-1");
  const order=await c.replayHistoricalOrder("/orders",{lines:[{category_id:offer.category_id,offer_id:offer.offer_id,quantity:101}]},"POST",201);
  const path="/orders/"+order.id,requestPath=path+"/manual-quote-request";
  const terms_version_ids=terms.map(term=>term.id);
  const acknowledgements={scope_notice:true,samples_not_batch:true,seller_refund_is_mine:true,no_certification:true,restricted_items:true};
  const actionStates=async()=>((await c.fetch("/actions")).rows as {reference:string;state:string}[])
    .filter(row=>row.reference===order.public_no).map(row=>row.state);
  const listedQuotes=async()=>((await c.fetch("/me/desk")).inspectionQuotes as {order_number:string;id:string}[])
    .filter(row=>row.order_number===order.public_no).map(row=>row.id);
  async function issue(revision:number,seconds:number,cents:number) {
    const entry=(await admin.fetch("/staff/admin/desk")).manualQuotes.find((row:{order_id:string})=>row.order_id===order.id);
    assert(entry);
    assert.equal(entry.revision,revision);
    return admin.replayHistoricalOrder("/staff/orders/"+order.id+"/quotes",{
      revision,reason:"Manual renewal fixture",expires_at:new Date(Date.now()+seconds*1000).toISOString(),terms_version_ids,
      lines:[{order_line_id:entry.lines[0].id,amount_cents:cents,business_days:7}],
    },"POST",201);
  }
  async function waitForExpiry(id:string) {
    await pool.query("select pg_sleep(greatest(0,extract(epoch from expires_at-clock_timestamp()))+.02) from inspection_quotes where id=$1",[id]);
  }
  function accept(revision:number,quote_id:string,status=200) {
    return c.replayHistoricalOrder(path+"/submit",{revision,quote_id,terms_version_ids,acknowledgements},"POST",status);
  }
  const initialRequest={revision:order.revision,reason:"Inspect 101 samples"};
  const request=await c.replayHistoricalOrder(requestPath,initialRequest);
  const first=await issue(order.revision,2,12700);
  assert.deepEqual(await actionStates(),["manual_quote_ready"]);
  assert.deepEqual(await listedQuotes(),[first.id]);
  assert.equal((await c.replayHistoricalOrder(requestPath,initialRequest)).state,"offered");
  await waitForExpiry(first.id);
  assert.equal((await c.fetch(path)).manual_quote.state,"expired");
  assert.deepEqual(await actionStates(),["manual_quote_expired"]);
  assert.deepEqual(await listedQuotes(),[]);
  await accept(order.revision,first.id,409);
  await other.replayHistoricalOrder(requestPath,initialRequest,"POST",404);
  assert.deepEqual(await c.replayHistoricalOrder(requestPath,{...initialRequest,reason:"Refresh expired quote"}),{id:request.id,state:"requested"});
  assert.deepEqual(await actionStates(),[]);

  const second=await issue(order.revision,2,12900);
  const accepted=await accept(order.revision,second.id);
  const oldCharge=accepted.charge.charge_item_id;
  const previousCheckout=await c.fetch("/charges/"+oldCharge+"/checkout",{quote_revision:second.revision});
  const renew={revision:accepted.order.revision,reason:"Refresh previously accepted quote"};
  assert.equal((await c.replayHistoricalOrder(requestPath,renew,"POST",409)).error.code,"ORDER_NOT_EDITABLE");
  await waitForExpiry(second.id);
  await pool.query("update payments set state='processing' where id=$1",[previousCheckout.attempt_id]);
  await c.replayHistoricalOrder(requestPath,renew,"POST",409);
  assert.equal((await c.fetch(path)).manual_quote_renewable,false);
  await pool.query("update payments set state='canceled' where id=$1",[previousCheckout.attempt_id]);
  assert.equal((await c.fetch(path)).manual_quote_renewable,true);
  assert.deepEqual(await actionStates(),["manual_quote_expired"]);
  assert.equal((await c.replayHistoricalOrder(requestPath,renew)).state,"requested");
  assert.deepEqual(await actionStates(),[]);

  const third=await issue(accepted.order.revision,120,13500);
  assert.equal((await c.fetch(path)).manual_quote.id,third.id);
  assert.deepEqual(await actionStates(),["manual_quote_ready"]);
  assert.deepEqual(await listedQuotes(),[third.id]);
  for(let i=0;i<80&&await workOnce();i++) {/* Drain queued notifications. */}
  const notices=(await pool.query("select payload->>'quote_id' id from notifications where order_id=$1 and template='quote.offered'",[order.id])).rows;
  assert.deepEqual(notices,[{id:third.id}]);
  const renewed=await accept(accepted.order.revision,third.id);
  assert.equal(renewed.order.id,order.id);
  assert.equal(renewed.charge.amount_cents,13500);
  assert.deepEqual((await pool.query("select amount_cents,voided_at is not null superseded from charge_items where id=$1",[oldCharge])).rows,
    [{amount_cents:12900,superseded:true}]);
  assert.deepEqual(await listedQuotes(),[]);
  const checkout=await c.fetch("/charges/"+renewed.charge.charge_item_id+"/checkout",{quote_revision:third.revision});
  await c.fetch("/checkout/demo/"+checkout.attempt_id,{});
  assert.equal((await c.fetch(path)).items.length,101);
});

function setFixtureEnv(t:import("node:test").TestContext,values:Record<string,string|undefined>) {
  const previous=Object.fromEntries(Object.keys(values).map(key=>[key,process.env[key]]));
  function apply(env:Record<string,string|undefined>) {
    for(const [key,value] of Object.entries(env)) {
      if(value===undefined)delete process.env[key];
      else process.env[key]=value;
    }
  }
  t.after(()=>apply(previous));
  apply(values);
}
function providerGet(path:string,query="",cookies="") {
  return handle(new Request(origin+"/api/v1"+path+query,{headers:{cookie:cookies}}),path);
}

test("checkout withholds expired links and retains Stripe sessions for payment reconciliation",async t=>{
  const {c,terms}=await signCustomer();
  const {actor}=await c.fetch("/me");
  const offer=(await c.fetch("/catalog")).offers.find((o:{sku_code:string})=>o.sku_code==="apparel-inspection-1");
  async function acceptedInspection(seconds:number) {
    const draft=await c.replayHistoricalOrder("/orders",{lines:[{category_id:offer.category_id,offer_id:offer.offer_id,quantity:1}]},"POST",201);
    const path="/orders/"+draft.id;
    const quote=await c.replayHistoricalOrder(path+"/quotes",{revision:draft.revision},"POST",201);
    await pool.query("update inspection_quotes set expires_at=clock_timestamp()+make_interval(secs=>$2) where id=$1",[quote.id,seconds]);
    const accepted=await c.replayHistoricalOrder(path+"/submit",{revision:draft.revision,quote_id:quote.id,terms_version_ids:terms.map(term=>term.id),
      acknowledgements:{scope_notice:true,samples_not_batch:true,seller_refund_is_mine:true,no_certification:true,restricted_items:true}});
    await pool.query("update orders set is_test=false where id=$1",[draft.id]);
    const chargeId=accepted.charge.charge_item_id;
    return {path,quote,chargeId,draft,checkoutPath:"/charges/"+chargeId+"/checkout",body:{quote_revision:quote.revision}};
  }
  const existing=await acceptedInspection(3);
  const actionFor=async (id:string)=>(await c.fetch("/actions")).rows.find(row=>row.id===id);
  const billFor=async ()=>(await c.fetch("/me/desk?include_items=0&include_activity=0&charge="+existing.chargeId))
    .bills.find(row=>row.charge_item_id===existing.chargeId);
  const currentAction=await actionFor(existing.draft.id);
  assert.equal(currentAction.state,"awaiting_payment");
  assert(currentAction.due_at);
  let crossing:Awaited<ReturnType<typeof acceptedInspection>>|undefined;
  setFixtureEnv(t,{QCW_DEMO:"0",STRIPE_SECRET_KEY:"sk_test_fixture",STRIPE_WEBHOOK_SECRET:"whsec_fixture"});
  const CommonJsStripe:typeof Stripe=createRequire(import.meta.url)("stripe");
  const sessionPrototypes=new Set([Stripe,CommonJsStripe].map(StripeClient=>
    Object.getPrototypeOf(new StripeClient("sk_test_fixture").checkout.sessions)));
  const remote=new Map<string,{id:string;status:"open"|"complete"|"expired";url:string|null;metadata?:Record<string,string>;amount_total?:number;currency?:string;livemode?:boolean}>();
  let duringRetrieve:(()=>Promise<void>)|undefined;
  let retrieved=0;
  async function waitForExpiry(quoteId:string) {
    await pool.query("select pg_sleep(greatest(0,extract(epoch from expires_at-clock_timestamp()))+.02) from inspection_quotes where id=$1",[quoteId]);
  }
  for(const sessions of sessionPrototypes) {
    t.mock.method(sessions,"create",async(params:Stripe.Checkout.SessionCreateParams)=>{
      const id="cs_test_"+randomUUID();
      const session={id,status:"open" as const,url:"https://checkout.stripe.com/c/pay/"+id,metadata:params.metadata as Record<string,string>,
        amount_total:Number(params.line_items?.[0].price_data?.unit_amount),currency:"usd",livemode:false};
      remote.set(id,session);
      if(crossing&&params.client_reference_id===crossing.chargeId) await waitForExpiry(crossing.quote.id);
      return session;
    });
    t.mock.method(sessions,"retrieve",async(id:string)=>{
      retrieved++;
      assert(remote.has(id),"Look up only a session created for this fixture");
      await duringRetrieve?.();
      return remote.get(id);
    });
    t.mock.method(sessions,"expire",async(id:string)=>{
      const session=remote.get(id)!;assert(session);session.status="expired";session.url=null;return session;
    });
  }
  const key=randomUUID();
  const first=await c.fetch(existing.checkoutPath,existing.body,"POST",200,key);
  assert.deepEqual(await c.fetch(existing.checkoutPath,existing.body,"POST",200,key),first);
  const remoteId=[...remote.keys()][0];
  const confirmedAt=Math.floor(Date.now()/1000);
  assert.equal(first.checkout_url,remote.get(remoteId)?.url);
  assert.equal(remote.size,1);

  await waitForExpiry(existing.quote.id);
  const previousPayment=await c.fetch(existing.path+"/payment");
  assert.equal(previousPayment.state,"open");
  assert.equal(previousPayment.previous_checkout_expired,true);
  assert.equal((await c.fetch("/me/orders?q="+existing.draft.public_no)).rows[0].payment_state,"reconciliation");
  assert.equal((await actionFor(existing.draft.id)).state,"inspection_payment_reconciliation");
  assert.equal((await actionFor(existing.draft.id)).due_at,null);
  const unresolvedBill=await billFor();
  assert.equal(unresolvedBill.inspection_payment_state,"reconciliation");
  assert.equal(unresolvedBill.inspection_order_number,existing.draft.public_no);
  const repeated=await c.fetch(existing.checkoutPath,existing.body,"POST",409,key);
  const resumed=await c.fetch(existing.checkoutPath,existing.body,"POST",409);
  assert.equal(repeated.error.code,"QUOTE_EXPIRED");
  assert.deepEqual(resumed,repeated);
  assert.equal(retrieved,3,"Each checkout retry revalidates the current remote session without returning an expired link.");
  assert.equal(remote.size,1);
  assert.equal((await pool.query("select provider_ref,state from payments where id=$1",[first.attempt_id])).rows[0].state,"requires_payment");

  remote.set(remoteId,{id:remoteId,status:"complete",url:null});
  assert.deepEqual(await c.fetch(existing.checkoutPath,existing.body),{state:"processing",charge_item_id:existing.chargeId});
  assert.equal((await c.fetch(existing.path)).state,"awaiting_payment");
  const paymentIntent="pi_fixture_"+randomUUID();
  async function sendEvent(type:string,paymentStatus:string,sessionId=remoteId,fixture=existing,attemptId=first.attempt_id) {
    const payload=JSON.stringify({id:"evt_fixture_"+randomUUID(),object:"event",livemode:false,type,created:confirmedAt,
      data:{object:{id:sessionId,payment_status:paymentStatus,amount_total:fixture.quote.amount_cents,currency:"usd",
        payment_intent:paymentIntent,metadata:{payment_id:attemptId,charge_item_id:fixture.chargeId,org_id:actor.org}}}});
    const webhook="/webhooks/stripe";
    const signature=Stripe.webhooks.generateTestHeaderString({payload,secret:"whsec_fixture"});
    const response=await handle(new Request(origin+"/api/v1"+webhook,{method:"POST",body:payload,headers:{"stripe-signature":signature}}),webhook);
    assert.equal(response.status,200);
  }
  await sendEvent("checkout.session.completed","unpaid");
  assert.equal((await billFor()).inspection_payment_state,"processing");
  assert.equal(await actionFor(existing.draft.id),undefined);
  await sendEvent("checkout.session.async_payment_succeeded","paid");
  assert.equal((await c.fetch(existing.path)).state,"awaiting_samples");
  assert.equal((await actionFor(existing.draft.id)).state,"awaiting_samples");
  assert.equal((await billFor()).inspection_payment_state,"paid");
  assert.deepEqual(await c.fetch(existing.checkoutPath,existing.body,"POST",200,key),{state:"paid",charge_item_id:existing.chargeId});

  process.env.QCW_DEMO="1";
  try { crossing=await acceptedInspection(2); }
  finally { process.env.QCW_DEMO="0"; }
  const crossingKey=randomUUID();
  const tooLate=await c.fetch(crossing.checkoutPath,crossing.body,"POST",409,crossingKey);
  assert.equal(tooLate.error.code,"QUOTE_EXPIRED");
  assert.deepEqual(await c.fetch(crossing.checkoutPath,crossing.body,"POST",409,crossingKey),tooLate);
  const attempts=(await pool.query("select provider_ref,state from payments where charge_item_id=$1",[crossing.chargeId])).rows;
  assert.deepEqual(attempts,[{provider_ref:[...remote.keys()][1],state:"requires_payment"}]);
  assert.equal(remote.size,2);
  await transaction(db=>expireCheckout(db,remote.get(attempts[0].provider_ref)!.metadata!.payment_id));
  assert.equal(remote.get(attempts[0].provider_ref)!.status,"expired");

  process.env.QCW_DEMO="1";
  const failed=await acceptedInspection(120);
  process.env.QCW_DEMO="0";
  const pending=await c.fetch(failed.checkoutPath,failed.body);
  const pendingSession=[...remote.values()].find(s=>s.metadata?.payment_id===pending.attempt_id)!;
  pendingSession.status="complete";
  pendingSession.url=null;
  duringRetrieve=()=>sendEvent("checkout.session.async_payment_failed","unpaid",pendingSession.id,failed,pending.attempt_id);
  const raceKey=randomUUID();
  const raced=await c.fetch(failed.checkoutPath,failed.body,"POST",409,raceKey);
  duringRetrieve=undefined;
  assert.equal(raced.error.code,"CHECKOUT_ATTEMPT_EXPIRED");
  assert.equal((await pool.query("select state from payments where id=$1",[pending.attempt_id])).rows[0].state,"failed");
  const retry=await c.fetch(failed.checkoutPath,failed.body,"POST",200,raceKey);
  assert.notEqual(retry.attempt_id,pending.attempt_id);
  assert.equal(retry.state,"requires_payment");
});

test("Google and Microsoft authorization requests use PKCE and reject mismatched or replayed callbacks",async t=>{
  setFixtureEnv(t,{GOOGLE_CLIENT_ID:"google-fixture",GOOGLE_CLIENT_SECRET:"google-secret-fixture",
    MICROSOFT_CLIENT_ID:"microsoft-fixture",MICROSOFT_CLIENT_SECRET:"microsoft-secret-fixture"});
  const personal="https://login.microsoftonline.com/9188040d-6c67-4c5b-b112-36a304b66dad/v2.0";
  const discovery=new Map([
    ["https://accounts.google.com/.well-known/openid-configuration",["https://accounts.google.com","https://accounts.google.com/o/oauth2/v2/auth"]],
    ["https://login.microsoftonline.com/consumers/v2.0/.well-known/openid-configuration",[personal,"https://login.microsoftonline.com/consumers/oauth2/v2.0/authorize"]],
  ]);
  const fetch=t.mock.method(globalThis,"fetch",async (input:URL|string)=>{
    const cfg=discovery.get(String(input));
    assert(cfg,"Only fixture discovery is expected");
    return Response.json({issuer:cfg[0],authorization_endpoint:cfg[1],token_endpoint:cfg[1]+"/fixture-token",response_types_supported:["code"]});
  });
  for(const provider of ["google","microsoft"]) {
    const base="/auth/"+provider;
    const next=provider==="google"?"/orders/new?offer=fixture#scope":"//external.example/path";
    const start=await providerGet(base+"/start","?"+new URLSearchParams({next}));
    assert.equal(start.status,303);
    const auth=new URL(start.headers.get("location")!);
    assert.equal(auth.searchParams.get("redirect_uri"),origin+"/api/v1"+base+"/callback");
    assert.equal(auth.searchParams.get("code_challenge_method"),"S256");
    assert(auth.searchParams.get("nonce") && auth.searchParams.get("code_challenge"));
    const state=auth.searchParams.get("state")!;
    const browser=start.headers.getSetCookie().find(x=>x.startsWith("qcw_browser="))!.split(";")[0];
    const query="?error=access_denied&state="+encodeURIComponent(state);
    assert.equal((await providerGet(base+"/callback",query,"qcw_browser=wrong")).headers.get("location"),"/login?oauth=failed");
    const cancelled=new URL((await providerGet(base+"/callback",query+"&next=%2Faccount",browser)).headers.get("location")!,origin);
    assert.equal(cancelled.pathname,"/login");
    assert.equal(cancelled.searchParams.get("oauth"),"cancelled");
    assert.equal(cancelled.searchParams.get("next"),provider==="google"?next:null);
    assert.equal((await providerGet(base+"/callback",query,browser)).headers.get("location"),"/login?oauth=failed");
  }
  assert.equal(fetch.mock.callCount(),2);
  const invalid=await handle(new Request(origin+"/api/v1/auth/otp/request",{
    method:"POST",headers:{origin,cookie:"qcw_provider=invalid"},body:JSON.stringify({email:"fixture@qcw.test"})
  }),"/auth/otp/request");
  assert.equal(invalid.status,400);
  assert(invalid.headers.getSetCookie().some(cookie=>cookie.startsWith("qcw_provider=;")&&cookie.includes("Max-Age=0")));
});

test("Postmark requires an accepted message response and never returns the real OTP in JSON",async t=>{
  setFixtureEnv(t,{QCW_DEMO:"0",EMAIL_PROVIDER:"postmark",POSTMARK_SERVER_TOKEN:"server-token-fixture",
    EMAIL_FROM:"sender@example.test",POSTMARK_MESSAGE_STREAM:"verification"});
  const email=randomUUID()+"@example.test";
  let code="",accepted=false;
  const fetch=t.mock.method(globalThis,"fetch",async (url:string,init:RequestInit)=>{
    assert.equal(url,"https://api.postmarkapp.com/email");
    assert.equal(new Headers(init.headers).get("X-Postmark-Server-Token"),"server-token-fixture");
    const payload=JSON.parse(init.body as string);
    assert.equal(payload.To,email);
    assert.equal(payload.MessageStream,"verification");
    code=payload.TextBody.match(/\d{6}/)[0];
    assert(payload.HtmlBody.includes("Your verification code"));
    assert(payload.HtmlBody.includes(">"+code+"</td>"));
    assert(payload.HtmlBody.includes("This code expires in 10 minutes."));
    assert(!payload.Subject.includes(code));
    return Response.json(accepted?{ErrorCode:0,MessageID:"fixture-message"}:{ErrorCode:10,Message:"fixture rejection"});
  });
  const c=new Client();
  await c.fetch("/auth/otp/request",{email},"POST",503);
  const record=(await pool.query("select consumed_at from verification_challenges where target_email=$1",[email])).rows[0];
  assert(record.consumed_at);
  accepted=true;
  const otp=await c.fetch("/auth/otp/request",{email},"POST",202);
  assert(!("demo_code" in otp));
  assert.equal((await c.fetch("/auth/otp/verify",{challenge_id:otp.challenge_id,code})).state,"onboarding");
  process.env.POSTMARK_SERVER_TOKEN="POSTMARK_API_TEST";
  await c.fetch("/auth/otp/request",{email},"POST",503);
  assert.equal(fetch.mock.callCount(),2);
});

test("Resend settings control real OTP and transaction delivery with authenticated, deduplicated callbacks",async t=>{
  const customer=await signCustomer(), admin=await staffLogin("admin"), receiver=await staffLogin("receiving");
  const key=randomBytes(32), token="re_"+randomUUID(), secret="whsec_"+key.toString("base64");
  setFixtureEnv(t,{
    QCW_DEMO:"0", EMAIL_PROVIDER:"resend", POSTMARK_SERVER_TOKEN:"unused-postmark-fixture",
    EMAIL_FROM:"fixture@example.test", POSTMARK_WEBHOOK_TOKEN:"postmark-hook-fixture",
  });
  const {deliverEmailOnce,queueNotificationEmail,consumeEmailWebhook}=await import("../packages/core/email");
  const api="/staff/admin/integrations/resend";
  const hub=()=>admin.fetch("/staff/admin/integrations?domain=email");
  const resend=async()=>(await hub()).providers.find((p:{provider_key:string})=>p.provider_key==="resend");
  assert.equal((await resend()).sending_active,false);
  assert.equal((await resend()).webhook_url,origin+"/api/v1/webhooks/email/resend");
  await receiver.fetch(api,{enabled:true},"POST",403);
  await admin.fetch(api,{enabled:true},"POST",409);
  const sender={from_email:"QC Warehouse <sender@example.test>"};
  await admin.fetch(api,{config:sender});
  await admin.fetch(api+"/secrets",{environment:"sandbox",secret_name:"api_key",secret_value:token},"POST",422);
  await admin.fetch(api+"/secrets",{environment:"live",secret_name:"api_key",secret_value:token});
  await admin.fetch(api+"/secrets",{environment:"live",secret_name:"webhook_secret",secret_value:secret});
  assert.equal((await admin.fetch(api+"/validate",{})).ok,true);
  const summary=JSON.stringify(await hub());
  assert(!summary.includes(token) && !summary.includes(secret));
  assert.equal((await admin.fetch("/auth/providers")).email,false);

  const email=randomUUID()+"@example.test";
  const recipient=(await pool.query("select normalized_email from user_emails where user_id=$1 and is_primary",
    [customer.registration.user_id])).rows[0].normalized_email;
  const notificationId=randomUUID(), messageId=randomUUID(), probeMessageId=randomUUID();
  let probeId="",deliveryId="",code="",rejectOtp=true;
  const hookPath="/webhooks/email/resend";
  function sendEvent(payload:object,{id=randomUUID(),age=0,tamper=false}={}) {
    const raw=JSON.stringify(payload), timestamp=String(Math.floor(Date.now()/1000)-age);
    const mac=createHmac("sha256",key).update([id,timestamp,raw].join(".")).digest("base64");
    return handle(new Request(origin+"/api/v1"+hookPath,{
      method:"POST", headers:{"svix-id":id,"svix-timestamp":timestamp,"svix-signature":"v1,"+mac},
      body:tamper ? raw+" " : raw,
    }),hookPath);
  }
  function event(type:string,to=recipient) {
    return {type,data:{email_id:messageId,to:[to],tags:{delivery_id:deliveryId},bounce:{type:"Permanent"}}};
  }
  const fetchMock=t.mock.method(globalThis,"fetch",async (url:string,init:RequestInit)=>{
    assert.equal(url,"https://api.resend.com/emails");
    const headers=new Headers(init.headers);
    assert.equal(headers.get("authorization"),"Bearer "+token);
    const body=JSON.parse(init.body as string);
    assert.equal(body.from,sender.from_email);
    if(body.to[0]==="delivered@resend.dev") {
      probeId=body.tags[0].value;
      assert.equal(body.tags[0].name,"connection_test");
      assert.equal(headers.get("idempotency-key"),probeId);
      return Response.json({id:probeMessageId});
    }
    if(body.to[0]===email) {
      assert.match(headers.get("idempotency-key")??"",/^otp-/);
      code=body.text.match(/\d{6}/)[0];
      assert(body.html.includes(">"+code+"</td>"));
      assert(body.html.includes("sign in to QC Warehouse"));
      assert(!body.subject.includes(code));
      return rejectOtp ? Response.json({name:"validation_error"},{status:403}) : Response.json({id:randomUUID()});
    }
    assert.deepEqual(body.to,[recipient]);
    assert.equal(headers.get("idempotency-key"),"notification-"+deliveryId);
    assert(body.tags.some((tag:{name:string;value:string})=>tag.name==="delivery_id"&&tag.value===deliveryId));
    await deliverEmailOnce();
    const id=randomUUID();
    assert.equal((await sendEvent(event("email.delivered"),{id})).status,200);
    assert.equal((await sendEvent(event("email.delivered"),{id})).status,200);
    assert.equal(await transaction(consumeEmailWebhook),true);
    assert.equal(await transaction(consumeEmailWebhook),false);
    return Response.json({id:messageId});
  });

  assert.equal((await admin.fetch(api+"/test",{})).ok,true);
  assert(!(await resend()).config.webhook_verified_at);
  const probe={type:"email.delivered",data:{email_id:probeMessageId,to:["delivered@resend.dev"],tags:{connection_test:probeId}}};
  assert.equal((await sendEvent(probe)).status,200);
  await transaction(consumeEmailWebhook);
  assert((await resend()).config.webhook_verified_at);
  await admin.fetch(api,{enabled:true,lifecycle_state:"enabled"});
  const otpClient=new Client();
  assert.equal((await otpClient.fetch("/auth/providers")).email,true);
  await otpClient.fetch("/auth/otp/request",{email},"POST",503);
  assert((await pool.query("select consumed_at from verification_challenges where target_email=$1",[email])).rows[0].consumed_at);
  rejectOtp=false;
  const otp=await otpClient.fetch("/auth/otp/request",{email},"POST",202);
  assert(!("demo_code" in otp));
  assert.equal((await otpClient.fetch("/auth/otp/verify",{challenge_id:otp.challenge_id,code})).state,"onboarding");

  await pool.query("insert into notifications(id,user_id,template,locale,payload,dedupe_key) values($1::uuid,$2,'ticket.reply','en','{}',$1::text)",[notificationId,customer.registration.user_id]);
  await transaction(db=>queueNotificationEmail(db,notificationId,customer.registration.user_id));
  deliveryId=(await pool.query("select id from email_deliveries where notification_id=$1",[notificationId])).rows[0].id;
  const delivery=async()=>(await pool.query("select provider,provider_message_id,state from email_deliveries where id=$1",[deliveryId])).rows[0];
  assert.equal(await deliverEmailOnce(),true);
  assert.deepEqual(await delivery(),{provider:"resend",provider_message_id:messageId,state:"delivered"});
  assert.equal(fetchMock.mock.callCount(),4);
  assert.equal((await sendEvent(event("email.complained"),{tamper:true})).status,401);
  assert.equal((await sendEvent(event("email.complained"),{age:301})).status,401);
  assert.equal((await sendEvent(event("email.complained",email))).status,200);
  await transaction(consumeEmailWebhook);
  assert.equal((await delivery()).state,"delivered");
  const postmarkPath="/webhooks/email/postmark";
  const oldWebhook=await handle(new Request(origin+"/api/v1"+postmarkPath,{
    method:"POST",headers:{"x-postmark-webhook-secret":"postmark-hook-fixture"},
    body:JSON.stringify({RecordType:"SpamComplaint",MessageID:messageId,Metadata:{delivery_id:deliveryId}}),
  }),postmarkPath);
  assert.equal(oldWebhook.status,200);
  await transaction(consumeEmailWebhook);
  assert.equal((await delivery()).state,"delivered");
  assert.equal((await sendEvent(event("email.delivery_delayed"))).status,200);
  await transaction(consumeEmailWebhook);
  assert.equal((await delivery()).state,"delivered");
  assert.equal((await sendEvent(event("email.bounced"))).status,200);
  await transaction(consumeEmailWebhook);
  assert.equal((await delivery()).state,"bounced");
  assert.equal((await customer.c.fetch("/me/email-delivery-status")).suppressed,true);

  await admin.fetch(api+"/secrets/revoke",{environment:"live",secret_name:"api_key"});
  assert(!(await resend()).config.webhook_verified_at);
  assert.equal((await otpClient.fetch("/auth/providers")).email,false);
  await otpClient.fetch("/auth/otp/request",{email},"POST",503);
  assert.equal(fetchMock.mock.callCount(),4);
  await admin.fetch(api,{enabled:false});
});

test("Stripe webhook verifies and deduplicates payments and only exposes receipts for owned applied charges",async t=>{
  const {c,terms}=await signCustomer();
  const {c:other}=await signCustomer();
  const {actor}=await c.fetch("/me");
  const offer=(await c.fetch("/catalog")).offers.find((o:{sku_code:string})=>o.sku_code==="apparel-inspection-1");
  const draft=await c.replayHistoricalOrder("/orders",{lines:[{category_id:offer.category_id,offer_id:offer.offer_id,quantity:1}]},"POST",201);
  const path="/orders/"+draft.id;
  const quote=await c.replayHistoricalOrder(path+"/quotes",{revision:draft.revision},"POST",201);
  const acknowledgements={scope_notice:true,samples_not_batch:true,seller_refund_is_mine:true,no_certification:true,restricted_items:true};
  const submission=await c.replayHistoricalOrder(path+"/submit",{revision:draft.revision,quote_id:quote.id,
    terms_version_ids:terms.map((x:{id:string})=>x.id),acknowledgements});
  const chargeId=submission.charge.charge_item_id;
  const chargePath="/charges/"+chargeId+"/checkout";
  const receiptPath="/charges/"+chargeId+"/receipt";
  assert.equal((await c.fetch(receiptPath,undefined,"GET",404)).error.code,"RECEIPT_NOT_AVAILABLE");
  await other.fetch(receiptPath,undefined,"GET",404);
  await (await staffLogin("reviewer")).fetch(receiptPath,undefined,"GET",403);
  const {attempt_id}=await c.fetch(chargePath,{quote_revision:quote.revision});
  setFixtureEnv(t,{QCW_DEMO:"0",STRIPE_SECRET_KEY:"sk_test_fixture",STRIPE_WEBHOOK_SECRET:"whsec_fixture"});
  const webhookPath="/webhooks/stripe";
  const eventId="evt_fixture_"+randomUUID();
  const event={id:eventId,object:"event",livemode:false,type:"checkout.session.completed",created:Math.floor(Date.now()/1000),
    data:{object:{id:"cs_test_"+randomUUID(),payment_status:"paid",amount_total:quote.amount_cents,currency:"usd",
      payment_intent:"pi_fixture_"+randomUUID(),metadata:{payment_id:attempt_id,charge_item_id:chargeId,org_id:actor.org}}}};
  function send(payload:object,valid=true) {
    const body=JSON.stringify(payload);
    const signature=Stripe.webhooks.generateTestHeaderString({payload:body,secret:valid?"whsec_fixture":"whsec_wrong"});
    return handle(new Request(origin+"/api/v1"+webhookPath,{method:"POST",headers:{"stripe-signature":signature},body}),webhookPath);
  }
  assert.equal((await send(event,false)).status,401);
  assert.equal((await send({...event,livemode:true})).status,400);
  assert.equal((await send({...event,id:eventId+"_other",type:"checkout.session.unsupported_fixture"})).status,200);
  assert.equal((await c.fetch(path)).state,"awaiting_payment");
  assert.equal((await send(event)).status,200);
  assert.equal((await send(event)).status,200);
  const order=await c.fetch(path);
  assert.equal(order.state,"awaiting_samples");
  assert.equal(order.items.length,1);
  const result=await pool.query("select id from payment_events where event_id=$1",[eventId]);
  assert.equal(result.rowCount,1);
  const intentId=event.data.object.payment_intent;
  const receiptUrl="https://pay.stripe.com/receipts/fixture";
  const intent={id:intentId,status:"succeeded",livemode:false,amount_received:quote.amount_cents,currency:"usd",
    metadata:event.data.object.metadata,latest_charge:{paid:true,livemode:false,amount:quote.amount_cents,currency:"usd",
      payment_intent:intentId,receipt_url:receiptUrl}};
  let providerPayload:unknown=intent;
  const stripeFetch=t.mock.method(globalThis,"fetch",async(url:string,options:RequestInit)=>{
    const requestUrl=new URL(url);
    assert.equal(requestUrl.origin,"https://api.stripe.com");
    assert.equal(requestUrl.pathname,"/v1/payment_intents/"+intentId);
    assert.equal(requestUrl.searchParams.get("expand[0]"),"latest_charge");
    assert.equal(options.method,"GET");
    return Response.json(providerPayload);
  });
  await other.fetch(receiptPath,undefined,"GET",404);
  assert.equal(stripeFetch.mock.callCount(),0);
  assert.deepEqual(await c.fetch(receiptPath),{receipt_url:receiptUrl});
  const desk=await c.fetch("/me/desk");
  assert.equal(desk.bills.find((row:{charge_item_id:string})=>row.charge_item_id===chargeId).receipt_available,true);
  assert(!JSON.stringify(desk).includes(receiptUrl));
  for(const payload of [{...intent,metadata:{...intent.metadata,org_id:randomUUID()}},
    {...intent,amount_received:intent.amount_received+1},
    {...intent,latest_charge:{...intent.latest_charge,receipt_url:"https://example.invalid/receipt"}}]) {
    providerPayload=payload;
    assert.equal((await c.fetch(receiptPath,undefined,"GET",503)).error.code,"RECEIPT_UNAVAILABLE");
  }
});

test("Kuaidi100 query stores English events and distinguishes provider rate limits from phone verification",async t=>{
  const {c,registration}=await signCustomer();
  async function fixtureTracking(date:string) {
    const tracking="SF"+randomUUID().slice(0,8).toUpperCase();
    const advice=await c.fetch("/me/parcels",{address_id:registration.warehouse_address.id,tracking_no:tracking,carrier_code:"sf"},"POST",201);
    const path="/me/parcels/"+advice.id+"/tracking";
    const id=(await c.fetch(path)).tracking_id;
    await pool.query("update tracking_records set next_query_at=$2 where id=$1",[id,date]);
    return {tracking,path,id};
  }
  const ok=await fixtureTracking("1999-12-31");
  const limited=await fixtureTracking("2000-01-01");
  const closedDuringQuery=await fixtureTracking("2000-01-02");
  setFixtureEnv(t,{QCW_DEMO:"0",KUAIDI100_KEY:"key-fixture",KUAIDI100_CUSTOMER:"customer-fixture",
    TRACKING_CALLBACK_BASE_URL:"https://callbacks.example.test"});
  const config=await (await staffLogin("admin")).fetch("/staff/admin/tracking/health");
  assert.equal(config.check,"local_configuration_only");
  assert.equal(config.queryConfigured,true);
  assert(!JSON.stringify(config).includes("key-fixture"));
  assert(!JSON.stringify(config).includes("customer-fixture"));
  await c.fetch("/staff/admin/tracking/health",undefined,"GET",403);
  const receiving=await staffLogin("receiving"),templateAdmin=await staffLogin("inspector");
  await receiving.fetch("/staff/tracking");
  await receiving.fetch("/staff/admin/tracking/health",undefined,"GET",403);
  await receiving.fetch("/staff/admin/desk",undefined,"GET",403);
  const templateDesk=await templateAdmin.fetch("/staff/admin/desk");
  assert(templateDesk.templates.length>0);
  for(const key of ["orders","tickets","payments","refunds","addresses","jobErrors"]) assert.deepEqual(templateDesk[key],[]);
  const fetch=t.mock.method(globalThis,"fetch",async (url:string,init:RequestInit)=>{
    assert.equal(url,"https://poll.kuaidi100.com/poll/query.do");
    const form=init.body as URLSearchParams;
    const param=form.get("param")!;
    const query=JSON.parse(param);
    assert([ok.tracking,limited.tracking,closedDuringQuery.tracking].includes(query.num));
    assert.equal(query.lang,"en");
    assert(query.phone);
    assert.equal(form.get("sign"),createHash("md5").update(param+"key-fixturecustomer-fixture").digest("hex").toUpperCase());
    if(query.num===closedDuringQuery.tracking) {
      await pool.query("update tracking_records set closed_at=now(),sync_state='superseded' where id=$1",[closedDuringQuery.id]);
    }
    if(query.num!==limited.tracking) return Response.json({status:"200",state:"3",com:"shunfeng",nu:query.num,
      data:[{context:"Delivered to receiving desk",ftime:"2026-11-04 15:03:00",status:"Delivered",statusCode:"301"}]});
    return Response.json({result:false,returnCode:"504",message:"Fixture rate limit"});
  });
  const requestKey=randomUUID();
  const manual=await c.fetch(ok.path+"/refresh",{},"POST",202,requestKey);
  assert.deepEqual(await c.fetch(ok.path+"/refresh",{},"POST",202,requestKey),manual);
  await c.fetch(ok.path+"/refresh",{},"POST",429);
  assert.equal(fetch.mock.callCount(),0);
  assert.equal(await syncTrackingOnce(),true);
  assert.equal(await syncTrackingOnce(),true);
  assert.equal(await syncTrackingOnce(),true);
  assert.equal(fetch.mock.callCount(),3);
  assert.equal((await pool.query("select count(*)::int n from tracking_query_attempts where tracking_norm=$1",[ok.tracking])).rows[0].n,1);
  const english=await c.fetch(ok.path);
  assert.equal(english.events[0].text,"Delivered to receiving desk");
  assert.equal(english.events[0].status_code,"301");
  assert.equal(english.warehouse_state,null);
  const snapshot=await c.fetch(limited.path);
  assert.equal(snapshot.sync_state,"delayed");
  assert.deepEqual(snapshot.allowed_actions,[]);
  assert(Date.parse(snapshot.next_allowed_at)>Date.now()+23*60*60*1000);
  const result=await pool.query("select outcome from tracking_query_attempts where tracking_norm=$1",[limited.tracking]);
  assert.equal(result.rows[0].outcome,"rate_limited");
  const discarded=await pool.query("select outcome from tracking_query_attempts where tracking_norm=$1",[closedDuringQuery.tracking]);
  assert.equal(discarded.rows[0].outcome,"superseded");
  assert.equal((await pool.query("select 1 from tracking_snapshots where tracker_id=$1",[closedDuringQuery.id])).rowCount,0);
});

test("parallel registration issues one profile, consent set and event even without a default warehouse",async()=>{
  const {rows:[address]}=await pool.query("update warehouse_addresses set is_default=false where is_default and active returning id");
  assert(address);
  try {
    const email=randomUUID()+"@qcw.test";
    const first=new Client(),second=new Client();
    const proof=await Promise.all([first.login(email),second.login(email)]);
    assert(proof.every(result=>result.state==="onboarding"));
    const {terms}=await first.fetch("/public/terms");
    const registrationPath="/auth/registration/complete";
    const consent={terms_version_ids:terms.filter((term:{kind:string})=>["terms","privacy"].includes(term.kind)).map((term:{id:string})=>term.id)};
    await new Client().fetch(registrationPath,consent,"POST",404);
    await first.fetch(registrationPath,{terms_version_ids:[randomUUID()]},"POST",409);
    const results=await Promise.all([first.fetch(registrationPath,consent),first.fetch(registrationPath,consent),second.fetch(registrationPath,consent)]);
    assert.deepEqual(results,[results[0],results[0],results[0]]);
    const profile=results[0];
    assert.equal(profile.warehouse_address_status,"pending");
    assert.equal(profile.warehouse_address,null);
    const {rows:[counts]}=await pool.query(`select
      (select count(*)::int from user_emails where normalized_email=$1) as emails,
      (select count(*)::int from memberships where user_id=$2) as memberships,
      (select count(*)::int from account_consents where user_id=$2) as consents,
      (select count(*)::int from outbox_events where type='account.registered' and payload->>'org_id'=$3) as events`,[email,profile.user_id,profile.org_id]);
    assert.deepEqual(counts,{emails:1,memberships:1,consents:2,events:1});
    for(let i=0;i<100;i++){if(!await workOnce())break;}
    const admin=await staffLogin("admin");
    assert.equal((await admin.fetch("/staff/admin/desk")).warehouseAddressAlert,true);
    assert.equal((await first.fetch("/me/receiving-address")).receiving_code,profile.receiving_code);
    const {rows:[identity]}=await pool.query("select subject,email_id from auth_identities where user_id=$1 and provider='email_otp'",[profile.user_id]);
    assert.equal(identity.subject,identity.email_id);
    assert.notEqual(identity.subject,email);
  } finally {
    await pool.query("update warehouse_addresses set is_default=true where id=$1",[address.id]);
  }
  assert.equal((await (await staffLogin("admin")).fetch("/staff/admin/desk")).warehouseAddressAlert,false);
});

test("another provider claiming a verified email does not attach or reuse its OTP proof",async()=>{
  const {email,registration}=await signCustomer();
  const stranger=new Client();
  const otp=await stranger.fetch("/auth/otp/request",{email},"POST",202);
  // Simulate the verified provider payload already bound to this OTP by the callback.
  await pool.query("update verification_challenges set verified_identity=$2 where id=$1",[
    otp.challenge_id,{provider:"microsoft",issuer:"https://fixture.example.test",subject:randomUUID(),email}
  ]);
  const body={challenge_id:otp.challenge_id,code:otp.demo_code};
  const rejected=await stranger.fetch("/auth/otp/verify",body,"POST",409);
  assert.equal(rejected.error.code,"IDENTITY_LINK_REQUIRED");
  await stranger.fetch("/auth/otp/verify",body,"POST",400);
  await stranger.fetch("/me",undefined,"GET",401);
  const {rowCount}=await pool.query("select 1 from auth_identities where user_id=$1 and provider='microsoft'",[registration.user_id]);
  assert.equal(rowCount,0);
});

test("an inbound waybill matches the intended carrier and does not leak another organization's parcel",async()=>{
  const first=await signCustomer(),second=await signCustomer();
  const staff=await staffLogin("receiving");
  const tracking="00"+randomUUID().slice(0,8).toUpperCase();
  const body={address_id:first.registration.warehouse_address.id,tracking_no:tracking};
  const one=await first.c.fetch("/me/parcels",{...body,carrier_code:"zto"},"POST",201);
  const two=await second.c.fetch("/me/parcels",{...body,carrier_code:"yto"},"POST",201);
  assert.notEqual(one.id,two.id);
  for(const client of [first.c,second.c]) {
    const conflict=await client.fetch("/me/parcels",body,"POST",409);
    assert.deepEqual(conflict.error,{code:"TRACKING_REVIEW_REQUIRED",message:"This tracking number requires staff verification."});
  }
  await second.c.fetch("/me/parcels",{...body,carrier_code:"zto"},"POST",409);
  await second.c.fetch("/me/parcels/"+one.id+"/tracking",undefined,"GET",404);
  const scan=await staff.fetch("/staff/intake/lookup",{tracking_no:tracking});
  assert.deepEqual(scan,{match_state:"ambiguous",order_ids:[],candidate_count:2});
  const offer=(await first.c.fetch("/catalog")).offers.find((o:{sku_code:string})=>o.sku_code==="apparel-inspection-1");
  const draft=await first.c.replayHistoricalOrder("/orders",{lines:[{category_id:offer.category_id,offer_id:offer.offer_id,quantity:1}]},"POST",201);
  const linked=await first.c.fetch("/me/parcels",{...body,carrier_code:"zto",order_ids:[draft.id]},"POST",201);
  assert.equal(linked.id,one.id);
  const exact=await staff.fetch("/staff/intake/lookup",{tracking_no:tracking,carrier_code:"zto"});
  assert.equal(exact.receiving_code,first.registration.receiving_code);
  assert.deepEqual(exact.order_ids,[draft.id]);
  const record=(await first.c.fetch("/me/parcels/"+one.id+"/tracking")).tracking_id;
  await assert.rejects(pool.query("update tracking_records set org_id=$2 where id=$1",[record,second.registration.org_id]),
    {code:"23503"});
  await assert.rejects(pool.query(`insert into tracking_records(org_id,direction,advice_id,carrier_code,tracking_norm,generation,transport_state,sync_state)
    values($1,'inbound',$2,'zto',$3,2,'unknown','pending')`,[first.registration.org_id,one.id,tracking+"ALT"]),{code:"23505"});
});

test("an unclaimed warehouse parcel has one tracker and cannot be exposed by preadvice alone",async()=>{
  const {c,registration}=await signCustomer(),staff=await staffLogin("receiving");
  const tracking="YTO"+randomUUID().slice(0,8).toUpperCase();
  const request={tracking_no:tracking,carrier_code:"yto",outer_media_ids:[await staff.photo("intake_outer")],condition_note:"No receiving code available."};
  const scans=await Promise.all([
    staff.fetch("/staff/intake/check-in",request,"POST",201),staff.fetch("/staff/intake/check-in",request,"POST",201)
  ]);
  assert.equal(scans[0].id,scans[1].id);
  const conflict=await c.fetch("/me/parcels",{address_id:registration.warehouse_address.id,tracking_no:tracking},"POST",409);
  assert.equal(conflict.error.code,"TRACKING_REVIEW_REQUIRED");
  const {rows:[tracker]}=await pool.query("select id,org_id,next_query_at from tracking_records where package_id=$1",[scans[0].id]);
  assert.equal(tracker.org_id,null);
  assert(tracker.next_query_at);
  await assert.rejects(pool.query("update tracking_records set org_id=$2 where id=$1",[tracker.id,registration.org_id]),
    {code:"23503"});
  assert.equal((await c.fetch("/me/desk")).advices.length,0);
});

test("parcel tabs filter the complete owned history before pagination",async()=>{
  const {c,registration}=await signCustomer(),other=(await signCustomer()).c;
  const staff=await staffLogin("receiving");
  const address_id=registration.warehouse_address.id;
  const tracking_no="ZT"+randomUUID().slice(0,8).toUpperCase();
  const oldest=await c.fetch("/me/parcels",{address_id,tracking_no,carrier_code:"zto"},"POST",201);
  await staff.fetch("/staff/intake/check-in",{advice_id:oldest.id,tracking_no,carrier_code:"zto",
    outer_media_ids:[await staff.photo("intake_outer")]},"POST",201);
  const {actor}=await c.fetch("/me");
  const prefix="IN"+randomUUID().slice(0,8).toUpperCase();
  await pool.query(`with entries as (
    insert into package_advices(user_id,org_id,address_id,address_snapshot)
      select $1,$2,id,to_jsonb(a) from warehouse_addresses a cross join generate_series(1,205) where a.id=$3
    returning id,org_id
  ) insert into tracking_records(org_id,direction,advice_id,tracking_norm,generation,transport_state,sync_state)
    select org_id,'inbound',id,$4||row_number() over(order by id),1,'delivered','needs_carrier' from entries`,[actor.id,actor.org,address_id,prefix]);
  const page1=await c.fetch("/me/parcels?tab=incoming"),page2=await c.fetch("/me/parcels?tab=incoming&page=2");
  assert.equal(page1.rows.length,20);
  assert.equal(page1.has_more,true);
  assert.equal(page2.rows.length,20);
  assert.equal(new Set([...page1.rows,...page2.rows].map(row=>row.id)).size,40);
  assert(page1.rows.every(row=>!("address_snapshot" in row)));
  assert(page1.rows.every(row=>row.warehouse_state===null&&row.transport_state==="delivered"));
  assert.deepEqual((await c.fetch("/me/parcels?tab=received")).rows.map(row=>row.id),[oldest.id]);
  assert.equal((await c.fetch("/me/parcels?tab=attention&page=11")).rows.length,5);
  assert.deepEqual((await other.fetch("/me/parcels?tab=received")).rows,[]);
  await staff.fetch("/me/parcels",undefined,"GET",403);
  await c.fetch("/me/parcels?tab=invalid",undefined,"GET",422);
});

test("a verified callback for a closed tracking instance cannot change its replacement or inventory",async()=>{
  const {c,registration}=await signCustomer();
  const tracking="YT"+randomUUID().slice(0,8).toUpperCase();
  const advice=await c.fetch("/me/parcels",{address_id:registration.warehouse_address.id,tracking_no:tracking,carrier_code:"yto"},"POST",201);
  const path="/me/parcels/"+advice.id+"/tracking";
  const old=(await c.fetch(path)).tracking_id;
  const token=randomBytes(32).toString("hex"),salt=randomBytes(32).toString("hex");
  const {rows:[subscription]}=await pool.query(`insert into tracking_subscriptions(tracker_id,provider,callback_token,salt_ciphertext,credential_version,status)
    values($1,'kuaidi100',$2,$3,'test','active') returning id`,[old,token,encryptSecret(salt)]);
  const {transaction}=await import("../packages/db");
  const replacement=await transaction(async db=>{
    await db.query("update tracking_records set closed_at=now(),sync_state='superseded' where id=$1",[old]);
    return (await db.query(`insert into tracking_records(org_id,direction,advice_id,carrier_code,tracking_norm,generation,supersedes_id,transport_state,sync_state)
      values($1,'inbound',$2,'yto',$3,2,$4,'unknown','pending') returning id`,[registration.org_id,advice.id,tracking+"NEW",old])).rows[0].id;
  });
  const callback="/webhooks/tracking/kuaidi100/"+token;
  const param=JSON.stringify({status:"abort",lastResult:{com:"yuantong",nu:tracking,state:"3",
    data:[{context:"旧单签收",ftime:"2026-11-04 12:00:00"}]}});
  const sign=createHash("md5").update(param+salt).digest("hex").toUpperCase();
  const response=await handle(new Request(origin+"/api/v1"+callback,{method:"POST",body:new URLSearchParams({sign,param})}),callback);
  assert.equal(response.status,200);
  for(let i=0;i<100;i++){if(!await workOnce())break;}
  const snapshot=await c.fetch(path);
  assert.equal(snapshot.tracking_id,replacement);
  assert.equal(snapshot.transport_state,"unknown");
  assert.equal(snapshot.sync_state,"pending");
  assert.equal(snapshot.warehouse_state,null);
  assert.equal((await pool.query("select 1 from tracking_snapshots where tracker_id=any($1::uuid[])",[[old,replacement]])).rowCount,0);
  assert.equal((await pool.query("select sync_state from tracking_records where id=$1",[old])).rows[0].sync_state,"superseded");
  assert((await pool.query("select processed_at from tracking_inbox where subscription_id=$1",[subscription.id])).rows[0].processed_at);
});

test("a paid scope revision and independently approved refund remain isolated and visible in billing",async()=>{
  const {c,terms}=await signCustomer(),another=(await signCustomer()).c;
  const offer=(await historicalTemplateRates(await c.fetch("/catalog"))).offers.find((o:{sku_code:string})=>o.sku_code==="apparel-inspection-1");
  const {draft,submitted,pay}=await createAndPay(c,[{category_id:offer.category_id,offer_id:offer.offer_id,quantity:3}],terms);
  const path="/orders/"+draft.id;
  const original=await c.fetch(path);
  const scopeBody={revision:original.revision,reason:"One seller item will not arrive.",positions:original.items.slice(0,2).map((p:{id:string})=>p.id)};
  const admin=await staffLogin("admin"),support=await staffLogin("reviewer");
  const proposed=await c.fetch(path+"/scope-revisions",scopeBody,"POST",201);
  assert.equal(proposed.adjustment_cents,-offer.rules.unit_cents);
  const preview=await c.fetch(path+"/scope-revisions");
  assert.equal(preview.positions.length,3);
  assert.equal(preview.proposals[0].state,"pending");
  assert.deepEqual(preview.proposals[0].proposed_positions,scopeBody.positions);
  await another.fetch(path+"/scope-revisions",undefined,"GET",404);
  await (await staffLogin("receiving")).fetch(path+"/scope-revisions",undefined,"GET",403);
  const staffProposal=await admin.fetch(path+"/scope-revisions",{...scopeBody,reason:"Alternative review for the same order."},"POST",201);
  assert.equal((await admin.fetch(path+"/scope-revisions")).order.public_no,draft.public_no);
  assert((await c.fetch("/actions")).rows.some((row:{id:string;kind:string})=>row.id===proposed.scope_revision_id&&row.kind==="scope"));
  assert(!(await another.fetch("/actions")).rows.some((row:{id:string})=>row.id===proposed.scope_revision_id));
  const scopePath="/scope-revisions/"+proposed.scope_revision_id+"/accept";
  await another.fetch(scopePath,{revision:proposed.revision},"POST",404);
  const key=randomUUID(),scopeAcceptance={revision:proposed.revision};
  await Promise.all([c.fetch(scopePath,scopeAcceptance,"POST",200,key),c.fetch(scopePath,scopeAcceptance,"POST",200,key)]);
  await c.fetch(scopePath,scopeAcceptance,"POST",409);
  assert.equal((await c.fetch(path)).items.length,2);
  const acceptedPreview=await c.fetch(path+"/scope-revisions");
  assert.equal(acceptedPreview.proposals.find((p:{id:string})=>p.id===proposed.scope_revision_id).state,"accepted");
  assert.equal(acceptedPreview.proposals.find((p:{id:string})=>p.id===staffProposal.scope_revision_id).state,"stale");
  assert(acceptedPreview.proposals.find((p:{id:string})=>p.id===proposed.scope_revision_id).refund_case.id);
  assert(!(await c.fetch("/actions")).rows.some((row:{kind:string})=>row.kind==="scope"));
  assert.equal((await pool.query("select price_cents from orders where id=$1",[draft.id])).rows[0].price_cents,3*offer.rules.unit_cents);
  const {rows:[ticket]}=await pool.query("select details from tickets where order_id=$1 and details->>'scope_revision_id'=$2",[draft.id,proposed.scope_revision_id]);
  assert.equal(ticket.details.amount_cents,offer.rules.unit_cents);

  const supportId=(await support.fetch("/me")).actor.id;
  await pool.query("insert into staff_roles(user_id,role) values($1,'support')",[supportId]);
  try {
    const refundBody={amount_cents:offer.rules.unit_cents,reason:"Approved scope adjustment."};
    const refundPath="/staff/orders/"+draft.id+"/refunds";
    const optionsPath="/staff/orders/by-number/"+draft.public_no+"/refund-options";
    const originalPayment=(await support.fetch(optionsPath)).rows[0];
    assert.equal(originalPayment.id,pay.attempt_id);
    assert.equal(originalPayment.refundable_cents,3*offer.rules.unit_cents);
    await c.fetch(optionsPath,undefined,"GET",403);
    await c.fetch(refundPath,{...refundBody,payment_id:pay.attempt_id},"POST",403);
    const refund=await support.fetch(refundPath,{...refundBody,payment_id:pay.attempt_id},"POST",201);
    const otherRefund=await admin.fetch("/staff/payments/"+pay.attempt_id+"/refunds",{amount_cents:1,reason:"Independent review required."},"POST",201);
    await admin.fetch("/staff/refunds/"+otherRefund.refund_id+"/approve",{revision:1},"POST",409);
    const approval="/staff/refunds/"+refund.refund_id+"/approve";
    const receiver=await staffLogin("receiving");
    await receiver.fetch(optionsPath,undefined,"GET",403);
    await receiver.fetch(approval,{revision:1},"POST",403);
    await receiver.fetch("/staff/admin/templates/"+randomUUID()+"/publish",{},"POST",403);
    await support.fetch(approval,{revision:1},"POST",403);
    await pool.query("update sessions set mfa_at=now()-interval '20 minutes' where token_hash=$1",[admin.sessionHash()]);
    const expired=await admin.fetch(approval,{revision:1},"POST",403);
    assert.equal(expired.error.code,"STAFF_REAUTH_REQUIRED");
    assert.equal((await admin.login("admin@qcw.test")).kind,"staff");
    await admin.fetch(approval,{revision:1},"POST",202);
    await admin.fetch(approval,{revision:1},"POST",409);
    const remaining=(await support.fetch(optionsPath)).rows[0].refundable_cents;
    assert.equal(remaining,2*offer.rules.unit_cents);
    await support.fetch(refundPath,{...refundBody,amount_cents:remaining+1,payment_id:pay.attempt_id},"POST",409);
    for(let i=0;i<100;i++){if(!await workOnce())break;}
    const bill=(await c.fetch("/me/billing")).charges.find((x:{charge_item_id:string})=>x.charge_item_id===submitted.charge.charge_item_id);
    assert.equal(bill.refunded_cents,offer.rules.unit_cents);
    assert.deepEqual(bill.order_ids,[draft.id]);
    assert.deepEqual((await another.fetch("/me/billing")).charges,[]);
    const competing=await Promise.all([1,2].map(i=>support.fetch(refundPath,{
      payment_id:pay.attempt_id,amount_cents:remaining,reason:"Competing balance fixture "+i,
    },"POST",201)));
    const approvals=await Promise.allSettled(competing.map(entry=>
      admin.fetch("/staff/refunds/"+entry.refund_id+"/approve",{revision:1},"POST",202)));
    assert.equal(approvals.filter(result=>result.status==="fulfilled").length,1);
    const rejected=approvals.find(result=>result.status==="rejected");
    assert.match(String(rejected?.reason),/REFUND_NOT_ALLOWED/);
    assert.equal((await support.fetch(optionsPath)).rows[0].refundable_cents,0);
  } finally {
    await pool.query("delete from staff_roles where user_id=$1 and role='support'",[supportId]);
  }
});

test("expired supplemental inspection payments renew the same scope and reconcile late funds once",async t=>{
  const {c,terms}=await signCustomer(),other=(await signCustomer()).c;
  const {actor}=await c.fetch("/me");
  const offer=(await c.fetch("/catalog")).offers.find(row=>row.sku_code==="apparel-inspection-1");
  const {draft,submitted}=await createAndPay(c,[{category_id:offer.category_id,offer_id:offer.offer_id,quantity:1}],terms);
  const path="/orders/"+draft.id;
  const orderScope=await c.fetch(path+"/scope-revisions");
  const scope=await c.fetch(path+"/scope-additions",{revision:orderScope.order.revision,reason:"Inspect one additional item.",
    positions:orderScope.positions.map(position=>position.id),additions:[{order_line_id:orderScope.positions[0].line_id,count:1}]},"POST",201);
  const quoteId=randomUUID(),chargeId=randomUUID(),attemptId=randomUUID(),remote="cs_test_"+randomUUID();
  // Recreate an already expired, accepted snapshot without editing a frozen quote.
  await pool.query(`with accepted as (
    update scope_revisions set accepted_at=now()-interval '1 hour',accepted_by=$2 where id=$1 returning *
  ), quoted as (
    insert into inspection_quotes(id,order_id,revision,line_snapshot,terms_snapshot,amount_cents,currency,expires_at,accepted_at)
    select $3,s.order_id,(select max(revision)+1 from inspection_quotes where order_id=s.order_id),o.submission_snapshot->'lines',
      jsonb_build_object('scope_revision_id',s.id,'order_revision',o.revision),s.adjustment_cents,'USD',now()-interval '30 minutes',s.accepted_at
    from accepted s join orders o on o.id=s.order_id returning *
  ) insert into charge_items(id,org_id,purpose,inspection_quote_id,scope_revision_id,amount_cents,currency,snapshot)
    select $4,$5,'inspection',id,$1,amount_cents,currency,jsonb_build_object('scope_revision_id',$1::uuid,'quote_revision',revision)
    from quoted`,[scope.scope_revision_id,actor.id,quoteId,chargeId,actor.org]);
  await pool.query(`insert into order_blocks(id,order_id,reason,object_key,opened_at)
    values($1,$2,'scope_payment_pending',$3,now())`,[randomUUID(),draft.id,scope.scope_revision_id]);
  await pool.query(`insert into payments(id,charge_item_id,provider,amount_cents,state,provider_ref,idempotency_key)
    values($1,$2,'stripe',$3,'requires_payment',$4,$5)`,[attemptId,chargeId,scope.adjustment_cents,remote,attemptId]);
  const renewPath="/scope-revisions/"+scope.scope_revision_id+"/renew-payment",renewBody={charge_item_id:chargeId};
  const readScope=async (id:string)=>(await c.fetch(path+"/scope-revisions")).proposals.find(row=>row.id===id);
  const getActions=async ()=>(await c.fetch("/actions")).rows.filter(row=>row.kind==="scope");
  assert.equal((await readScope(scope.scope_revision_id)).supplemental_charge.state,"processing");
  assert.deepEqual(await getActions(),[]);
  await c.fetch(renewPath,renewBody,"POST",409);
  await other.fetch(renewPath,renewBody,"POST",404);
  await (await staffLogin("admin")).fetch(renewPath,renewBody,"POST",403);

  setFixtureEnv(t,{STRIPE_SECRET_KEY:"sk_test_fixture",STRIPE_WEBHOOK_SECRET:"whsec_fixture",QCW_DEMO:"1"});
  async function webhook(type:string,paid:boolean) {
    const body=JSON.stringify({id:"evt_fixture_"+randomUUID(),object:"event",livemode:false,type,data:{object:{id:remote,
      amount_total:scope.adjustment_cents,currency:"usd",payment_status:paid?"paid":"unpaid",
      payment_intent:paid?"pi_fixture_"+randomUUID():null,metadata:{payment_id:attemptId,charge_item_id:chargeId,org_id:actor.org},
    }}});
    const signature=Stripe.webhooks.generateTestHeaderString({payload:body,secret:"whsec_fixture"});
    process.env.QCW_DEMO="0";
    try {
      for(let i=0;i<2;i++) {
        const response=await handle(new Request(origin+"/api/v1/webhooks/stripe",{method:"POST",body,
          headers:{"stripe-signature":signature}}),"/webhooks/stripe");
        assert.equal(response.status,200);
      }
    } finally {process.env.QCW_DEMO="1";}
  }
  await webhook("checkout.session.expired",false);
  const expired=await readScope(scope.scope_revision_id);
  assert.equal(expired.supplemental_charge.state,"expired");
  assert.equal((await c.fetch(path)).scope_payment.state,"expired");
  assert.equal((await c.fetch("/me/orders")).rows.find(row=>row.id===draft.id).scope_payment.id,scope.scope_revision_id);
  assert.deepEqual((await getActions()).map(row=>[row.id,row.state]),[[scope.scope_revision_id,"scope_payment_expired"]]);
  assert.equal((await c.fetch("/charges/"+chargeId+"/checkout",{quote_revision:expired.supplemental_charge.quote_revision},"POST",409)).error.code,"QUOTE_EXPIRED");
  const key=randomUUID();
  const renewals=await Promise.all([1,2].map(()=>c.fetch(renewPath,renewBody,"POST",200,key)));
  assert.deepEqual(renewals[0],renewals[1]);
  const newScope=await readScope(renewals[0].scope_revision_id);
  assert.equal(newScope.revision,expired.revision+1);
  assert.equal(newScope.adjustment_cents,expired.adjustment_cents);
  assert.deepEqual(newScope.proposed_positions,expired.proposed_positions);
  assert.deepEqual(newScope.proposed_additions,expired.proposed_additions);
  assert.equal((await readScope(expired.id)).supplemental_charge.state,"inactive");
  assert.equal(newScope.supplemental_charge.state,"open");
  await c.fetch(renewPath,renewBody,"POST",409);
  assert.equal((await c.fetch(path)).items.length,1);
  assert.deepEqual((await getActions()).map(row=>[row.id,row.state]),[[newScope.id,"scope_payment_due"]]);
  const newCharge=newScope.supplemental_charge;
  const payment=await c.fetch("/charges/"+newCharge.id+"/checkout",{quote_revision:newCharge.quote_revision});
  const confirmed=await c.fetch("/checkout/demo/"+payment.attempt_id,{});
  assert.equal(confirmed.scope_revision_id,newScope.id);
  await c.fetch("/checkout/demo/"+payment.attempt_id,{});
  await webhook("checkout.session.async_payment_succeeded",true);
  assert.equal((await c.fetch(path)).items.length,2);
  assert.equal((await c.fetch(path)).price_cents,submitted.charge.amount_cents+scope.adjustment_cents);
  assert.equal((await readScope(newScope.id)).supplemental_charge.state,"paid");
  assert.equal((await c.fetch(path)).scope_payment,null);
  assert.deepEqual(await getActions(),[]);
  assert.equal((await pool.query("select count(*)::int n from order_blocks where order_id=$1 and reason='scope_payment_pending' and resolved_at is null",[draft.id])).rows[0].n,0);
  assert.equal((await pool.query("select count(*)::int n from tickets where details->>'payment_id'=$1",[attemptId])).rows[0].n,1);
  const bills=(await c.fetch("/me/desk?include_items=0")).bills;
  assert(bills.some(row=>row.charge_item_id===chargeId&&row.state==="void"&&row.amount_cents===scope.adjustment_cents));
  assert(bills.some(row=>row.charge_item_id===newCharge.id&&row.scope_revision_id===newScope.id&&row.state==="paid"));
});

test("staff order filters preserve precise pagination, dates, email and test boundaries",async()=>{
  const {c,email}=await signCustomer(),admin=await staffLogin("admin"),receiver=await staffLogin("receiving");
  const offer=(await c.fetch("/catalog")).offers.find((row:{service:string})=>row.service==="inspection");
  const drafts=[];
  for(let i=0;i<3;i++)drafts.push(await c.replayHistoricalOrder("/orders",{
    lines:[{category_id:offer.category_id,offer_id:offer.offer_id,quantity:1}],
  },"POST",201));
  const ids=drafts.map(row=>row.id);
  await pool.query("update orders set created_at='2026-01-02T23:59:59.123456Z',is_test=false where id=any($1::uuid[])",[ids]);
  await pool.query("update orders set is_test=true where id=$1",[ids[0]]);
  const filter={query:email.toUpperCase(),state:"draft",from:"2026-01-02",to:"2026-01-02",test:"all",limit:"2"};
  const url=(params:Record<string,string>)=>"/staff/orders?"+new URLSearchParams(params);
  const first=await admin.fetch(url(filter));
  assert.equal(first.rows.length,2);
  assert(first.next_cursor);
  assert(!JSON.stringify(first.rows).includes(email));
  const second=await admin.fetch(url({...filter,cursor:first.next_cursor}));
  assert.equal(second.rows.length,1);
  assert.equal(second.next_cursor,null);
  assert.deepEqual([...first.rows,...second.rows].map(row=>row.id),ids.slice().sort().reverse());
  assert.equal((await admin.fetch(url({...filter,test:"test"}))).rows[0].id,ids[0]);
  assert.equal((await admin.fetch(url({...filter,test:"production"}))).rows.length,2);
  assert.deepEqual((await admin.fetch(url({...filter,to:"2026-01-01",from:"2026-01-01"}))).rows,[]);
  assert.deepEqual((await admin.fetch(url({...filter,query:email,state:"closed"}))).rows,[]);
  await c.fetch(url(filter),undefined,"GET",403);
  await receiver.fetch(url(filter),undefined,"GET",403);
  await admin.fetch(url({...filter,state:"invented"}),undefined,"GET",422);
  await admin.fetch(url({...filter,to:"2025-01-01"}),undefined,"GET",422);
  await admin.fetch(url({...filter,limit:"101"}),undefined,"GET",422);
  await admin.fetch(url({...filter,cursor:"garbage"}),undefined,"GET",422);
  const changed=await admin.fetch(url({...filter,test:"test",cursor:first.next_cursor}),undefined,"GET",422);
  assert.equal(changed.error.code,"INVALID_CURSOR");
});

test("location master reserves capacity across organizations and preserves movement history",async()=>{
  const admin=await staffLogin("admin"),staff=await staffLogin("receiving");
  const master="/staff/admin/storage/locations";
  const suffix=Number.parseInt(randomUUID().slice(0,7),16);
  const config={prefix:String.fromCharCode(65+suffix%26),zone:"post_inspection",rack:1+Math.floor(suffix/26)%99,
    level:1+Math.floor(suffix/2574)%99,start:1+Math.floor(suffix/254826)%99,end:1+Math.floor(suffix/254826)%99,capacity:1,notes:"Capacity test"};
  await staff.fetch(master,undefined,"GET",403);
  await staff.fetch(master,config,"POST",403);
  const added=await admin.fetch(master,config);
  const target=added.added[0];
  assert(target);
  assert.deepEqual(await admin.fetch(master,config),{added:[],skipped:[target.code]});
  const origin=(await staff.fetch("/staff/storage")).locations.find((loc:{code:string})=>loc.code==="R-01");
  assert(origin);
  const items=[];
  for(let i=0;i<2;i++) {
    const {c,registration}=await signCustomer();
    const tracking="ZT"+randomUUID().slice(0,8).toUpperCase();
    const advice=await c.fetch("/me/parcels",{tracking_no:tracking,carrier_code:"zto",address_id:registration.warehouse_address.id},"POST",201);
    const parcel=await staff.fetch("/staff/intake/check-in",{tracking_no:tracking,carrier_code:"zto",advice_id:advice.id,
      outer_media_ids:[await staff.photo("intake_outer")]},"POST",201);
    const itemCode=newSampleCode();
    const res=await staff.fetch("/staff/packages/"+parcel.id+"/items",{revision:parcel.revision,items:[{code:itemCode,location_id:origin.id}]},"POST",201);
    items.push({id:res.item_ids[0],code:itemCode,parcelId:parcel.id,parcelRevision:res.revision});
  }
  const move="/staff/storage/move";
  const attempts=await Promise.allSettled(items.map(item=>staff.fetch(move,{item_id:item.id,revision:1,location_id:target.id})));
  assert.equal(attempts.filter(result=>result.status==="fulfilled").length,1);
  const failed=attempts.find(result=>result.status==="rejected");
  assert.match(String(failed?.reason),/LOCATION_FULL/);
  const moved=items[attempts.findIndex(result=>result.status==="fulfilled")];
  const statePath=master+"/"+target.id+"/state";
  await admin.fetch(statePath,{active:false},"POST",409);
  const location=(await admin.fetch(master)).rows.find((row:{id:string})=>row.id===target.id);
  assert.equal(location.occupied,1);
  const event=(await staff.fetch("/staff/storage")).moves.find((row:{code:string})=>row.code===moved.code);
  assert.equal(event.origin,origin.code);
  assert.equal(event.destination,target.code);
  assert(event.operator);
  await staff.fetch(move,{item_id:moved.id,revision:2,location_id:origin.id});
  await admin.fetch(statePath,{active:false});
  const disabled=await staff.fetch("/staff/packages/"+moved.parcelId+"/items",{
    revision:moved.parcelRevision,items:[{code:newSampleCode(),location_id:target.id}],
  },"POST",409);
  assert.equal(disabled.error.code,"LOCATION_INACTIVE");
  await admin.fetch(statePath,{active:true});
});

test("public inquiries create support work without exposing guest or customer contact details",async()=>{
  const visitor=new Client(),otherVisitor=new Client(),receiver=await staffLogin("receiving"),admin=await staffLogin("admin");
  const {c}=await signCustomer();
  const categories=(await visitor.fetch("/public/inquiry-categories")).categories;
  const category=categories.find((row:{id:string;label:string})=>row.label==="Apparel");
  assert(category);
  const email="inquiry-"+randomUUID()+"@example.test";
  const payload={email,category_id:category.id,sample_count:24,description:"Inspect stitching across the full batch."};
  await visitor.fetch("/public/inquiries",{...payload,description:"x".repeat(1001)},"POST",422);
  await visitor.fetch("/public/inquiries",{...payload,sample_count:1.5},"POST",422);
  await visitor.fetch("/public/inquiries",{...payload,category_id:randomUUID()},"POST",422);
  const key=randomUUID();
  const result=await visitor.fetch("/public/inquiries",payload,"POST",201,key);
  assert.deepEqual(Object.keys(result),["public_no"]);
  assert.deepEqual(await otherVisitor.fetch("/public/inquiries",payload,"POST",201,key),result);
  const conflict=await visitor.fetch("/public/inquiries",{...payload,sample_count:25},"POST",409,key);
  assert.equal(conflict.error.code,"IDEMPOTENCY_CONFLICT");
  const queue=(await admin.fetch("/staff/tickets?state=open&reference="+result.public_no)).rows.filter((row:{public_no:string})=>row.public_no===result.public_no);
  assert.equal(queue.length,1);
  assert(!JSON.stringify(queue).includes(email));
  const path="/staff/tickets/"+queue[0].id;
  await visitor.fetch(path,undefined,"GET",401);
  await receiver.fetch(path,undefined,"GET",403);
  await c.fetch("/cases/"+queue[0].id,undefined,"GET",404);
  const guest=await admin.fetch(path);
  assert.equal(guest.inquiry.contact_email,email);
  assert.equal(guest.inquiry.category.en,category.label);
  assert.equal(guest.inquiry.sample_count,24);
  assert.equal(guest.inquiry.portal_reply,false);
  assert.equal(guest.events[0].body,payload.description);
  const failedReply=await admin.fetch(path+"/events",{kind:"reply",revision:guest.revision,body:"No portal recipient."},"POST",409);
  assert.equal(failedReply.error.code,"CASE_CONTACT_REQUIRED");
  const assigned=await admin.fetch(path+"/events",{kind:"claim",revision:guest.revision});
  await admin.fetch(path+"/events",{kind:"internal_note",revision:assigned.revision,body:"Contact follow-up recorded."});
  const pending=await Promise.all([2,3,4,5].map(sample_count=>otherVisitor.fetch("/public/inquiries",{...payload,sample_count},"POST",201)));
  assert.equal(new Set(pending.map(row=>row.public_no)).size,4);
  assert.equal((await new Client().fetch("/public/inquiries",payload,"POST",429)).error.code,"INQUIRY_RATE_LIMIT");
  await otherVisitor.fetch("/public/inquiries",{...payload,email:"other-"+email},"POST",201);
  assert.equal((await otherVisitor.fetch("/public/inquiries",{...payload,email:"another-"+email},"POST",429)).error.code,"INQUIRY_RATE_LIMIT");
  const customerEmail="customer-"+email;
  const signed=await c.fetch("/public/inquiries",{...payload,email:customerEmail},"POST",201);
  const ownCase=await c.fetch("/cases/"+signed.case_id);
  assert.equal(ownCase.public_no,signed.public_no);
  assert.equal(ownCase.inquiry,undefined);
  assert.equal((await admin.fetch("/staff/tickets/"+signed.case_id)).inquiry.portal_reply,true);
});

test("support and customer can finish a parcel case while private notes and photos stay isolated",async()=>{
  const {c,registration}=await signCustomer(),other=(await signCustomer()).c;
  const support=await staffLogin("reviewer"),admin=await staffLogin("admin"),receiver=await staffLogin("receiving");
  const staffId=(await support.fetch("/me")).actor.id;
  await pool.query("insert into staff_roles(user_id,role) values($1,'support')",[staffId]);
  try {
    const tracking_no="SF"+randomUUID().slice(0,8).toUpperCase();
    const parcel=await c.fetch("/me/parcels",{address_id:registration.warehouse_address.id,tracking_no,carrier_code:"sf"},"POST",201);
    await other.fetch("/me/cases",{subject:"Wrong tenant",message:"Attempt to link an unowned parcel",parcel_id:parcel.id},"POST",404);
    const attachment=await sharp({create:{width:40,height:40,channels:3,background:"#126a70"}}).png().toBuffer();
    const photo=new Blob([new Uint8Array(attachment)],{type:"image/png"});
    const opening=new FormData();
    opening.set("subject","Missing shipment detail");
    opening.set("message","Please check my shipping instruction.");
    opening.set("parcel_id",parcel.id);
    opening.set("photo",photo,"fixture.png");
    const openingKey=randomUUID();
    const created=await c.fetch("/me/cases",opening,"POST",200,openingKey);
    assert.deepEqual(await c.fetch("/me/cases",opening,"POST",200,openingKey),created);
    const customerPath="/cases/"+created.id,staffPath="/staff/tickets/"+created.id,events=staffPath+"/events";
    const opened=await c.fetch(customerPath);
    assert.deepEqual(opened.parcel,{id:parcel.id,tracking_norm:tracking_no});
    assert.deepEqual((await support.fetch(staffPath)).parcel,opened.parcel);
    const initialPhoto=opened.events[0].media_ids[0];
    assert((await support.fetch("/media/"+initialPhoto)).image.length>0);
    await other.fetch("/media/"+initialPhoto,undefined,"GET",404);
    await other.fetch(customerPath,undefined,"GET",404);
    await other.fetch(customerPath+"/messages",{revision:1,body:"Unauthorized reply."},"POST",404);
    await c.fetch(staffPath,undefined,"GET",403);
    await receiver.fetch(staffPath,undefined,"GET",403);
    const queued=(await support.fetch("/staff/tickets?state=open&reference="+created.public_no)).rows.find((row:{id:string})=>row.id===created.id);
    assert.equal(queued.public_no,created.public_no);
    const claimed=await support.fetch(events,{kind:"claim",revision:1});
    await admin.fetch(events,{kind:"claim",revision:claimed.revision},"POST",409);
    const note={kind:"internal_note",revision:claimed.revision,body:"Internal fixture: check carrier evidence."};
    const key=randomUUID();
    const [first,replay]=await Promise.all([support.fetch(events,note,"POST",200,key),support.fetch(events,note,"POST",200,key)]);
    assert.deepEqual(first,replay);
    await support.fetch(events,note,"POST",409);
    const response=await support.fetch(events,{kind:"reply",revision:first.revision,body:"Please confirm the return recipient.",
      reply_by:new Date(Date.now()+86400000).toISOString()});
    assert.equal(response.state,"waiting_customer");
    const detail=await c.fetch(customerPath);
    assert.equal(detail.events.length,2);
    assert(!JSON.stringify(detail).includes("Internal fixture"));
    assert(!(Object.hasOwn(detail,"assignee_id")));
    assert((await c.fetch("/actions")).rows.some((row:{id:string})=>row.id===created.id));
    const form=new FormData();
    form.set("revision",String(detail.revision));
    form.set("body","The seller gave me a new address.");
    form.set("photo",photo,"fixture.png");
    const replyKey=randomUUID();
    const replied=await c.fetch(customerPath+"/messages",form,"POST",200,replyKey);
    assert.deepEqual(await c.fetch(customerPath+"/messages",form,"POST",200,replyKey),replied);
    assert.equal(replied.state,"waiting_internal");
    assert(!(await c.fetch("/actions")).rows.some((row:{id:string})=>row.id===created.id));
    const solved=await support.fetch(events,{kind:"resolve",revision:replied.revision,body:"Resolved the inquiry with the customer."});
    assert.equal(solved.state,"resolved");
    await c.fetch(customerPath+"/messages",{revision:solved.revision,body:"Do not reopen via reply."},"POST",409);
    assert.equal((await support.fetch(staffPath)).events.filter((entry:{kind:string})=>entry.kind==="internal_note").length,2);
    assert.equal((await c.fetch(customerPath)).events.length,3);
    const attachmentId=(await c.fetch(customerPath)).events.at(-1).media_ids[0];
    assert((await c.fetch("/media/"+attachmentId)).image.length>0);
    assert((await support.fetch("/media/"+attachmentId)).image.length>0);
    await other.fetch("/media/"+attachmentId,undefined,"GET",404);
    await receiver.fetch("/media/"+attachmentId,undefined,"GET",404);
    for(let i=0;i<100;i++){if(!await workOnce())break;}
    const notice=await pool.query("select payload from notifications where template='ticket.reply' and payload->>'ticket_id'=$1",[created.id]);
    assert.equal(notice.rowCount,1);
    assert(!JSON.stringify(notice.rows).includes("Please confirm"));
    const updates=(await c.fetch("/me/desk")).notices.filter((n:{case_id:string})=>n.case_id===created.id);
    assert.equal(updates.length,1);
    assert.equal(updates[0].read_at,null);
    assert.equal(updates[0].template,"ticket.reply");
    assert.equal(updates[0].case_number,created.public_no);
    assert.deepEqual((await c.fetch("/me/desk?include_activity=0")).notices,[]);
    assert(!("payload" in updates[0]));
    assert(!(await other.fetch("/me/desk")).notices.some((n:{id:string})=>n.id===updates[0].id));
    const noticePath="/me/notifications/"+updates[0].id+"/read";
    await other.fetch(noticePath,{},"POST",404);
    await support.fetch(noticePath,{},"POST",403);
    const readKey=randomUUID();
    const [read,replayedRead]=await Promise.all([
      c.fetch(noticePath,{},"POST",200,readKey),c.fetch(noticePath,{},"POST",200,readKey),
    ]);
    assert.deepEqual(read,replayedRead);
    assert(read.read_at);
    assert.equal((await c.fetch(noticePath,{})).read_at,read.read_at);
    assert.equal((await c.fetch("/me/desk")).notices.find((n:{id:string})=>n.id===updates[0].id).read_at,read.read_at);
  } finally {
    await pool.query("delete from staff_roles where user_id=$1 and role='support'",[staffId]);
  }
});

test("support history reaches older cases and sorts only by customer-visible activity",async()=>{
  const {c}=await signCustomer(),other=(await signCustomer()).c;
  const admin=await staffLogin("admin"),{actor}=await c.fetch("/me");
  const offer=(await c.fetch("/catalog")).offers.find(row=>row.sku_code==="apparel-inspection-1");
  const order=await c.replayHistoricalOrder("/orders",{lines:[{category_id:offer.category_id,offer_id:offer.offer_id,quantity:1}]},"POST",201);
  const privateCase=await other.fetch("/me/cases",{subject:"Other customer case",message:"Other customer support message"});
  const oldId=randomUUID(),oldNumber="C-"+randomUUID().slice(0,8).toUpperCase();
  await pool.query(`insert into tickets(id,public_no,org_id,order_id,category,subject,created_at)
    values($1,$2,$3,$4,'payment_refund','Old customer case',now()-interval '1 year')`,[oldId,oldNumber,actor.org,order.id]);
  await pool.query(`insert into tickets(id,public_no,org_id,category,subject,created_at)
    select gen_random_uuid(),'C-'||upper(substr(gen_random_uuid()::text,1,12)),$1,'payment_refund',
      'Support history fixture '||n,now()-interval '1 day' from generate_series(1,100) n`,[actor.org]);
  const events=`/staff/tickets/${oldId}/events`;
  await admin.fetch(events,{kind:"internal_note",revision:1,body:"Private staff investigation"});
  const first=await c.fetch("/me/cases"),last=await c.fetch("/me/cases?page=6");
  assert.equal(first.rows.length,20);
  assert.equal(first.has_more,true);
  assert.deepEqual(last.rows.map(row=>row.id),[oldId]);
  assert.equal(last.has_more,false);
  assert.equal(new Set([first,...await Promise.all([2,3,4,5,6].map(page=>c.fetch("/me/cases?page="+page)))].flatMap(page=>page.rows.map(row=>row.id))).size,101);
  assert.deepEqual((await c.fetch("/me/cases?q="+order.public_no.toLowerCase())).rows.map(row=>row.id),[oldId]);
  assert.deepEqual((await c.fetch("/me/cases?q="+privateCase.public_no)).rows,[]);
  assert.deepEqual((await other.fetch("/me/cases?q="+oldNumber)).rows,[]);
  await admin.fetch("/me/cases",undefined,"GET",403);
  await c.fetch("/me/cases?page=0",undefined,"GET",422);
  await admin.fetch(events,{kind:"reply",revision:2,body:"Please confirm the invoice details.",reply_by:new Date(Date.now()+86400000).toISOString()});
  const active=await c.fetch("/me/cases?state=waiting_customer");
  assert.deepEqual(active.rows.map(row=>row.id),[oldId]);
  const caseAfterReply=(await c.fetch("/me/cases")).rows[0];
  assert.equal(caseAfterReply.id,oldId);
  assert(!JSON.stringify(caseAfterReply).includes("Private staff investigation"));
  assert.deepEqual((await c.fetch("/cases/"+oldId)).events.map(event=>event.body),["Please confirm the invoice details."]);
});

test("notification history paginates equal timestamps and keeps unread state and cursors private",async()=>{
  const {c,registration}=await signCustomer(),other=await signCustomer();
  const foreignCase=await other.c.fetch("/me/cases",{subject:"Private fixture",message:"Do not expose the case through notifications."});
  const {rows}=await pool.query(`insert into notifications(user_id,template,locale,payload,dedupe_key,created_at)
    select $1,'ticket.reply','en',$2,$3||i::text,'2026-01-02T23:59:59.123456Z' from generate_series(1,51) i
    returning id`,[registration.user_id,{ticket_id:foreignCase.id},"inbox-pagination:"+randomUUID()+":"]);
  const expected=rows.map(row=>row.id).sort().reverse();
  const list="/me/notifications?unread=1";
  const first=await c.fetch(list);
  assert.equal(first.rows.length,50);
  assert.equal(first.next_before,expected[49]);
  assert(first.rows.every((n:{case_id:string|null;case_number:string|null})=>n.case_id===null&&n.case_number===null));
  assert(!JSON.stringify(first).includes(foreignCase.id));
  const anchor=first.next_before;
  await other.c.fetch(list+"&before="+anchor,undefined,"GET",404);
  await c.fetch("/me/notifications/"+anchor+"/read",{});
  const older=await c.fetch(list+"&before="+anchor);
  assert.deepEqual(older.rows.map((n:{id:string})=>n.id),[expected[50]]);
  assert.equal(older.next_before,null);
  const unread=await c.fetch(list);
  assert(!unread.rows.some((n:{id:string})=>n.id===anchor));
  const all=await c.fetch("/me/notifications");
  assert(all.rows.find((n:{id:string})=>n.id===anchor).read_at);
  const oldReport=(await pool.query(`insert into notifications(user_id,template,locale,payload,dedupe_key,created_at)
    values($1,'report.published','en','{}',$2,'2026-01-01') returning id`,[registration.user_id,"inbox-report:"+randomUUID()])).rows[0];
  assert(!(await c.fetch("/me/notifications")).rows.some((n:{id:string})=>n.id===oldReport.id));
  assert.deepEqual((await c.fetch("/me/notifications?category=reports")).rows.map((n:{id:string})=>n.id),[oldReport.id]);
});

test("audit filters expose immutable records to administrators with explicit field projection",async()=>{
  const admin=await staffLogin("admin"),receiver=await staffLogin("receiving"),customer=(await signCustomer()).c;
  const actorId=(await admin.fetch("/me")).actor.id;
  const entityId=randomUUID();
  await pool.query(`insert into audit_events(at,actor_type,actor_id,action,entity_type,entity_id,before,after,ip,meta)
    select '2026-01-02T23:59:59Z','staff',$1,'audit_projection_fixture','orders',$2,$3,$4,'192.0.2.10',$5
    from generate_series(1,51)`,[actorId,entityId,{active:true,token_hash:"private-fixture"},{reason:"Fixture operation",active:false,nested:{token:"hidden"}},{request:"hidden"}]);
  const path="/staff/audit?"+new URLSearchParams({entity_type:"orders",entity_id:entityId,action:"audit_projection_fixture",
    actor_id:actorId,actor_type:"staff",from:"2026-01-02",to:"2026-01-02"});
  const first=await admin.fetch(path);
  assert.equal(first.rows.length,50);
  assert(first.next_before_id);
  const second=await admin.fetch(path+"&before_id="+first.next_before_id);
  assert.equal(second.rows.length,1);
  assert.equal(second.next_before_id,null);
  assert.equal(new Set([...first.rows,...second.rows].map(row=>row.id)).size,51);
  assert.deepEqual(first.rows[0].before,{active:true});
  assert.deepEqual(first.rows[0].after,{reason:"Fixture operation",active:false});
  assert.equal(first.rows[0].ip,undefined);
  assert.equal(first.rows[0].meta,undefined);
  await customer.fetch(path,undefined,"GET",403);
  await receiver.fetch(path,undefined,"GET",403);
  await admin.fetch(path,{},"POST",404);
  await admin.fetch("/staff/audit?before_id=9223372036854775808",undefined,"GET",422);
  await assert.rejects(pool.query("update audit_events set action='modified' where id=$1",[first.rows[0].id]),{code:"23514"});
});

test("OTP challenges enforce generation, browser binding, cross-resend failure budget, and concurrent single-use verification",async()=>{
  const browserA=new Client(),browserB=new Client();
  const email=randomUUID()+"@qcw.test";
  const first=await browserA.fetch("/auth/otp/request",{email},"POST",202);
  assert.equal(first.resend_after,60);
  const firstRow=(await pool.query("select generation,attempts,consumed_at from verification_challenges where id=$1",[first.challenge_id])).rows[0];
  assert.equal(firstRow.generation,1);
  await browserA.fetch("/auth/otp/verify",{challenge_id:first.challenge_id,code:"000000"},"POST",400);
  await browserA.fetch("/auth/otp/verify",{challenge_id:first.challenge_id,code:"999999"},"POST",400);

  const second=await browserA.fetch("/auth/otp/request",{email},"POST",202);
  const afterResend=(await pool.query("select consumed_at from verification_challenges where id=$1",[first.challenge_id])).rows[0];
  assert(afterResend.consumed_at,"Resending an OTP must invalidate the previous challenge.");
  await browserA.fetch("/auth/otp/verify",{challenge_id:first.challenge_id,code:first.demo_code},"POST",400);
  const secondRow=(await pool.query("select generation from verification_challenges where id=$1",[second.challenge_id])).rows[0];
  assert.equal(secondRow.generation,2);

  for(let i=0;i<3;i++) {
    await browserA.fetch("/auth/otp/verify",{challenge_id:second.challenge_id,code:"111111"},"POST",400);
  }
  const exhausted=(await pool.query("select consumed_at,attempts from verification_challenges where id=$1",[second.challenge_id])).rows[0];
  assert.equal(exhausted.attempts,3);
  assert(exhausted.consumed_at,"Reaching the 1-hour total failure budget across resends must consume the active challenge.");
  await browserA.fetch("/auth/otp/verify",{challenge_id:second.challenge_id,code:second.demo_code},"POST",400);
  await browserA.fetch("/auth/otp/request",{email},"POST",429);

  const email2=randomUUID()+"@qcw.test";
  const fresh=await browserA.fetch("/auth/otp/request",{email:email2},"POST",202);
  await browserB.fetch("/auth/otp/verify",{challenge_id:fresh.challenge_id,code:fresh.demo_code},"POST",400);
  const [attempt1,attempt2]=await Promise.all([
    handle(new Request(origin+"/api/v1/auth/otp/verify",{
      method:"POST",
      headers:{origin,"content-type":"application/json",cookie:"qcw_browser="+(browserA as unknown as {jar:Map<string,string>}).jar.get("qcw_browser")},
      body:JSON.stringify({challenge_id:fresh.challenge_id,code:fresh.demo_code}),
    }),"/auth/otp/verify"),
    handle(new Request(origin+"/api/v1/auth/otp/verify",{
      method:"POST",
      headers:{origin,"content-type":"application/json",cookie:"qcw_browser="+(browserA as unknown as {jar:Map<string,string>}).jar.get("qcw_browser")},
      body:JSON.stringify({challenge_id:fresh.challenge_id,code:fresh.demo_code}),
    }),"/auth/otp/verify"),
  ]);
  assert.deepEqual([attempt1.status,attempt2.status].sort((a,b)=>a-b),[200,400]);
});

test("Postmark transactional email delivery tracks timeouts, webhooks, out-of-order events, and suppression while keeping in-app notices active",async t=>{
  const custA=await signCustomer(),custB=await signCustomer();
  for(let i=0;i<100;i++){if(!await workOnce())break;}
  const admin=await staffLogin("admin"),receiver=await staffLogin("receiving");
  const adminId=(await admin.fetch("/me")).actor.id;
  await pool.query("insert into staff_roles(user_id,role) values($1,'support') on conflict do nothing",[adminId]);
  setFixtureEnv(t,{
    QCW_DEMO:"0",
    EMAIL_PROVIDER:"postmark",
    POSTMARK_SERVER_TOKEN:"postmark-live-fixture",
    EMAIL_FROM:"no-reply@qcwarehouse.test",
    POSTMARK_MESSAGE_STREAM:"outbound",
    POSTMARK_WEBHOOK_TOKEN:"webhook-secret-fixture",
  });
  let callIndex=0;
  const fetchMock=t.mock.method(globalThis,"fetch",async (url:string,init:RequestInit)=>{
    assert.equal(url,"https://api.postmarkapp.com/email");
    assert.equal(new Headers(init.headers).get("X-Postmark-Server-Token"),"postmark-live-fixture");
    callIndex++;
    if(callIndex===1) {
      throw new DOMException("The operation was aborted due to timeout","TimeoutError");
    }
    return Response.json({ErrorCode:0,MessageID:`pm-msg-${callIndex}`});
  });

  try {
    const ticketA=await custA.c.fetch("/me/cases",{subject:"Email delivery check",message:"Testing Postmark pipeline."});
    const claimedA=await admin.fetch(`/staff/tickets/${ticketA.id}/events`,{kind:"claim",revision:1});
    const repliedA=await admin.fetch(`/staff/tickets/${ticketA.id}/events`,{
      kind:"reply",revision:claimedA.revision,body:"First support update for email delivery.",
    });

    assert.equal(await workOnce(),true);
    assert.equal(await workOnce(),true);
    assert.equal(fetchMock.mock.callCount(),1);
    await workOnce();
    assert.equal(fetchMock.mock.callCount(),1);

    await custA.c.fetch("/staff/admin/email-deliveries",undefined,"GET",403);
    await receiver.fetch("/staff/admin/email-deliveries",undefined,"GET",403);
    const list1=await admin.fetch("/staff/admin/email-deliveries?state=unknown");
    assert.equal(list1.channel_alert.degraded,true);
    assert(list1.channel_alert.unknown_count>=1);
    const attempt1=list1.rows.find((r:{user_id:string})=>r.user_id===custA.registration.user_id);
    assert(attempt1);
    assert.equal(attempt1.state,"unknown");
    assert.equal(attempt1.error_code,"REQUEST_TIMEOUT");
    assert.equal(attempt1.can_retry,true);

    const retried=await admin.fetch(`/staff/admin/email-deliveries/${attempt1.id}/retry`,{
      attempt:1,reason:"Verified with Postmark that attempt 1 timed out before submission.",
    });
    assert.equal(retried.attempt,2);
    assert.equal(retried.state,"queued");

    assert.equal(await workOnce(),true);
    assert.equal(fetchMock.mock.callCount(),2);
    const attempt2=(await admin.fetch("/staff/admin/email-deliveries")).rows.find((r:{id:string})=>r.id===retried.id);
    assert.equal(attempt2.state,"submitted");
    assert.equal(attempt2.provider_message_id,"pm-msg-2");

    const webhookPath="/webhooks/email/postmark";
    function postWebhook(payload:object,secret="webhook-secret-fixture") {
      return handle(new Request(origin+"/api/v1"+webhookPath,{
        method:"POST",
        headers:{"content-type":"application/json","x-postmark-webhook-secret":secret},
        body:JSON.stringify(payload),
      }),webhookPath);
    }
    assert.equal((await postWebhook({RecordType:"Delivery",MessageID:"pm-msg-2"},"wrong-secret")).status,401);

    assert.equal((await postWebhook({
      RecordType:"Bounce",Type:"Transient",Inactive:false,MessageID:"pm-msg-2",ID:101,
    })).status,200);
    assert.equal(await workOnce(),true);
    assert.equal((await custA.c.fetch("/me/email-delivery-status")).delivery_state,"degraded");
    assert.equal((await custA.c.fetch("/me/email-delivery-status")).suppressed,false);

    assert.equal((await postWebhook({
      RecordType:"Delivery",MessageID:"pm-msg-2",DeliveredAt:"2026-11-06T12:00:00Z",
    })).status,200);
    assert.equal(await workOnce(),true);
    assert.equal((await custA.c.fetch("/me/email-delivery-status")).delivery_state,"deliverable");
    assert.equal((await admin.fetch("/staff/admin/email-deliveries")).rows.find((r:{id:string})=>r.id===retried.id).state,"delivered");

    assert.equal((await postWebhook({
      RecordType:"Bounce",Type:"HardBounce",Inactive:true,MessageID:"pm-msg-2",ID:102,
    })).status,200);
    assert.equal((await postWebhook({
      RecordType:"Bounce",Type:"HardBounce",Inactive:true,MessageID:"pm-msg-2",ID:102,
    })).status,200);
    assert.equal(await workOnce(),true);

    assert.equal((await postWebhook({
      RecordType:"Delivery",MessageID:"pm-msg-2",DeliveredAt:"2026-11-06T12:05:00Z",
    })).status,200);
    assert.equal(await workOnce(),true);
    assert.equal((await admin.fetch("/staff/admin/email-deliveries")).rows.find((r:{id:string})=>r.id===retried.id).state,"bounced");

    const statusA=await custA.c.fetch("/me/email-delivery-status");
    assert.equal(statusA.delivery_state,"bounced");
    assert.equal(statusA.suppressed,true);
    assert.equal(statusA.banner_message,"We couldn't deliver email to this address");
    assert.equal((await custA.c.fetch("/me/desk")).email_delivery.banner_message,"We couldn't deliver email to this address");
    assert((await custA.c.fetch("/actions")).rows.some((r:{kind:string;state:string})=>r.kind==="email"&&r.state==="bounced"));
    assert((await custA.c.fetch("/me/notifications")).rows.some((n:{template:string})=>n.template==="email.delivery_failed"));

    await admin.fetch(`/staff/admin/email-deliveries/${retried.id}/retry`,{
      attempt:2,reason:"Should not retry a bounced address.",
    },"POST",409);

    await admin.fetch(`/staff/tickets/${ticketA.id}/events`,{
      kind:"reply",revision:repliedA.revision,body:"Second support update while email is suppressed.",
    });
    for(let i=0;i<20;i++){if(!await workOnce())break;}
    assert.equal(fetchMock.mock.callCount(),2);
    const noticesA=await custA.c.fetch("/me/notifications");
    assert.equal(noticesA.rows.filter((n:{template:string})=>n.template==="ticket.reply").length,2);
    const suppressedRow=(await admin.fetch("/staff/admin/email-deliveries?state=bounced")).rows.find(
      (r:{user_id:string;error_code:string})=>r.user_id===custA.registration.user_id&&r.error_code==="ADDRESS_SUPPRESSED"
    );
    assert(suppressedRow);

    const ticketB=await custB.c.fetch("/me/cases",{subject:"Complaint check",message:"Testing spam complaint suppression."});
    const claimedB=await admin.fetch(`/staff/tickets/${ticketB.id}/events`,{kind:"claim",revision:1});
    await admin.fetch(`/staff/tickets/${ticketB.id}/events`,{
      kind:"reply",revision:claimedB.revision,body:"Support update for customer B.",
    });
    for(let i=0;i<20;i++){if(!await workOnce())break;}
    assert.equal(fetchMock.mock.callCount(),3);
    assert.equal((await postWebhook({
      RecordType:"SpamComplaint",MessageID:"pm-msg-3",ID:201,
    })).status,200);
    assert.equal(await workOnce(),true);
    const statusB=await custB.c.fetch("/me/email-delivery-status");
    assert.equal(statusB.delivery_state,"complained");
    assert.equal(statusB.suppressed,true);
    assert.equal(statusB.banner_message,"We couldn't deliver email to this address");
  } finally {
    await pool.query("delete from staff_roles where user_id=$1 and role='support'",[adminId]);
  }
});

test("customer 30-day sessions, staff 12-hour MFA sessions, and session-bound CSRF tokens enforce isolation and revocation",async()=>{
  const custA=await signCustomer(),custB=await signCustomer();
  const sessA=(await pool.query<{kind:string;days:number}>(
    "select kind,round(extract(epoch from (expires_at - created_at))/86400)::int as days from sessions where token_hash=$1",
    [custA.c.sessionHash()]
  )).rows[0];
  assert.equal(sessA.kind,"customer");
  assert.equal(sessA.days,30);

  const jarA=(custA.c as unknown as {jar:Map<string,string>}).jar;
  const jarB=(custB.c as unknown as {jar:Map<string,string>}).jar;
  const sessionSecretA=jarA.get("session")!;
  const csrfB=jarB.get("qcw_csrf")!;

  const missingCsrf=await handle(new Request(origin+"/api/v1/auth/logout",{
    method:"POST",headers:{origin,cookie:`session=${sessionSecretA}`},
  }),"/auth/logout");
  assert.equal(missingCsrf.status,403);
  assert.equal((await missingCsrf.json()).error.code,"CSRF_INVALID");

  const crossSessionCsrf=await handle(new Request(origin+"/api/v1/auth/logout",{
    method:"POST",headers:{origin,cookie:`session=${sessionSecretA}; qcw_csrf=${csrfB}`,"x-csrf-token":csrfB},
  }),"/auth/logout");
  assert.equal(crossSessionCsrf.status,403);
  assert.equal((await crossSessionCsrf.json()).error.code,"CSRF_INVALID");

  const badOrigin=await handle(new Request(origin+"/api/v1/auth/logout",{
    method:"POST",headers:{origin:"https://evil.example",cookie:`session=${sessionSecretA}`,"x-csrf-token":jarA.get("qcw_csrf")!},
  }),"/auth/logout");
  assert.equal(badOrigin.status,403);
  assert.equal((await badOrigin.json()).error.code,"ORIGIN_REJECTED");

  const staffId=randomUUID(),staffEmail=`mfa-${staffId}@qcw.test`;
  const totpSecretHex="3132333435363738393031323334353637383930";
  const password="StaffPassword!2026";
  await pool.query(
    "insert into users(id,display_name,locale,password_hash,mfa_secret_enc) values($1,'MFA Staff','zh-CN',$2,$3)",
    [staffId,passwordHash(password),encryptSecret(totpSecretHex).toString("base64url")]
  );
  await pool.query(
    "insert into user_emails(user_id,original_email,normalized_email,verified_at,is_primary,login_enabled) values($1,$2::text,($2::text)::citext,now(),true,true)",
    [staffId,staffEmail]
  );
  await pool.query("insert into staff_roles(user_id,role) values($1,'receiver')", [staffId]);

  const counter=Math.floor(Date.now()/30000);
  const bytes=Buffer.alloc(8);
  bytes.writeBigUInt64BE(BigInt(counter));
  const digest=createHmac("sha1",Buffer.from(totpSecretHex,"hex")).update(bytes).digest();
  const totp=String((digest.readUInt32BE(digest[19]&15)&0x7fffffff)%1000000).padStart(6,"0");

  const staffClient=new Client();
  await staffClient.fetch("/staff/auth/login",{email:staffEmail,password:"WrongPassword",otp:totp},"POST",401);
  const loginRes=await staffClient.fetch("/staff/auth/login",{email:staffEmail,password,otp:totp},"POST",200);
  assert.equal(loginRes.kind,"staff");

  const sessStaff=(await pool.query<{kind:string;hours:number;mfa_at:Date|null}>(
    "select kind,round(extract(epoch from (expires_at - created_at))/3600)::int as hours,mfa_at from sessions where token_hash=$1",
    [staffClient.sessionHash()]
  )).rows[0];
  assert.equal(sessStaff.kind,"staff");
  assert.equal(sessStaff.hours,12);
  assert(sessStaff.mfa_at);

  const replayClient=new Client();
  await replayClient.fetch("/staff/auth/login",{email:staffEmail,password,otp:totp},"POST",401);

  await staffClient.fetch("/auth/logout",{},"POST",200);
  await staffClient.fetch("/me",undefined,"GET",401);
});

test("catalog and order creation enforce joint category, capability, template, and demo eligibility guards",async t=>{
  const {c}=await signCustomer();
  const initial=(await c.fetch("/catalog")).offers as {offer_id:string;category_id:string;sku_code:string;category:{en:string}}[];
  const bags=initial.find(o=>o.category.en==="Bags")!;
  assert(bags);

  await pool.query("update categories set status='PAUSED' where id=$1",[bags.category_id]);
  try {
    assert(!(await c.fetch("/catalog")).offers.some((o:{offer_id:string})=>o.offer_id===bags.offer_id));
    await c.replayHistoricalOrder("/orders",{lines:[{category_id:bags.category_id,offer_id:bags.offer_id,quantity:1}]},"POST",409);
  } finally {
    await pool.query("update categories set status='ACTIVE' where id=$1",[bags.category_id]);
  }

  await pool.query("update capabilities set revoked_at=now() where code='demo-visual'");
  try {
    assert.equal((await c.fetch("/catalog")).offers.length,0);
    await c.replayHistoricalOrder("/orders",{lines:[{category_id:bags.category_id,offer_id:bags.offer_id,quantity:1}]},"POST",409);
  } finally {
    await pool.query("update capabilities set revoked_at=null where code='demo-visual'");
  }

  setFixtureEnv(t,{QCW_DEMO:"0"});
  assert.equal((await c.fetch("/catalog")).offers.length,0);
  assert.deepEqual((await c.fetch("/public/terms")).terms,[]);
  await c.fetch("/public/terms/privacy?version=demo-v1",undefined,"GET",404);
  const profile=await c.fetch("/me/receiving-address");
  assert.equal(profile.warehouse_address,null);
  assert(profile.receiving_code);
  const {rows:[demoAddress]}=await pool.query("select id from warehouse_addresses where is_default and active");
  await c.fetch("/me/parcels",{address_id:demoAddress.id,tracking_no:"ZT"+randomUUID().slice(0,8)},"POST",404);
  await c.replayHistoricalOrder("/orders",{lines:[{category_id:bags.category_id,offer_id:bags.offer_id,quantity:1}]},"POST",409);
});

test("controlled template admin, capability approval, category admission guard, and offer pricing versions enforce independent review and audit",async()=>{
  const templateAdmin=await staffLogin("inspector");
  const reviewer=await staffLogin("reviewer");
  const admin=await staffLogin("admin");
  const receiver=await staffLogin("receiving");

  const capCode="cap-"+randomUUID().slice(0,8);
  await receiver.fetch("/staff/admin/capabilities",{code:capCode,method:"Calibrated tape measure"},"POST",403);
  const createdCap=await admin.fetch("/staff/admin/capabilities",{code:capCode,method:"Calibrated tape measure"},"POST",200);
  assert.equal(createdCap.state,"pending_approval");

  const selfApprove=await admin.fetch(`/staff/admin/capabilities/${createdCap.id}/approve`,{},"POST",409);
  assert.equal(selfApprove.error.code,"SELF_REVIEW_FORBIDDEN");
  assert((await pool.query("select 1 from audit_events where action='rejected_self_review_forbidden' and after->>'code'='SELF_REVIEW_FORBIDDEN'")).rowCount!>=1);

  const approvedCap=await reviewer.fetch(`/staff/admin/capabilities/${createdCap.id}/approve`,{},"POST",200);
  assert.equal(approvedCap.state,"approved");

  const catSlug="cat-"+randomUUID().slice(0,8);
  const createdCat=await templateAdmin.fetch("/staff/admin/categories",{
    slug:catSlug,labels:{en:"Footwear","zh-CN":"鞋靴"},
  },"POST",200);
  assert.equal(createdCat.status,"PLANNED");

  const missingSop=await admin.fetch(`/staff/admin/categories/${createdCat.id}/status`,{
    status:"ACTIVE",admission_snapshot:{training_completed:true,equipment_verified:true},
  },"POST",422);
  assert.equal(missingSop.error.code,"CATEGORY_ADMISSION_INCOMPLETE");
  assert((await pool.query("select 1 from audit_events where action='rejected_category_admission_incomplete' and after->>'code'='CATEGORY_ADMISSION_INCOMPLETE'")).rowCount!>=1);

  const missingTpl=await admin.fetch(`/staff/admin/categories/${createdCat.id}/status`,{
    status:"ACTIVE",
    admission_snapshot:{sop_ref:"SOP-FW-01",training_completed:true,equipment_verified:true,pilot_evidence:"PILOT-FW-01"},
  },"POST",422);
  assert.equal(missingTpl.error.code,"CATEGORY_ADMISSION_INCOMPLETE");

  const serviceId=(await pool.query<{id:string}>("select id from service_types where code='inspection'")).rows[0].id;
  const tplDraft=await templateAdmin.fetch("/staff/admin/templates",{
    template_key:catSlug+"-inspection",
    category_id:createdCat.id,
    service_type_id:serviceId,
    capability_ids:[createdCap.id],
    content:{checks:[
      {key:"outsole",label:"Outsole condition",zh:"外底外观",type:"boolean",method:"Visual observation",required:true,evidence:true},
      {key:"insole_len",label:"Insole length",zh:"内长",type:"number",unit:"cm",method:"Calibrated tape measure",required:true,evidence:true},
    ]},
  },"POST",200);
  assert.equal(tplDraft.state,"IN_REVIEW");

  const unpublishedOffer=await admin.fetch("/staff/admin/offers",{
    sku_code:catSlug+"-inspect-1",
    category_id:createdCat.id,
    service_type_id:serviceId,
    template_version_id:tplDraft.id,
    title:{en:"Footwear inspection","zh-CN":"鞋靴逐件检查"},
    rules:{minimum:1,maximum:50,unit_cents:3200,business_days:3,demo:true},
  },"POST",409);
  assert.equal(unpublishedOffer.error.code,"TEMPLATE_NOT_PUBLISHED");

  const publishedTpl=await reviewer.fetch(`/staff/admin/templates/${tplDraft.id}/publish`,{},"POST",200);
  assert.equal(publishedTpl.state,"PUBLISHED");
  await assert.rejects(pool.query("update template_versions set content='{}' where id=$1",[tplDraft.id]),{code:"23514"});

  const activatedCat=await admin.fetch(`/staff/admin/categories/${createdCat.id}/status`,{
    status:"ACTIVE",
    admission_snapshot:{sop_ref:"SOP-FW-01",training_completed:true,equipment_verified:true,pilot_evidence:"PILOT-FW-01",demo:true},
  },"POST",200);
  assert.equal(activatedCat.status,"ACTIVE");

  const binding={
    sku_code:catSlug+"-inspect-1",category_id:createdCat.id,service_type_id:serviceId,template_version_id:tplDraft.id,
    title:{en:"Footwear inspection","zh-CN":"鞋靴逐件检查"},
  };
  const v1={minimum:1,maximum:50,unit_cents:3200,business_days:3,demo:true};
  const v2={minimum:1,maximum:50,unit_cents:3400,business_days:2,demo:true};
  const blockedOffer=await admin.fetch("/staff/admin/offers",{...binding,rules:v1},"POST",410);
  assert.equal(blockedOffer.error.code,"LEGACY_SKU_PRICING_RETIRED");
  const offer=await admin.fetch("/staff/admin/offers",binding,"POST",200);
  assert.equal(offer.version,1);
  assert.equal(offer.template_version_id,tplDraft.id);
  assert.equal(offer.price_version,null);
  const currentCatalog=await admin.fetch("/catalog");
  assert(currentCatalog.offers.some((row:any)=>row.offer_id===offer.id && !("rules" in row)));
  const blockedRate=await admin.fetch(`/staff/admin/skus/${catSlug}-inspect-1/prices`,{rules:v2},"POST",410);
  assert.equal(blockedRate.error.code,"LEGACY_SKU_PRICING_RETIRED");
  assert.equal((await pool.query("select 1 from sku_prices where offer_id=$1",[offer.id])).rowCount,0);
  // Preserve the old version lineage checks without using a commercial endpoint.
  assert.equal((await admin.seedArchivedTariff(binding.sku_code,v1)).version,1);
  const repriced=await admin.seedArchivedTariff(binding.sku_code,v2);
  assert.equal(repriced.version,2);

  const catalogOffers=(await historicalTemplateRates(await admin.fetch("/catalog"))).offers as {sku_code:string;rules:{unit_cents:number;business_days:number}}[];
  const liveOffer=catalogOffers.find(o=>o.sku_code===catSlug+"-inspect-1");
  assert(liveOffer);
  assert.equal(liveOffer.rules.unit_cents,3400);
  assert.equal(liveOffer.rules.business_days,2);
});

test("reference sample reservation, active comparison lock, outbound shipping conflict, release authorization, and expiry / category compatibility guards",async()=>{
  const {c,terms}=await signCustomer();
  const receiver=await staffLogin("receiving"),inspector=await staffLogin("inspector"),reviewer=await staffLogin("reviewer");
  const addr=(await c.fetch("/me/receiving-address")).warehouse_address.id;
  const loc=(await pool.query<{id:string}>("select id from storage_locations where code='S-01'")).rows[0].id;
  const termsId=terms.find((t:{kind:string})=>t.kind==="terms")!.id;
  const offers=(await c.fetch("/catalog")).offers as {offer_id:string;category_id:string;sku_code:string;service:string;content:{checks:{key:string;type:string;unit?:string;method:string;required:boolean}[]}}[];
  const apparelInspect=offers.find(o=>o.sku_code==="apparel-inspection-1")!;
  const apparelCompare=offers.find(o=>o.sku_code==="apparel-compare-2")!;
  const apparelRefMatch=offers.find(o=>o.sku_code==="apparel-reference_match-1")!;
  const bagsOffer=offers.find(o=>o.sku_code==="bags-shadow")!;

  async function receiveAndAssign(orderId:string) {
    const tracking="ZT"+randomUUID().slice(0,8).toUpperCase();
    const advice=await c.fetch("/me/parcels",{address_id:addr,carrier_code:"zto",tracking_no:tracking},"POST",201);
    const pkg=await receiver.fetch("/staff/intake/check-in",{tracking_no:tracking,advice_id:advice.id,carrier_code:"zto",outer_media_ids:[await receiver.photo("intake_outer")]},"POST",201);
    const items=await receiver.fetch("/staff/packages/"+pkg.id+"/items",{revision:pkg.revision,items:[{code:newSampleCode(),location_id:loc}]},"POST",201);
    const itemId=items.item_ids[0];
    const order=await c.fetch("/orders/"+orderId);
    const expected=order.items[0];
    await receiver.fetch("/staff/items/"+itemId+"/assign",{revision:1,order_line_id:expected.order_line_id,expected_item_id:expected.id,evidence_ids:[await receiver.photo("label_photo")]});
    return itemId;
  }

  async function finishTaskAndApprove(orderId:string,taskId:string,taskRevision:number) {
    const started=await inspector.fetch("/staff/inspection-tasks/"+taskId+"/start",{revision:taskRevision});
    const view=await inspector.fetch("/staff/inspection-tasks/"+taskId);
    await submitRequiredChecks(inspector,taskId,started.revision,view);
    const order=await c.fetch("/orders/"+orderId);
    const report=await inspector.fetch(`/staff/orders/${orderId}/report/submit`,{revision:order.revision,task_ids:[taskId]});
    await reviewCandidate(reviewer,`/staff/reports/${report.id}`,1);
    for(let i=0;i<20;i++){if(!await workOnce())break;}
  }

  const incompatibleCompare=await c.replayHistoricalOrder("/orders",{
    lines:[{
      category_id:apparelCompare.category_id,
      offer_id:apparelCompare.offer_id,
      quantity:2,
      items:[{category_id:apparelCompare.category_id},{category_id:bagsOffer.category_id}],
    }],
  },"POST",422);
  assert.equal(incompatibleCompare.error.code,"INCOMPATIBLE_SAMPLES");
  assert((await pool.query("select 1 from audit_events where action='rejected_incompatible_samples' and after->>'code'='INCOMPATIBLE_SAMPLES'")).rowCount!>=1);

  const {draft:seedOrder}=await createAndPay(c,[{category_id:apparelInspect.category_id,offer_id:apparelInspect.offer_id,quantity:1}],terms);
  const seedItemId=await receiveAndAssign(seedOrder.id);
  const {rows:[seedTask]}=await pool.query("select t.id,t.revision from inspection_tasks t join order_lines l on l.id=t.order_line_id where l.order_id=$1",[seedOrder.id]);
  await finishTaskAndApprove(seedOrder.id,seedTask.id,seedTask.revision);

  const reservedInstruction=await c.fetch(`/me/items/${seedItemId}/dispositions`,{
    action:"reserve_reference",terms_version_id:termsId,
  },"POST",201);
  assert.equal(reservedInstruction.state,"requested");

  const dupReserve=await c.fetch(`/me/items/${seedItemId}/dispositions`,{
    action:"reserve_reference",terms_version_id:termsId,
  },"POST",409);
  assert.equal(dupReserve.error.code,"REFERENCE_ALREADY_ACTIVE");

  // Warehouse executes Golden Sample safe storage task: scan item + seal + move into REF_SAFE (A-04-02-03)
  const storageDesk=await receiver.fetch("/staff/storage");
  const pendingRef=storageDesk.pending_reference_tasks.find((t:{item_id:string})=>t.item_id===seedItemId);
  assert(pendingRef);
  const refSafeLoc=storageDesk.locations.find((l:{zone:string})=>l.zone==="reference");
  assert(refSafeLoc);
  await receiver.fetch("/staff/storage/move",{
    item_id:seedItemId,
    revision:pendingRef.item_revision,
    location_id:refSafeLoc.id,
    scanned_item_code:pendingRef.item_code,
    scanned_location_code:refSafeLoc.code,
    seal_code:pendingRef.seal_code,
  });

  const refList=(await c.fetch("/me/reference-samples")).items as {reference_id:string;item_id:string;state:string;expires_at:string;code:string;category_id:string;in_use:boolean}[];
  assert.equal(refList.length,1);
  assert.equal(refList[0].item_id,seedItemId);
  assert.equal(refList[0].state,"active");
  assert.equal(refList[0].code,pendingRef.item_code);
  assert.equal(refList[0].category_id,apparelInspect.category_id);
  assert.equal(refList[0].in_use,false);
  const refId=refList[0].reference_id;

  const {draft:matchOrder}=await createAndPay(c,[{
    category_id:apparelRefMatch.category_id,
    offer_id:apparelRefMatch.offer_id,
    quantity:1,
    options:{reference_id:refId},
  }],terms);
  await receiveAndAssign(matchOrder.id);
  assert.equal((await c.fetch("/orders/"+matchOrder.id)).state,"queued");

  const deskDuringLock=await c.fetch("/me/desk");
  const lockedRef=deskDuringLock.references.find((r:{reference_id:string})=>r.reference_id===refId);
  assert.equal(lockedRef.in_use,true);
  assert.equal((await c.fetch("/me/reference-samples")).items.find((reference:{reference_id:string})=>reference.reference_id===refId).in_use,true);

  const shipWhileInUse=await c.fetch(`/me/items/${seedItemId}/dispositions`,{
    action:"to_domestic_address",
    terms_version_id:termsId,
    destination:{recipient:"Alice",phone:"13800138000",address:"No. 1 Test Road"},
  },"POST",409);
  assert.equal(shipWhileInUse.error.code,"ITEM_RESERVED");
  assert((await pool.query("select 1 from audit_events where action='reference_outbound_conflict' and entity_id=$1",[refId])).rowCount!>=1);
  assert((await c.fetch("/actions")).rows.some((r:{kind:string;state:string;id:string})=>r.kind==="reference"&&r.state==="reference_conflict"&&r.id===refId));

  const releaseWhileInUse=await c.fetch(`/me/reference-samples/${refId}/release`,{
    terms_version_id:termsId,reason:"Attempt release during active match",
  },"POST",409);
  assert.equal(releaseWhileInUse.error.code,"ITEM_RESERVED");

  const {rows:[matchTask]}=await pool.query("select t.id,t.revision from inspection_tasks t join order_lines l on l.id=t.order_line_id where l.order_id=$1",[matchOrder.id]);
  await finishTaskAndApprove(matchOrder.id,matchTask.id,matchTask.revision);

  assert.equal((await c.fetch("/orders/"+matchOrder.id)).state,"report_ready");
  assert(!(await c.fetch("/actions")).rows.some((r:{kind:string;id:string})=>r.kind==="reference"&&r.id===refId));
  assert.equal((await c.fetch("/me/desk")).references.find((r:{reference_id:string})=>r.reference_id===refId).in_use,false);

  const shipWithoutRelease=await c.fetch(`/me/items/${seedItemId}/dispositions`,{
    action:"to_domestic_address",
    terms_version_id:termsId,
    destination:{recipient:"Alice",phone:"13800138000",address:"No. 1 Test Road"},
  },"POST",409);
  assert.equal(shipWithoutRelease.error.code,"REFERENCE_RELEASE_REQUIRED");

  const released=await c.fetch(`/me/reference-samples/${refId}/release`,{
    terms_version_id:termsId,reason:"Release reference sample after comparison report",
  },"POST",200);
  assert.equal(released.state,"released");
  assert.equal((await c.fetch(`/orders/${matchOrder.id}/report`)).version,1);

  await c.fetch(`/me/items/${seedItemId}/dispositions`,{
    action:"reserve_reference",terms_version_id:termsId,
  },"POST",201);
  const refV2=(await c.fetch("/me/desk")).references.find((r:{revision:number})=>r.revision===2);
  assert(refV2);
  assert.equal(refV2.state,"pending_safe_storage");
  const renewTask=(await receiver.fetch("/staff/storage")).pending_reference_tasks.find((t:{item_id:string})=>t.item_id===seedItemId);
  await receiver.fetch("/staff/storage/move",{
    item_id:seedItemId,revision:renewTask.item_revision,location_id:renewTask.current_location_id,
    scanned_item_code:renewTask.item_code,scanned_location_code:renewTask.current_location_code,seal_code:renewTask.seal_code,
  });
  await pool.query("update reference_samples set expires_at=now()-interval '2 minutes' where id=$1",[refV2.reference_id]);
  assert((await c.fetch("/actions")).rows.some((r:{kind:string;state:string;id:string})=>r.kind==="reference"&&r.state==="reference_expired"&&r.id===refV2.reference_id));

  const expiredMatch=await c.replayHistoricalOrder("/orders",{
    lines:[{
      category_id:apparelRefMatch.category_id,
      offer_id:apparelRefMatch.offer_id,
      quantity:1,
      options:{reference_id:refV2.reference_id},
    }],
  },"POST",409);
  assert.equal(expiredMatch.error.code,"REFERENCE_UNAVAILABLE");
});

test("order drafts preserve per-item declarations, attachments, compare size mismatch confirmation, and template snapshots across edits",async()=>{
  const {c,terms,registration}=await signCustomer(),other=(await signCustomer()).c;
  const admin=await staffLogin("admin"),receiver=await staffLogin("receiving");
  const offers=(await c.fetch("/catalog")).offers as {offer_id:string;category_id:string;sku_code:string;template_version_id:string}[];
  const apparelInspect=offers.find(o=>o.sku_code==="apparel-inspection-1")!;
  const apparelCompare=offers.find(o=>o.sku_code==="apparel-compare-2")!;

  const imgBuf=await sharp({create:{width:80,height:80,channels:3,background:"#225588"}}).png().toBuffer();
  const form=new FormData();
  form.set("photo",new Blob([new Uint8Array(imgBuf)],{type:"image/png"}),"size-chart.png");
  form.set("kind","attachment");
  const uploaded=await c.fetch("/me/media",form,"POST",201);
  assert(uploaded.id);
  assert((await c.fetch("/media/"+uploaded.id)).image.length>0);
  await other.fetch("/media/"+uploaded.id,undefined,"GET",404);
  await admin.fetch("/media/"+uploaded.id,undefined,"GET",404);

  const unconfirmedCompare=await c.replayHistoricalOrder("/orders",{
    lines:[{
      category_id:apparelCompare.category_id,
      offer_id:apparelCompare.offer_id,
      quantity:2,
      items:[
        {sample_code:"Sample A",size_label:"M",color_declared:"Black"},
        {sample_code:"Sample B",size_label:"L",color_declared:"Black"},
      ],
    }],
  },"POST",422);
  assert.equal(unconfirmedCompare.error.code,"VALIDATION_FAILED");

  const confirmedCompare=await c.replayHistoricalOrder("/orders",{
    customer_notes:"Compare two supplier batches.",
    lines:[{
      category_id:apparelCompare.category_id,
      offer_id:apparelCompare.offer_id,
      quantity:2,
      options:{size_mismatch_confirmed:true},
      attributes:{attachment_ids:[uploaded.id]},
      items:[
        {sample_code:"Sample A",size_label:"M",color_declared:"Black",tolerances:{chest_mm:15},attachment_ids:[uploaded.id]},
        {sample_code:"Sample B",size_label:"L",color_declared:"Navy",tolerances:{chest_mm:20}},
      ],
    }],
  },"POST",201);
  assert((await admin.fetch("/media/"+uploaded.id)).image.length>0);
  const compareDetail=await c.fetch("/orders/"+confirmedCompare.id);
  assert.equal(compareDetail.customer_notes,"Compare two supplier batches.");
  assert.equal(compareDetail.lines.length,1);
  assert.equal(compareDetail.lines[0].draft_items.length,2);
  assert.equal(compareDetail.lines[0].draft_items[0].sample_code,"Sample A");
  assert.equal(compareDetail.lines[0].draft_items[1].size_label,"L");

  const patched=await c.replayHistoricalOrder("/orders/"+confirmedCompare.id,{
    revision:confirmedCompare.revision,
    lines:[{
      category_id:apparelInspect.category_id,
      offer_id:apparelInspect.offer_id,
      quantity:2,
      items:[
        {sample_code:"Hoodie-1",size_label:"XL",color_declared:"Grey",tolerances:{length_mm:10},attachment_ids:[uploaded.id]},
        {sample_code:"Hoodie-2",size_label:"XL",color_declared:"Grey"},
      ],
    }],
  },"PATCH",200);
  assert.equal(patched.revision,confirmedCompare.revision+1);

  const quote=await c.replayHistoricalOrder(`/orders/${confirmedCompare.id}/quotes`,{revision:patched.revision},"POST",201);
  const originalTemplateVersionId=quote.line_snapshot[0].template_version_id;
  const submitted=await c.replayHistoricalOrder(`/orders/${confirmedCompare.id}/submit`,{
    revision:patched.revision,
    quote_id:quote.id,
    terms_version_ids:terms.map(t=>t.id),
    acknowledgements:{scope_notice:true,samples_not_batch:true,seller_refund_is_mine:true,no_certification:true,restricted_items:true},
  });
  const checkout=await c.fetch(`/charges/${submitted.charge.charge_item_id}/checkout`,{quote_revision:quote.revision});
  await c.fetch(`/checkout/demo/${checkout.attempt_id}`,{});

  const {rows:[origTpl]}=await pool.query("select template_key,category_id,service_type_id,content,array(select capability_id from template_capabilities where template_version_id=id) capability_ids from template_versions where id=$1",[originalTemplateVersionId]);
  const templateAdmin=await staffLogin("inspector"),reviewer=await staffLogin("reviewer");
  const newDraftTpl=await templateAdmin.fetch("/staff/admin/templates",{
    template_key:origTpl.template_key,
    category_id:origTpl.category_id,
    service_type_id:origTpl.service_type_id,
    capability_ids:origTpl.capability_ids,
    content:origTpl.content,
  },"POST",200);
  await reviewer.fetch(`/staff/admin/templates/${newDraftTpl.id}/publish`,{},"POST",200);

  const desk=await receiver.fetch("/staff/desk");
  const loc=desk.locations.find((l:{code:string})=>l.code==="R-01").id;
  const tracking="ZT"+randomUUID().slice(0,8).toUpperCase();
  const advice=await c.fetch("/me/parcels",{address_id:registration.warehouse_address.id,carrier_code:"zto",tracking_no:tracking,order_ids:[confirmedCompare.id]},"POST",201);
  const pkg=await receiver.fetch("/staff/intake/check-in",{tracking_no:tracking,advice_id:advice.id,carrier_code:"zto",outer_media_ids:[await receiver.photo("intake_outer")]},"POST",201);
  const createdItems=await receiver.fetch(`/staff/packages/${pkg.id}/items`,{
    revision:pkg.revision,
    items:[{code:newSampleCode(),location_id:loc},{code:newSampleCode(),location_id:loc}],
  },"POST",201);
  await completeRecordedParcel(receiver,pkg.id,createdItems,2);
  const orderAfterPay=await c.fetch("/orders/"+confirmedCompare.id);
  assert.equal(orderAfterPay.items.length,2);
  assert.equal(orderAfterPay.items[0].declared_fields.sample_code,"Hoodie-1");
  for(let i=0;i<2;i++) {
    await receiver.fetch(`/staff/items/${createdItems.item_ids[i]}/assign`,{
      revision:1,
      order_line_id:orderAfterPay.items[i].order_line_id,
      expected_item_id:orderAfterPay.items[i].id,
      evidence_ids:[await receiver.photo("label_photo")],
    });
  }
  const {rows:tasks}=await pool.query(
    "select t.template_version_id from inspection_tasks t join order_lines l on l.id=t.order_line_id where l.order_id=$1",
    [confirmedCompare.id]
  );
  assert.equal(tasks.length,2);
  for(const t of tasks) {
    assert.equal(t.template_version_id,originalTemplateVersionId,"Task must use the template version snapshot from order submission (T43)");
    assert.notEqual(t.template_version_id,newDraftTpl.id);
  }
});

test("Stripe webhook signature/amount guards, order hold/resume during payment, late payment after cancellation, and warehouse address rotation preserve invariants",async t=>{
  const {c,terms,registration}=await signCustomer();
  const admin=await staffLogin("admin");
  const offers=(await c.fetch("/catalog")).offers as {offer_id:string;category_id:string;sku_code:string}[];
  const apparelInspect=offers.find(o=>o.sku_code==="apparel-inspection-1")!;
  const acknowledgements={scope_notice:true,samples_not_batch:true,seller_refund_is_mine:true,no_certification:true,restricted_items:true};

  async function submitNewOrder() {
    const draft=await c.replayHistoricalOrder("/orders",{lines:[{category_id:apparelInspect.category_id,offer_id:apparelInspect.offer_id,quantity:1}]},"POST",201);
    const quote=await c.replayHistoricalOrder(`/orders/${draft.id}/quotes`,{revision:draft.revision},"POST",201);
    const submitted=await c.replayHistoricalOrder(`/orders/${draft.id}/submit`,{
      revision:draft.revision,quote_id:quote.id,terms_version_ids:terms.map(x=>x.id),acknowledgements,
    });
    const checkout=await c.fetch(`/charges/${submitted.charge.charge_item_id}/checkout`,{quote_revision:quote.revision});
    return {draft,quote,submitted,checkout};
  }

  const mismatchOrder=await submitNewOrder();
  const webhookSecret="whsec_test_secret_fixture_1234567890";
  setFixtureEnv(t,{QCW_DEMO:"0",STRIPE_SECRET_KEY:"sk_test_fixture_123456",STRIPE_WEBHOOK_SECRET:webhookSecret});

  const badSigRes=await handle(new Request(origin+"/api/v1/webhooks/stripe",{
    method:"POST",
    headers:{"content-type":"application/json","stripe-signature":"t=1700000000,v1=deadbeef"},
    body:JSON.stringify({id:"evt_bad_sig",type:"checkout.session.completed"}),
  }),"/webhooks/stripe");
  assert.equal(badSigRes.status,401);
  assert.equal((await badSigRes.json()).error.code,"SIGNATURE_INVALID");
  assert((await pool.query("select 1 from audit_events where action='rejected_signature_invalid' and after->>'code'='SIGNATURE_INVALID'")).rowCount!>=1);

  const mismatchPayload=JSON.stringify({
    id:"evt_mismatch_"+randomUUID(),
    object:"event",
    api_version:"2024-06-20",
    created:Math.floor(Date.now()/1000),
    livemode:false,
    pending_webhooks:1,
    request:{id:null,idempotency_key:null},
    type:"checkout.session.completed",
    data:{
      object:{
        id:"cs_test_"+randomUUID(),
        object:"checkout.session",
        payment_status:"paid",
        amount_total:mismatchOrder.quote.amount_cents+500,
        currency:"usd",
        payment_intent:"pi_test_"+randomUUID(),
        metadata:{
          payment_id:mismatchOrder.checkout.attempt_id,
          charge_item_id:mismatchOrder.submitted.charge.charge_item_id,
          org_id:registration.org_id,
          purpose:"inspection",
          quote_revision:String(mismatchOrder.quote.revision),
        },
      },
    },
  });
  const mismatchSig=Stripe.webhooks.generateTestHeaderString({payload:mismatchPayload,secret:webhookSecret});
  const mismatchRes=await handle(new Request(origin+"/api/v1/webhooks/stripe",{
    method:"POST",
    headers:{"content-type":"application/json","stripe-signature":mismatchSig},
    body:mismatchPayload,
  }),"/webhooks/stripe");
  assert.equal(mismatchRes.status,409);
  assert.equal((await mismatchRes.json()).error.code,"PAYMENT_AMOUNT_MISMATCH");
  assert.equal((await c.fetch("/orders/"+mismatchOrder.draft.id)).state,"awaiting_payment");
  assert((await pool.query("select 1 from tickets where category='payment_refund' and details->>'payment_id'=$1",[mismatchOrder.checkout.attempt_id])).rowCount!>=1);

  const mismatchRetries=await Promise.all(Array.from({length:15},()=>handle(new Request(origin+"/api/v1/webhooks/stripe",{
    method:"POST",headers:{"content-type":"application/json","stripe-signature":mismatchSig},body:mismatchPayload,
  }),"/webhooks/stripe")));
  for(const retry of mismatchRetries) {
    assert.equal(retry.status,409);
    assert.equal((await retry.json()).error.code,"PAYMENT_AMOUNT_MISMATCH");
  }
  const mismatchTickets=(await pool.query<{id:string}>(
    "select id from tickets where category='payment_refund' and details->>'event_id'=$1",
    [JSON.parse(mismatchPayload).id])).rows;
  assert.equal(mismatchTickets.length,1,"A retried rejected callback must not create duplicate customer reconciliation cases.");
  assert.equal((await c.fetch("/orders/"+mismatchOrder.draft.id)).state,"awaiting_payment");
  assert.equal((await pool.query("select applied_payment_id from charge_items where id=$1",[mismatchOrder.submitted.charge.charge_item_id])).rows[0].applied_payment_id,null);
  assert.equal((await pool.query("select count(*)::int n from payment_events where provider='stripe' and event_id=$1 and processed_at is not null",[JSON.parse(mismatchPayload).id])).rows[0].n,1);
  assert.equal((await pool.query("select count(*)::int n from audit_events where action='payment_amount_mismatch' and after->>'event_id'=$1",[JSON.parse(mismatchPayload).id])).rows[0].n,1);
  const mismatchHistory=await c.fetch("/me/cases?q="+mismatchOrder.draft.public_no);
  assert.equal(mismatchHistory.rows.filter(row=>row.id===mismatchTickets[0].id).length,1);
  await c.fetch("/cases/"+mismatchTickets[0].id);

  process.env.QCW_DEMO="1";
  const foreignMismatchCustomer=await signCustomer();
  await foreignMismatchCustomer.c.fetch("/cases/"+mismatchTickets[0].id,undefined,"GET",404);
  assert.equal((await foreignMismatchCustomer.c.fetch("/me/cases")).rows.length,0);

  const holdOrder=await submitNewOrder();
  const held=await admin.fetch(`/staff/orders/${holdOrder.draft.id}/hold`,{
    revision:holdOrder.submitted.order.revision,
    reason:"Verify declared seller SKU before sample activation.",
  });
  assert.equal(held.state,"on_hold");
  assert.equal(held.held_from_state,"awaiting_payment");
  const heldView=await c.fetch("/orders/"+holdOrder.draft.id);
  assert.equal(heldView.state,"on_hold");
  assert.equal(heldView.hold_reason,"Verify declared seller SKU before sample activation.");

  await c.fetch(`/checkout/demo/${holdOrder.checkout.attempt_id}`,{});
  assert.equal((await c.fetch("/orders/"+holdOrder.draft.id)).state,"on_hold");
  assert.equal((await c.fetch("/orders/"+holdOrder.draft.id)).items.filter((x:{id:string|null})=>x.id!==null).length,0);

  const resumed=await admin.fetch(`/staff/orders/${holdOrder.draft.id}/resume`,{
    revision:held.revision,
    reason:"Seller SKU verified; resume order.",
  });
  assert.equal(resumed.state,"awaiting_samples");
  await c.fetch(`/checkout/demo/${holdOrder.checkout.attempt_id}`,{});
  const afterResume=await c.fetch("/orders/"+holdOrder.draft.id);
  assert.equal(afterResume.state,"awaiting_samples");
  assert.equal(afterResume.items.filter((x:{id:string|null})=>x.id!==null).length,1);

  const cancelOrder=await submitNewOrder();
  const cancelled=await c.fetch(`/orders/${cancelOrder.draft.id}/cancel`,{
    revision:cancelOrder.submitted.order.revision,
    reason:"Seller out of stock before shipment.",
  });
  assert.equal(cancelled.state,"cancelled");
  await c.fetch(`/checkout/demo/${cancelOrder.checkout.attempt_id}`,{});
  const afterLatePay=await c.fetch("/orders/"+cancelOrder.draft.id);
  assert.equal(afterLatePay.state,"cancelled");
  assert.equal(afterLatePay.items.filter((x:{id:string|null})=>x.id!==null).length,0);
  const {rows:lateTickets}=await pool.query(
    "select id,order_id from tickets where category='payment_refund' and details->>'payment_id'=$1",
    [cancelOrder.checkout.attempt_id]
  );
  assert.equal(lateTickets.length,1);
  assert.equal(lateTickets[0].order_id,cancelOrder.draft.id);

  const billingRes=await c.fetch("/me/billing");
  assert(billingRes.charges.some((ch:{charge_item_id:string;state:string})=>ch.charge_item_id===holdOrder.submitted.charge.charge_item_id&&ch.state==="paid"));

  const oldAddrId=registration.warehouse_address.id;
  const trackingBefore="ZT"+randomUUID().slice(0,8).toUpperCase();
  const adviceBefore=await c.fetch("/me/parcels",{
    address_id:oldAddrId,carrier_code:"zto",tracking_no:trackingBefore,order_ids:[holdOrder.draft.id],
  },"POST",201);
  const newAddr=await admin.fetch("/staff/admin/warehouse-addresses",{
    code:"SZ-WH-"+randomUUID().slice(0,6).toUpperCase(),
    contact_name:"QC Warehouse Receiving Desk B",
    contact_phone:"0755-88889999",
    address_zh:"广东省深圳市宝安区测试路88号B仓",
    address_en:"Warehouse B, 88 Test Rd, Baoan, Shenzhen",
    is_default:true,
  },"POST",200);
  try {
    const currentReceiving=await c.fetch("/me/receiving-address");
    assert.equal(currentReceiving.receiving_code,registration.receiving_code);
    assert.equal(currentReceiving.warehouse_address.id,newAddr.id);
    const trackingAfter="ZT"+randomUUID().slice(0,8).toUpperCase();
    const adviceAfter=await c.fetch("/me/parcels",{
      address_id:newAddr.id,carrier_code:"zto",tracking_no:trackingAfter,order_ids:[holdOrder.draft.id],
    },"POST",201);
    const deskAdvices=(await c.fetch("/me/desk")).advices as {id:string;address_snapshot:{id:string};order_numbers:string[]}[];
    const snapBefore=deskAdvices.find(a=>a.id===adviceBefore.id)!;
    const snapAfter=deskAdvices.find(a=>a.id===adviceAfter.id)!;
    assert.equal(snapBefore.address_snapshot.id,oldAddrId);
    assert.equal(snapAfter.address_snapshot.id,newAddr.id);
    assert(snapAfter.order_numbers.includes(holdOrder.draft.public_no));
  } finally {
    await pool.query("update warehouse_addresses set is_default=false,active=false where id=$1",[newAddr.id]);
    await pool.query("update warehouse_addresses set is_default=true,active=true where id=$1",[oldAddrId]);
  }
});

test("bilingual tracking freshness, out-of-order callbacks, manual translation review, manual refresh cooldown and waybill correction",async t=>{
  const {c,registration}=await signCustomer();
  const foreign=(await signCustomer()).c;
  const receiving=await staffLogin("receiving"),admin=await staffLogin("admin");
  const wrongWaybill="YTO"+randomUUID().slice(0,8).toUpperCase();
  const rightWaybill="ZTO"+randomUUID().slice(0,8).toUpperCase();
  const advice=await c.fetch("/me/parcels",{
    address_id:registration.warehouse_address.id,carrier_code:"yto",tracking_no:wrongWaybill,
  },"POST",201);
  const parcelPath="/me/parcels/"+advice.id;
  const verBefore=await c.fetch(parcelPath+"/tracking-verification");
  const corrected=await c.fetch(parcelPath+"/correct",{
    revision:verBefore.revision,carrier_code:"zto",tracking_no:rightWaybill,reason:"Seller sent updated ZTO waybill.",
  });
  assert.equal(corrected.tracking_no,rightWaybill);
  const trackerId=corrected.tracking_id;
  const {rows:trackers}=await pool.query(
    "select id,generation,sync_state,closed_at,tracking_norm from tracking_records where advice_id=$1 order by generation",
    [advice.id]
  );
  assert.equal(trackers.length,2);
  assert.equal(trackers[0].sync_state,"superseded");
  assert(trackers[0].closed_at);
  assert.equal(trackers[1].id,trackerId);
  assert.equal(trackers[1].generation,2);

  await c.fetch(parcelPath+"/tracking/refresh",{},"POST",503);
  setFixtureEnv(t,{QCW_DEMO:"0",KUAIDI100_KEY:"key-fixture",KUAIDI100_CUSTOMER:"customer-fixture"});
  assert((await c.fetch(parcelPath+"/tracking")).allowed_actions.includes("refresh_tracking"));
  const refreshed=await c.fetch(parcelPath+"/tracking/refresh",{},"POST",202);
  assert.equal(refreshed.queued,true);
  assert(refreshed.next_allowed_at);
  assert(Date.parse((await c.fetch(parcelPath+"/tracking")).next_allowed_at)>Date.now());
  assert((await pool.query("select next_query_at<=now() as due from tracking_records where id=$1",[trackerId])).rows[0].due);
  await foreign.fetch(parcelPath+"/tracking/refresh",{},"POST",404);
  const rateLimited=await c.fetch(parcelPath+"/tracking/refresh",{},"POST",429);
  assert.equal(rateLimited.error.code,"RATE_LIMITED");

  const token=randomBytes(32).toString("hex"),salt=randomBytes(32).toString("hex");
  await pool.query(`insert into tracking_subscriptions(tracker_id,provider,callback_token,salt_ciphertext,credential_version,status)
    values($1,'kuaidi100',$2,$3,'test','active')`,[trackerId,token,encryptSecret(salt)]);
  const callback="/webhooks/tracking/kuaidi100/"+token;
  async function pushCallback(payload:object) {
    const param=JSON.stringify(payload);
    const sign=createHash("md5").update(param+salt).digest("hex").toUpperCase();
    const res=await handle(new Request(origin+"/api/v1"+callback,{method:"POST",body:new URLSearchParams({sign,param})}),callback);
    assert.equal(res.status,200);
    for(let i=0;i<50;i++){if(!await workOnce())break;}
  }

  await pushCallback({
    status:"polling",
    lastResult:{
      com:"zhongtong",nu:rightWaybill,state:"3",
      data:[
        {context:"快件已签收，派件员电话 13812345678，取件码: A8-902",ftime:"2026-11-05 14:00:00",statusCode:"301"},
        {context:"快件已到达代收点柜机",ftime:"2026-11-05 14:00:00",statusCode:"302"},
      ],
    },
  });
  const {rows:eventsAfterDelivered}=await pool.query(
    "select id,text_zh,occurred_at from tracking_events where tracker_id=$1 order by occurred_at desc,text_zh asc",
    [trackerId]
  );
  assert.equal(eventsAfterDelivered.length,2);
  const enUpdating=await c.fetch(parcelPath+"/tracking?locale=en");
  assert.equal(enUpdating.transport_state,"delivered");
  assert.equal(enUpdating.warehouse_state,null);
  assert.equal(enUpdating.translation_status,"updating");

  await pushCallback({
    status:"polling",
    lastResult:{
      com:"zhongtong",nu:rightWaybill,state:"0",
      data:[{context:"快件在途中",ftime:"2026-11-05 10:00:00",statusCode:"001"}],
    },
  });
  assert.equal((await c.fetch(parcelPath+"/tracking?locale=en")).transport_state,"delivered");

  await pushCallback({
    status:"polling",
    lastResult:{
      com:"zhongtong",nu:rightWaybill,state:"6",
      data:[
        {context:"快件退回中",ftime:"2026-11-05 16:00:00",statusCode:"601"},
        {context:"快件已签收，派件员电话 13812345678，取件码: A8-902",ftime:"2026-11-05 14:00:00",statusCode:"301"},
      ],
    },
  });
  const afterReturn=await c.fetch(parcelPath+"/tracking?locale=en");
  assert.equal(afterReturn.transport_state,"returning");
  const {rows:returnAlerts}=await pool.query(
    "select kind,episode from tracking_alerts where tracker_id=$1 order by episode",
    [trackerId]
  );
  assert(returnAlerts.some(a=>a.kind==="returning"&&a.episode===1));

  await pushCallback({
    status:"abort",message:"3 days no update",
    lastResult:{
      com:"zhongtong",nu:rightWaybill,state:"6",
      data:[{context:"快件退回中",ftime:"2026-11-05 16:00:00",statusCode:"601"}],
    },
  });
  assert.equal((await c.fetch(parcelPath+"/tracking?locale=en")).sync_state,"stopped");
  const {rows:abortAlerts}=await pool.query(
    "select kind from tracking_alerts where tracker_id=$1 and kind='subscription_aborted'",
    [trackerId]
  );
  assert.equal(abortAlerts.length,1);

  const {rows:[latestEvent]}=await pool.query(
    "select id,text_zh from tracking_events where tracker_id=$1 order by occurred_at desc limit 1",
    [trackerId]
  );
  const sourceHash=createHash("sha256").update(latestEvent.text_zh).digest("hex");
  const draftTr=await receiving.fetch(`/staff/tracking/${trackerId}/translations`,{
    tracking_event_id:latestEvent.id,
    source_hash:sourceHash,
    text_en:"Parcel is returning to sender, courier phone 13900001111, pickup code: Z9-111",
  },"POST",201);
  await receiving.fetch(`/staff/tracking-translations/${draftTr.id}/approve`,{},"POST",403);
  await admin.fetch(`/staff/tracking-translations/${draftTr.id}/approve`,{},"POST",200);
  const enReviewed=await c.fetch(parcelPath+"/tracking?locale=en");
  assert.equal(enReviewed.translation_status,"ready");
  assert.equal(enReviewed.events[0].source,"manual_reviewed");
  assert(enReviewed.events[0].text.includes("[phone redacted]"));
  assert(enReviewed.events[0].text.includes("[pickup code redacted]"));
  assert(!enReviewed.events[0].text.includes("13900001111"));
  assert(!enReviewed.events[0].text.includes("Z9-111"));

  const outer=await receiving.photo("intake_outer");
  await receiving.fetch("/staff/intake/check-in",{
    tracking_no:rightWaybill,carrier_code:"zto",outer_media_ids:[outer],
  },"POST",201);
  const verAfterCheckin=await c.fetch(parcelPath+"/tracking-verification");
  await c.fetch(parcelPath+"/correct",{
    revision:verAfterCheckin.revision,carrier_code:"sf",tracking_no:"SF"+randomUUID().slice(0,8).toUpperCase(),reason:"Too late",
  },"POST",409);

  const {rows:[curTracker]}=await pool.query("select revision from tracking_records where id=$1",[trackerId]);
  const staffWaybill="SF"+randomUUID().slice(0,8).toUpperCase();
  const staffCorrected=await admin.fetch(`/staff/tracking/${trackerId}/correct`,{
    revision:curTracker.revision,carrier_code:"sf",tracking_no:staffWaybill,reason:"Verified physical SF label over ZTO sticker.",
  });
  assert.equal(staffCorrected.tracking_no,staffWaybill);
});

test("Microsoft linking confirms the current Google identity and signs in to the original account without email",async t=>{
  const {c,registration,email}=await signCustomer();
  const {c:another}=await signCustomer();
  const {attachExternalIdentity}=await import("../packages/core/auth");
  const googleIssuer="https://accounts.google.com";
  const microsoftOrigin="https://login.microsoftonline.com";
  const personalTenant="9188040d-6c67-4c5b-b112-36a304b66dad";
  const googleIdentity={provider:"google",issuer:googleIssuer,subject:"google-"+randomUUID(),email};
  await transaction(db=>attachExternalIdentity(db,registration.user_id,googleIdentity));

  const env={QCW_DEMO:"0",EMAIL_FROM:undefined,GOOGLE_CLIENT_ID:"google-fixture",
    GOOGLE_CLIENT_SECRET:"google-fixture-secret",MICROSOFT_CLIENT_ID:"microsoft-fixture",
    MICROSOFT_CLIENT_SECRET:"microsoft-fixture-secret"};
  for(const [key,value] of Object.entries(env)) {
    const previous=process.env[key];
    t.after(()=>{if(previous===undefined)delete process.env[key];else process.env[key]=previous;});
    if(value===undefined)delete process.env[key];else process.env[key]=value;
  }
  const {privateKey,publicKey}=generateKeyPairSync("rsa",{modulusLength:2048});
  const keys=[{...publicKey.export({format:"jwk"}),kid:"fixture-key",alg:"RS256",use:"sig"}];
  const tokens=new Map<string,string>();
  t.mock.method(globalThis,"fetch",async(input:RequestInfo|URL,init?:RequestInit)=>{
    const url=new URL(String(input));
    const google=url.origin===googleIssuer;
    assert(google||url.origin===microsoftOrigin,"External network is disabled in this fixture.");
    if(url.pathname.endsWith("/.well-known/openid-configuration")) return Response.json({
      issuer:google?googleIssuer:microsoftOrigin+"/"+personalTenant+"/v2.0",
      authorization_endpoint: url.origin+(google?"/o/oauth2/v2/auth":"/consumers/oauth2/v2.0/authorize"),
      token_endpoint:url.origin+"/token",jwks_uri:url.origin+"/keys",id_token_signing_alg_values_supported:["RS256"],
    });
    if(url.pathname==="/keys")return Response.json({keys});
    assert.equal(url.pathname,"/token");
    const code=new URLSearchParams(String(init?.body)).get("code");
    const id_token=tokens.get(code??"");
    assert(id_token);
    return Response.json({access_token:"fixture-access",token_type:"Bearer",id_token});
  });
  const grant=(url:URL,subject:string,overrides:Record<string,unknown>={})=>{
    const google=url.origin===googleIssuer;
    const now=Math.floor(Date.now()/1000);
    const encode=(data:object)=>Buffer.from(JSON.stringify(data)).toString("base64url");
    const jwt=[encode({alg:"RS256",kid:"fixture-key"}),encode({
      sub:subject,iat:now,exp:now+600,nonce:url.searchParams.get("nonce"),email,
      iss:google?googleIssuer:microsoftOrigin+"/"+personalTenant+"/v2.0",
      aud:google?"google-fixture":"microsoft-fixture",...(google?{email_verified:true}:{tid:personalTenant}),...overrides,
    })].join(".");
    const code=randomUUID();
    tokens.set(code,jwt+"."+sign("sha256",Buffer.from(jwt),privateKey).toString("base64url"));
    return "/auth/"+(google?"google":"microsoft")+"/callback?"+new URLSearchParams({code,state:url.searchParams.get("state")!});
  };
  const start=async()=>new URL((await c.fetch("/me/identities/microsoft/link",{})).authorization_url);
  assert.equal((await c.fetch("/auth/providers")).email,false);
  await another.fetch("/me/identities/microsoft/link",{},"POST",403);
  const wrong=await start();
  assert.equal(wrong.origin,googleIssuer);
  assert.equal(wrong.searchParams.get("prompt"),"select_account");
  const rejected=await c.fetch(grant(wrong,"unlinked-google-subject"),undefined,"GET",303);
  assert.equal(rejected.location,"/account/security?oauth=link_wrong_account");
  const badNonce=await start();
  assert.equal((await c.fetch(grant(badNonce,googleIdentity.subject,{nonce:"incorrect"}),undefined,"GET",303)).location,
    "/account/security?oauth=link_failed");

  const confirmation=grant(await start(),googleIdentity.subject);
  await another.fetch(confirmation,undefined,"GET",303);
  const next=await c.fetch(confirmation,undefined,"GET",303);
  assert.equal(new URL(next.location).origin,microsoftOrigin);
  assert.equal((await c.fetch("/me/identities")).reauthenticated,false);

  const msSubject="microsoft-"+randomUUID();
  const msEmail="microsoft-"+randomUUID()+"@qcw.test";
  const targetCallback=grant(new URL(next.location),msSubject,{email:undefined,preferred_username:msEmail});
  assert.equal((await c.fetch(targetCallback,undefined,"GET",303)).location,"/account/security?linked=microsoft");
  const methods=await c.fetch("/me/identities");
  const microsoft=methods.identities.find((i:{provider:string})=>i.provider==="microsoft");
  assert.equal(microsoft.provider_email,msEmail);
  assert.equal(methods.identities.find((i:{provider:string})=>i.provider==="google").provider_email,email);
  assert.equal(methods.emails.length,1);
  assert.equal(methods.emails[0].original_email,email);
  assert.match((await c.fetch(targetCallback,undefined,"GET",303)).location,/oauth=failed/);

  // Existing links without a saved display email can refresh the same identity.
  await pool.query("update auth_identities set provider_email=null where id=$1",[microsoft.id]);
  const refreshPath="/me/identities/"+microsoft.id+"/refresh-account";
  await another.fetch(refreshPath,{},"POST",404);
  const refresh=async()=>new URL((await c.fetch(refreshPath,{})).authorization_url);
  assert.equal((await c.fetch(grant(await refresh(),"wrong-microsoft"),undefined,"GET",303)).location,
    "/account/security?oauth=link_wrong_account");
  const validRefresh=grant(await refresh(),msSubject,{email:msEmail});
  assert.equal((await c.fetch(validRefresh,undefined,"GET",303)).location,"/account/security?oauth=account_refreshed");
  const refreshed=await c.fetch("/me/identities");
  assert.equal(refreshed.identities.find((i:{id:string})=>i.id===microsoft.id).provider_email,msEmail);
  assert.equal(refreshed.reauthenticated,false);
  assert.equal(refreshed.emails.length,1);

  const relogin=new Client();
  const login=(await relogin.fetch("/auth/microsoft/start",undefined,"GET",303)).location;
  const updatedEmail="new-"+msEmail;
  assert.equal((await relogin.fetch(grant(new URL(login),msSubject,{email:updatedEmail}),undefined,"GET",303)).location,"/account");
  assert.equal((await relogin.fetch("/me/receiving-address")).receiving_code,registration.receiving_code);
  assert.equal((await relogin.fetch("/me/identities")).identities.find((i:{id:string})=>i.id===microsoft.id).provider_email,updatedEmail);
});

test("verified backup email signs in to the original account and can replace an inaccessible primary email",async()=>{
  const {c,registration,email}=await signCustomer();
  const {c:other,email:otherEmail}=await signCustomer();
  const backup="backup-"+randomUUID()+"@qcw.test";
  const replacement="backup-"+randomUUID()+"@qcw.test";
  const reauth=async(client:Client,emailId?:string)=>{
    const proof=await client.fetch("/auth/reauth/start",{email_id:emailId},"POST",202);
    await client.fetch("/auth/reauth/verify",{challenge_id:proof.challenge_id,code:proof.demo_code});
  };
  await c.fetch("/me/backup-email/request",{email:backup},"POST",403);
  await reauth(c);
  await reauth(other);
  await c.fetch("/me/backup-email/request",{email},"POST",409);
  await c.fetch("/me/backup-email/request",{email:otherEmail},"POST",409);
  const proof=await c.fetch("/me/backup-email/request",{email:backup},"POST",202);
  const input={challenge_id:proof.challenge_id,code:proof.demo_code};
  const wrongCode=proof.demo_code==="000000"?"000001":"000000";
  await c.fetch("/me/backup-email/confirm",{...input,code:wrongCode},"POST",400);
  assert.equal((await pool.query("select attempts from verification_challenges where id=$1",[proof.challenge_id])).rows[0].attempts,1);
  await other.fetch("/me/backup-email/confirm",input,"POST",400);
  await c.fetch("/auth/otp/verify",input,"POST",400);
  const otherProof=await other.fetch("/me/backup-email/request",{email:backup},"POST",202);
  const key=randomUUID();
  assert.equal((await c.fetch("/me/backup-email/confirm",input,"POST",200,key)).backup_email,backup);
  await c.fetch("/me/backup-email/confirm",input,"POST",200,key);
  await c.fetch("/me/backup-email/confirm",input,"POST",400);
  await other.fetch("/me/backup-email/confirm",{challenge_id:otherProof.challenge_id,code:otherProof.demo_code},"POST",409);

  const backupDevice=new Client();
  assert.equal((await backupDevice.login(backup.toUpperCase())).state,"signed_in");
  assert.equal((await backupDevice.fetch("/me/receiving-address")).receiving_code,registration.receiving_code);
  const linked=await backupDevice.fetch("/me/identities");
  const backupId=linked.emails.find((row:{original_email:string})=>row.original_email===backup).id;
  const foreignEmailId=(await other.fetch("/me/identities")).emails[0].id;
  await backupDevice.fetch("/auth/reauth/start",{email_id:foreignEmailId},"POST",409);
  await reauth(backupDevice,backupId);
  const nextEmail="primary-"+randomUUID()+"@qcw.test";
  const unknownTarget=await backupDevice.fetch("/me/email-change/request",{new_email:nextEmail,verification_email_id:backupId},"POST",409);
  assert.equal(unknownTarget.error.code,"EMAIL_CHANGE_TARGET_NOT_LINKED");
  assert.equal((await pool.query("select 1 from verification_challenges where target_email=$1",[nextEmail])).rowCount,0);
  await pool.query(`insert into auth_identities(user_id,provider,issuer,subject,status,linked_at,provider_email)
    values($1,'microsoft','https://login.microsoftonline.com/common/v2.0',$2,'active',now(),$3)`,[registration.user_id,randomUUID(),nextEmail]);
  const change=await backupDevice.fetch("/me/email-change/request",{new_email:nextEmail,verification_email_id:backupId},"POST",202);
  assert.equal(change.verification_email,backup);
  await backupDevice.fetch("/me/email-change/confirm",{
    current_challenge_id:change.current_challenge_id,current_code:change.current_demo_code,
    new_challenge_id:change.new_challenge_id,new_code:change.new_demo_code,
  });
  await c.fetch("/me",undefined,"GET",401);
  const nextDevice=new Client();
  assert.equal((await nextDevice.login(nextEmail)).state,"signed_in");
  assert.equal((await nextDevice.fetch("/me/receiving-address")).receiving_code,registration.receiving_code);
  assert((await nextDevice.fetch("/me/identities")).emails.some((row:{id:string;login_enabled:boolean})=>row.id===backupId&&row.login_enabled));
  assert.equal((await new Client().login(email)).state,"onboarding");

  const replacementOtp=await backupDevice.fetch("/me/backup-email/request",{email:replacement},"POST",202);
  await backupDevice.fetch("/me/backup-email/confirm",{challenge_id:replacementOtp.challenge_id,code:replacementOtp.demo_code});
  await nextDevice.fetch("/me",undefined,"GET",401);
  const updated=await backupDevice.fetch("/me/identities");
  assert.deepEqual(updated.emails.filter((row:{is_primary:boolean;login_enabled:boolean})=>!row.is_primary&&row.login_enabled)
    .map((row:{original_email:string})=>row.original_email),[replacement]);
  await pool.query("update verification_challenges set expires_at=now()-interval '2 hours' where target_email=$1",[backup]);
  assert.equal((await new Client().login(backup)).state,"onboarding");
});

test("primary email promotion and removal require fresh codes and preserve account access",async()=>{
  const {c,registration,email}=await signCustomer();
  const backup="alternate-"+randomUUID()+"@qcw.test";
  const reauth=await c.fetch("/auth/reauth/start",{},"POST",202);
  await c.fetch("/auth/reauth/verify",{challenge_id:reauth.challenge_id,code:reauth.demo_code});
  const enrolled=await c.fetch("/me/backup-email/request",{email:backup},"POST",202);
  await c.fetch("/me/backup-email/confirm",{challenge_id:enrolled.challenge_id,code:enrolled.demo_code});

  const device=new Client();
  assert.equal((await device.login(backup)).state,"signed_in");
  assert.equal((await device.fetch("/me/identities")).reauthenticated,false);
  const promote=await device.fetch("/me/email-change/request",{new_email:backup},"POST",202);
  assert.equal(promote.current_challenge_id,undefined);
  assert.equal(promote.verification_email,backup);
  const promotion={new_challenge_id:promote.new_challenge_id,new_code:promote.new_demo_code};
  await c.fetch("/me/email-change/confirm",promotion,"POST",400);
  await device.fetch("/me/email-change/confirm",promotion);
  await device.fetch("/me/email-change/confirm",promotion,"POST",400);
  await c.fetch("/me",undefined,"GET",401);
  const identities=await device.fetch("/me/identities");
  assert.equal(identities.emails.find((entry:{is_primary:boolean})=>entry.is_primary).original_email,backup);
  const prior=identities.identities.find((entry:{email:string})=>entry.email===email);
  const current=identities.identities.find((entry:{email:string})=>entry.email===backup);
  assert(prior&&current);
  const priorRoute=`/me/identities/${prior.id}`;
  const currentRoute=`/me/identities/${current.id}`;
  const primaryGuard=await device.fetch(currentRoute+"/removal-code",{},"POST",409);
  assert.equal(primaryGuard.error.code,"PRIMARY_EMAIL_REQUIRED");
  await device.fetch(priorRoute,{},"DELETE",403);
  const priorEmailId=identities.emails.find((entry:{original_email:string})=>entry.original_email===email).id;
  await device.fetch(priorRoute+"/removal-code",{verification_email_id:priorEmailId},"POST",409);
  const removal=await device.fetch(priorRoute+"/removal-code",{},"POST",202);
  assert.equal(removal.verification_email,backup);
  const removalBody={challenge_id:removal.challenge_id,code:removal.demo_code};
  const wrongCode=removal.demo_code==="000000"?"000001":"000000";
  await device.fetch(priorRoute,{...removalBody,code:wrongCode},"DELETE",400);
  await device.fetch("/auth/reauth/verify",removalBody,"POST",400);
  const key=randomUUID();
  await device.fetch(priorRoute,removalBody,"DELETE",200,key);
  await device.fetch(priorRoute,removalBody,"DELETE",200,key);
  await device.fetch(priorRoute,removalBody,"DELETE",404);
  assert.equal((await device.fetch(currentRoute+"/removal-code",{},"POST",409)).error.code,"LAST_LOGIN_METHOD");
  const returnDevice=new Client();
  assert.equal((await returnDevice.login(backup)).state,"signed_in");
  assert.equal((await returnDevice.fetch("/me/receiving-address")).receiving_code,registration.receiving_code);
  assert.equal((await new Client().login(email)).state,"onboarding");
});

test("a connected email becomes primary after both mailboxes are verified",async()=>{
  const {c,registration,email}=await signCustomer();
  const target="microsoft-"+randomUUID()+"@qcw.test";
  const identity=(await pool.query<{id:string}>(`insert into auth_identities(user_id,provider,issuer,subject,status,linked_at,provider_email)
    values($1,'microsoft','https://login.microsoftonline.com/common/v2.0',$2,'active',now(),$3) returning id`,[registration.user_id,randomUUID(),target])).rows[0];
  const proof=await c.fetch("/me/email-change/request",{new_email:target},"POST",202);
  assert.equal(proof.verification_email,email);
  const newProof={new_challenge_id:proof.new_challenge_id,new_code:proof.new_demo_code};
  await c.fetch("/me/email-change/confirm",newProof,"POST",400);
  const confirmation={...newProof,current_challenge_id:proof.current_challenge_id,current_code:proof.current_demo_code};
  await pool.query("update auth_identities set status='revoked' where id=$1",[identity.id]);
  const revokedTarget=await c.fetch("/me/email-change/confirm",confirmation,"POST",409);
  assert.equal(revokedTarget.error.code,"EMAIL_CHANGE_TARGET_NOT_LINKED");
  assert.equal((await c.fetch("/me/identities")).emails.find((entry:{is_primary:boolean})=>entry.is_primary).original_email,email);
  await pool.query("update auth_identities set status='active' where id=$1",[identity.id]);
  await c.fetch("/me/email-change/confirm",confirmation);
  const profile=await c.fetch("/me/identities");
  assert.equal(profile.emails.find((entry:{is_primary:boolean})=>entry.is_primary).original_email,target);
  assert(profile.emails.some((entry:{is_primary:boolean;original_email:string;login_enabled:boolean})=>
    !entry.is_primary&&entry.original_email===email&&entry.login_enabled));
  assert(profile.identities.some((entry:{provider:string;provider_email:string})=>entry.provider==="microsoft"&&entry.provider_email===target));
  assert.equal((await c.fetch("/me/receiving-address")).receiving_code,registration.receiving_code);
});

test("account security, identity linking, email change, dual-control recovery, restriction/closure, and payment email deep links (TASK-167, TASK-168, TASK-050)",async()=>{
  const admin=await staffLogin("admin");
  const {c,registration,terms,email}=await signCustomer();
  const offer=(await c.fetch("/catalog")).offers.find((o:{service:string})=>o.service==="inspection");

  // 1. TASK-050 & T39: payment.confirmed email has [TEST] prefix for test orders and parcel deep link
  const {draft}=await createAndPay(c,[{
    category_id:offer.category_id,offer_id:offer.offer_id,quantity:1,options:{},
    attributes:{name:"Parka"},items:[{position:1,sample_code:"S-1-1",name:"Parka"}],
  }],terms);
  await pool.query("update orders set is_test=true where id=$1",[draft.id]);
  while(await workOnce());
  const {rows:payEmails}=await pool.query(
    `select n.template,n.order_id,n.payload from email_deliveries d join notifications n on n.id=d.notification_id
     where n.user_id=$1 and n.template='payment.confirmed' order by n.created_at desc limit 1`,
    [registration.user_id]
  );
  assert.equal(payEmails.length,1);
  assert.equal(payEmails[0].order_id,draft.id);
  const {renderEmailContent}=await import("../packages/core/email");
  const rendered=renderEmailContent("payment.confirmed",draft.public_no,true);
  assert(rendered.subject.startsWith("[TEST] "));
  assert(rendered.text.includes(`/orders/${draft.public_no}/parcels`));

  // Cancel the paid order so we can test closure later after clearing obligations
  const ordDetail=await c.fetch("/orders/"+draft.id);
  await c.fetch(`/orders/${draft.id}/cancel`,{revision:ordDetail.revision,reason:"Clear order for security test"});

  // 2. T94: Sensitive operations require recent reauthentication
  const newEmail="changed-"+randomUUID()+"@qcw.test";
  await c.fetch("/me/backup-email/request",{email:newEmail},"POST",403);
  const reauthStart=await c.fetch("/auth/reauth/start",{},"POST",202);
  assert(reauthStart.demo_code);
  const reauthOk=await c.fetch("/auth/reauth/verify",{challenge_id:reauthStart.challenge_id,code:reauthStart.demo_code});
  assert.equal(reauthOk.reauthenticated,true);

  // 3. T88, T90, T92: Identity listing, linking, duplicate link guard, and last login method guard
  const idList1=await c.fetch("/me/identities");
  assert.equal(idList1.reauthenticated,true);
  assert.equal(idList1.identities.length,1);
  const emailIdentityId=idList1.identities[0].id;
  const lastMethodErr=await c.fetch(`/me/identities/${emailIdentityId}`,{},"DELETE",409);
  assert.equal(lastMethodErr.error.code,"LAST_LOGIN_METHOD");

  // Create a verified Microsoft OIDC challenge bound to this browser & user to test linking
  const msSubject="ms-sub-"+randomUUID();
  const msOtp=await c.fetch("/auth/otp/request",{email:`microsoft-link-${randomUUID()}@qcw.test`},"POST",202);
  const msCodeHash=createHmac("sha256",process.env.AUTH_OTP_PEPPER!).update(`${msOtp.challenge_id}:link:${msOtp.demo_code}`).digest("hex");
  await pool.query(
    `update verification_challenges set purpose='link',initiator_user_id=$2,code_hmac=$3,verified_identity=$4 where id=$1`,
    [msOtp.challenge_id,registration.user_id,msCodeHash,{provider:"microsoft",issuer:"https://login.microsoftonline.com/common/v2.0",subject:msSubject,email}]
  );
  const linkedMs=await c.fetch("/me/identities/microsoft/link",{challenge_id:msOtp.challenge_id,code:msOtp.demo_code});
  assert.equal(linkedMs.provider,"microsoft");

  // Another customer attempting to link the same Microsoft subject gets 409 IDENTITY_ALREADY_LINKED (T90)
  const {c:otherC,registration:otherReg,email:otherEmail}=await signCustomer();
  const otherReauth=await otherC.fetch("/auth/reauth/start",{},"POST",202);
  await otherC.fetch("/auth/reauth/verify",{challenge_id:otherReauth.challenge_id,code:otherReauth.demo_code});
  const dupOtp=await otherC.fetch("/auth/otp/request",{email:otherEmail},"POST",202);
  const dupCodeHash=createHmac("sha256",process.env.AUTH_OTP_PEPPER!).update(`${dupOtp.challenge_id}:link:${dupOtp.demo_code}`).digest("hex");
  await pool.query(
    `update verification_challenges set purpose='link',initiator_user_id=$2,code_hmac=$3,verified_identity=$4 where id=$1`,
    [dupOtp.challenge_id,otherReg.user_id,dupCodeHash,{provider:"microsoft",issuer:"https://login.microsoftonline.com/common/v2.0",subject:msSubject,email:otherEmail}]
  );
  const dupErr=await otherC.fetch("/me/identities/microsoft/link",{challenge_id:dupOtp.challenge_id,code:dupOtp.demo_code},"POST",409);
  assert.equal(dupErr.error.code,"IDENTITY_ALREADY_LINKED");

  // Unlink Microsoft identity succeeds; unlinking the last remaining identity still fails with LAST_LOGIN_METHOD
  const removeProof=await c.fetch(`/me/identities/${linkedMs.id}/removal-code`,{},"POST",202);
  await c.fetch(`/me/identities/${linkedMs.id}`,{challenge_id:removeProof.challenge_id,code:removeProof.demo_code},"DELETE",200);
  await c.fetch(`/me/identities/${emailIdentityId}`,{},"DELETE",409);

  // 4. T91 & T94: Verify and promote a backup address, preserving receiving_code and revoking other sessions.
  const backupProof=await c.fetch("/me/backup-email/request",{email:newEmail},"POST",202);
  await c.fetch("/me/backup-email/confirm",{challenge_id:backupProof.challenge_id,code:backupProof.demo_code});
  const secondDevice=new Client();
  assert.equal((await secondDevice.login(email)).state,"signed_in");
  const sessionsBefore=await c.fetch("/me/sessions");
  assert.equal(sessionsBefore.sessions.length,2);

  const changeReq=await c.fetch("/me/email-change/request",{new_email:newEmail},"POST",202);
  assert(changeReq.new_demo_code);
  const changeConfirm=await c.fetch("/me/email-change/confirm",{
    new_challenge_id:changeReq.new_challenge_id,
    new_code:changeReq.new_demo_code,
  });
  assert.equal(changeConfirm.revoked_other_sessions,true);
  assert.equal(changeConfirm.primary_email,newEmail);

  // Receiving code is unchanged, other device session is revoked
  const deskAfterChange=await c.fetch("/me/desk");
  assert.equal(deskAfterChange.profile.receiving_code,registration.receiving_code);
  await secondDevice.fetch("/me",undefined,"GET",401);

  // 5. T97: Account recovery with support review + independent super_admin approval + 24h cooldown
  await pool.query("insert into staff_roles(user_id,role) select id,'support' from users where display_name='reviewer' on conflict do nothing");
  staffSessions.delete("reviewer");
  const supportStaff=await staffLogin("reviewer");
  const recoveryClient=new Client();
  const recoveryEmail="recovered-"+randomUUID()+"@qcw.test";
  const recOtp=await recoveryClient.fetch("/auth/otp/request",{email:recoveryEmail,purpose:"recovery"},"POST",202);
  await recoveryClient.fetch("/auth/recovery/status",{challenge_id:recOtp.challenge_id,code:recOtp.demo_code},"POST",400);
  const recSubmitted=await recoveryClient.fetch("/auth/recovery/request",{
    challenge_id:recOtp.challenge_id,
    code:recOtp.demo_code,
    previous_email:newEmail,
    details:"Lost email access; receiving code is "+registration.receiving_code,
  },"POST",201);
  assert.equal(recSubmitted.state,"pending_review");

  const statusOpen=await recoveryClient.fetch(
    "/auth/recovery/status?"+new URLSearchParams({request_id:recSubmitted.request_id,token:recSubmitted.status_token})
  );
  assert.equal(statusOpen.state,"pending_review");

  // An unauthenticated customer can return on a new device with the verified new inbox.
  const progressClient=new Client();
  const progressOtp=await progressClient.fetch("/auth/otp/request",{email:recoveryEmail,purpose:"recovery_status"},"POST",202);
  const progressBody={challenge_id:progressOtp.challenge_id,code:progressOtp.demo_code};
  await recoveryClient.fetch("/auth/recovery/status",progressBody,"POST",400);
  const wrongCode=progressOtp.demo_code==="000000"?"000001":"000000";
  await progressClient.fetch("/auth/recovery/status",{...progressBody,code:wrongCode},"POST",400);
  const attemptCount=await pool.query("select attempts from verification_challenges where id=$1",[progressOtp.challenge_id]);
  assert.equal(attemptCount.rows[0].attempts,1);
  await progressClient.fetch("/auth/otp/verify",progressBody,"POST",400);
  const progress=await progressClient.fetch("/auth/recovery/status",progressBody);
  assert.equal(progress.requests.length,1);
  assert.equal(progress.requests[0].state,"pending_review");
  assert.deepEqual(Object.keys(progress.requests[0]).sort(),["execute_after","reference","state","submitted_at"]);
  await progressClient.fetch("/auth/recovery/status",progressBody,"POST",400);
  await progressClient.fetch("/me",undefined,"GET",401);
  const otherInbox="other-"+randomUUID()+"@qcw.test";
  const otherOtp=await progressClient.fetch("/auth/otp/request",{email:otherInbox,purpose:"recovery_status"},"POST",202);
  const otherProgress=await progressClient.fetch("/auth/recovery/status",{challenge_id:otherOtp.challenge_id,code:otherOtp.demo_code});
  assert.deepEqual(otherProgress.requests,[]);

  // Support staff performs first-stage review
  const step1=await supportStaff.fetch(`/staff/account-recoveries/${recSubmitted.request_id}/approve`,{
    reason:"Verified receiving code and historical order details.",
  });
  assert.equal(step1.state,"awaiting_approval");

  // Super admin approves (without emergency override first -> sets 24h cooldown)
  await pool.query("update sessions set mfa_at=now() where token_hash=$1",[admin.sessionHash()]);
  const step2=await admin.fetch(`/staff/account-recoveries/${recSubmitted.request_id}/approve`,{
    reason:"Independent super_admin approval after support verification.",
  });
  assert.equal(step2.state,"approved");

  // Executing before 24h cooldown expires fails with 409 RECOVERY_COOLDOWN_ACTIVE
  const cooldownErr=await admin.fetch(`/staff/account-recoveries/${recSubmitted.request_id}/execute`,{},"POST",409);
  assert.equal(cooldownErr.error.code,"RECOVERY_COOLDOWN_ACTIVE");

  // Fast-forward cooldown and execute
  await pool.query("update recovery_requests set execute_after=now()-interval '1 minute' where id=$1",[recSubmitted.request_id]);
  const executed=await admin.fetch(`/staff/account-recoveries/${recSubmitted.request_id}/execute`,{});
  assert.equal(executed.state,"executed");
  assert(executed.executed_at);

  // Old session is revoked; signing in with recoveryEmail opens the existing account with the same receiving_code
  await c.fetch("/me",undefined,"GET",401);
  const recoveredSession=new Client();
  assert.equal((await recoveredSession.login(recoveryEmail)).state,"signed_in");
  assert.equal((await recoveredSession.fetch("/me/receiving-address")).receiving_code,registration.receiving_code);

  // 6. T98: Account restriction blocks new orders/payments while keeping existing records accessible, and account closure reserves receiving_code
  await admin.fetch(`/staff/users/${registration.user_id}/status`,{
    status:"restricted",reason:"Temporary payment risk review",
  });
  // Can still read desk
  assert.equal((await recoveredSession.fetch("/me/desk")).profile.receiving_code,registration.receiving_code);
  // Creating a draft and trying to submit is blocked with 403 ACCOUNT_RESTRICTED
  const restrictedDraft=await recoveredSession.replayHistoricalOrder("/orders",{lines:[{
    category_id:offer.category_id,offer_id:offer.offer_id,quantity:1,options:{},
    attributes:{name:"Blocked item"},items:[{position:1,sample_code:"S-1-1",name:"Blocked item"}],
  }]},"POST",201);
  const restrictedQuote=await recoveredSession.replayHistoricalOrder("/orders/"+restrictedDraft.id+"/quotes",{revision:restrictedDraft.revision},"POST",201);
  const restrictedErr=await recoveredSession.fetch("/orders/"+restrictedDraft.id+"/submit",{
    revision:restrictedDraft.revision,quote_id:restrictedQuote.id,terms_version_ids:terms.map((t:{id:string})=>t.id),
    acknowledgements:{scope_notice:true,samples_not_batch:true,seller_refund_is_mine:true,no_certification:true,restricted_items:true},
  },"POST",403);
  assert.equal(restrictedErr.error.code,"ACCOUNT_RESTRICTED");

  // Restore active status
  await admin.fetch(`/staff/users/${registration.user_id}/status`,{
    status:"active",reason:"Risk review cleared",
  });

  // Reauthenticate and attempt closure while draft order is still open -> 409 ACCOUNT_HAS_ACTIVE_OBLIGATIONS
  const closeReauth=await recoveredSession.fetch("/auth/reauth/start",{},"POST",202);
  await recoveredSession.fetch("/auth/reauth/verify",{challenge_id:closeReauth.challenge_id,code:closeReauth.demo_code});
  const obligationErr=await recoveredSession.fetch("/me/account/close",{},"POST",409);
  assert.equal(obligationErr.error.code,"ACCOUNT_HAS_ACTIVE_OBLIGATIONS");

  // Cancel the draft order -> open cancellation refund review ticket from draft still blocks closure (409) until settled
  await recoveredSession.fetch(`/orders/${restrictedDraft.id}/cancel`,{revision:restrictedDraft.revision,reason:"Closing account"});
  const refundBlockerErr=await recoveredSession.fetch("/me/account/close",{},"POST",409);
  assert.equal(refundBlockerErr.error.code,"ACCOUNT_HAS_ACTIVE_OBLIGATIONS");
  const refundTicket=(await pool.query<{id:string;revision:number}>(
    `select id,revision from tickets where order_id=$1 and category='payment_refund' and state='open' limit 1`,
    [draft.id],
  )).rows[0]!;
  await admin.fetch(`/staff/tickets/${refundTicket.id}/events`,{
    kind:"resolve",revision:refundTicket.revision,body:"Cancellation refund review settled prior to account closure.",
  });
  const closed=await recoveredSession.fetch("/me/account/close",{});
  assert.equal(closed.closed,true);
  await recoveredSession.fetch("/me",undefined,"GET",401);

  // Re-signing in with the same email starts onboarding for a brand-new account with a different receiving_code
  const freshClient=new Client();
  assert.equal((await freshClient.login(recoveryEmail)).state,"onboarding");
});

test("presigned media upload, sha256 verification, 800px thumbnails, 24h stale cleanup, unified warehouse scan, and label print/readback (TASK-051 to TASK-055)",async()=>{
  const receiving=await staffLogin("receiving");
  const inspector=await staffLogin("inspector");
  const {c,registration}=await signCustomer();
  const {c:otherCustomer}=await signCustomer();

  // 1. TASK-051 & T36: Presigned upload with checksum mismatch is rejected with 422 MEDIA_CHECKSUM_MISMATCH
  const imgBytes=await sharp({create:{width:1200,height:900,channels:3,background:"#1f4e78"}})
    .withExif({IFD0:{DateTime:"2026:11:06 08:15:30"}})
    .jpeg({quality:90})
    .toBuffer();
  const realSha=createHash("sha256").update(imgBytes).digest("hex");
  const wrongSha="0".repeat(64);

  const badTicket=await receiving.fetch("/media/upload-url",{
    kind:"intake_outer",mime:"image/jpeg",size_bytes:imgBytes.length,sha256:wrongSha,
  },"POST",201);
  // Referencing a pending media asset in check-in fails with 409 MEDIA_NOT_READY
  const notReadyErr=await receiving.fetch("/staff/intake/check-in",{
    tracking_no:"ZTO"+randomUUID().slice(0,8).toUpperCase(),carrier_code:"zto",outer_media_ids:[badTicket.media_id],condition_note:"No matching intake advice.",
  },"POST",409);
  assert.equal(notReadyErr.error.code,"MEDIA_NOT_READY");

  const badPutPath=new URL(badTicket.upload_url).pathname.replace(/^\/api\/v1/,"")+new URL(badTicket.upload_url).search;
  await receiving.fetch(badPutPath,imgBytes,"PUT",200);
  const checksumErr=await receiving.fetch(`/media/${badTicket.media_id}/complete`,{},"POST",422);
  assert.equal(checksumErr.error.code,"MEDIA_CHECKSUM_MISMATCH");
  const {rows:[rejectedRow]}=await pool.query("select status from media_assets where id=$1",[badTicket.media_id]);
  assert.equal(rejectedRow.status,"rejected");

  // 2. TASK-051 & TASK-052: Valid presigned upload generates 800px thumbnail, parses EXIF captured_at, and is idempotent on complete
  const goodTicket=await receiving.fetch("/media/upload-url",{
    kind:"intake_outer",mime:"image/jpeg",size_bytes:imgBytes.length,sha256:realSha,
  },"POST",201);
  const goodPutPath=new URL(goodTicket.upload_url).pathname.replace(/^\/api\/v1/,"")+new URL(goodTicket.upload_url).search;
  await receiving.fetch(goodPutPath,imgBytes,"PUT",200);
  const completed1=await receiving.fetch(`/media/${goodTicket.media_id}/complete`,{});
  assert.equal(completed1.status,"ready");
  assert.equal(completed1.width,1200);
  assert.equal(completed1.height,900);
  assert(completed1.thumb_key?.startsWith("thumb/"));
  assert(String(completed1.captured_at).startsWith("2026-11-06T08:15:30"));
  // Calling complete again is idempotent
  const completed2=await receiving.fetch(`/media/${goodTicket.media_id}/complete`,{});
  assert.equal(completed2.id,goodTicket.media_id);

  // Signed URL endpoint returns 10-minute URLs for original and 800px thumbnail
  const signedUrls=await receiving.fetch(`/media/${goodTicket.media_id}/url`);
  assert(signedUrls.url.includes("variant=original"));
  assert(signedUrls.thumb_url.includes("variant=thumb"));
  const thumbPath=new URL(signedUrls.thumb_url).pathname.replace(/^\/api\/v1/,"")+new URL(signedUrls.thumb_url).search;
  const thumbResp=await receiving.fetch(thumbPath);
  const thumbMeta=await sharp(thumbResp.image).metadata();
  assert.equal(thumbMeta.width,800);
  assert.equal(thumbMeta.height,600);

  // T25: Cross-tenant customer cannot get signed URL or read another org/staff photo (404)
  const custTicket=await c.fetch("/media/upload-url",{
    kind:"attachment",mime:"image/jpeg",size_bytes:imgBytes.length,sha256:realSha,
  },"POST",201);
  const custPutPath=new URL(custTicket.upload_url).pathname.replace(/^\/api\/v1/,"")+new URL(custTicket.upload_url).search;
  await c.fetch(custPutPath,imgBytes,"PUT",200);
  await c.fetch(`/media/${custTicket.media_id}/complete`,{});
  assert((await c.fetch(`/media/${custTicket.media_id}/url`)).url);
  await otherCustomer.fetch(`/media/${custTicket.media_id}/url`,undefined,"GET",404);
  await otherCustomer.fetch(`/media/${custTicket.media_id}`,undefined,"GET",404);

  // 3. T37: Stale pending uploads older than 24 hours are cleaned up
  const staleTicket=await receiving.fetch("/media/upload-url",{
    kind:"intake_outer",mime:"image/jpeg",size_bytes:imgBytes.length,sha256:realSha,
  },"POST",201);
  const stalePutPath=new URL(staleTicket.upload_url).pathname.replace(/^\/api\/v1/,"")+new URL(staleTicket.upload_url).search;
  await receiving.fetch(stalePutPath,imgBytes,"PUT",200);
  await pool.query("update media_assets set created_at=now()-interval '25 hours' where id=$1",[staleTicket.media_id]);
  const {cleanupStaleMediaUploads}=await import("../packages/core/media");
  const cleaned=await cleanupStaleMediaUploads(pool);
  assert(cleaned.media_ids.includes(staleTicket.media_id));
  const {rowCount:staleRemaining}=await pool.query("select 1 from media_assets where id=$1",[staleTicket.media_id]);
  assert.equal(staleRemaining,0);

  // 4. TASK-054: Unified warehouse scan (/staff/scan/{code}) for waybill, P- package, and S- item, plus role guard
  const {warehouse_address:addr}=await c.fetch("/me/receiving-address");
  const waybillNo="ZTO"+randomUUID().slice(0,8).toUpperCase();
  const advice=await c.fetch("/me/parcels",{address_id:addr.id,tracking_no:waybillNo,carrier_code:"zto",order_ids:[]},"POST",201);
  // Inspector without intake role cannot scan raw seller waybills (403)
  await inspector.fetch("/staff/scan/"+waybillNo,undefined,"GET",403);
  const scanWaybill=await receiving.fetch("/staff/scan/"+waybillNo);
  assert.equal(scanWaybill.kind,"waybill");
  assert.equal(scanWaybill.receiving_code,registration.receiving_code);
  assert(scanWaybill.allowed_actions.includes("check_in"));

  // Check in and unpack using the presigned outer photo
  const pkg=await receiving.fetch("/staff/intake/check-in",{
    tracking_no:waybillNo,advice_id:advice.id,carrier_code:"zto",outer_media_ids:[goodTicket.media_id],
  },"POST",201);
  const {locations}=await receiving.fetch("/staff/desk");
  const r01=locations.find((l:{code:string})=>l.code==="R-01")??locations[0];
  const sampleCode=newSampleCode();
  const unpacked=await receiving.fetch(`/staff/packages/${pkg.id}/items`,{
    revision:pkg.revision,items:[{code:sampleCode,location_id:r01.id}],
  },"POST",201);
  const sampleItem={id:unpacked.item_ids[0],code:sampleCode};

  const pkgDetail=await receiving.fetch("/staff/packages/"+pkg.id);
  const pkgCode=pkgDetail.parcel.code;
  const scanPkg=await receiving.fetch("/staff/scan/"+pkgCode);
  assert.equal(scanPkg.kind,"package");
  assert.equal(scanPkg.package_id,pkg.id);
  assert(scanPkg.allowed_actions.includes("print_label"));

  const scanItem=await receiving.fetch("/staff/scan/"+encodeURIComponent(sampleItem.code));
  assert.equal(scanItem.kind,"item");
  assert.equal(scanItem.item_id,sampleItem.id);
  assert(scanItem.allowed_actions.includes("print_label"));

  // 5. TASK-055: Label printing (P-/S- codes only, PDF output, reprint reason guard) and readback verification
  const firstPrint=await receiving.fetch("/staff/labels/print",{
    package_id:pkg.id,item_ids:[sampleItem.id],
  });
  assert.equal(firstPrint.labels.length,2);
  assert.equal(firstPrint.labels[0].reprint,false);
  assert.equal(firstPrint.labels[0].qr_payload,pkgCode);
  assert.equal(firstPrint.labels[1].qr_payload,sampleItem.code);
  const labelPdf=await receiving.fetch(`/staff/labels/${firstPrint.print_id}/file`);
  assert.equal(labelPdf.pdf.subarray(0,5).toString(),"%PDF-");

  // Reprinting without reprint_reason fails with 422 REPRINT_REASON_REQUIRED
  const reprintErr=await receiving.fetch("/staff/labels/print",{package_id:pkg.id},"POST",422);
  assert.equal(reprintErr.error.code,"REPRINT_REASON_REQUIRED");
  const secondPrint=await receiving.fetch("/staff/labels/print",{
    package_id:pkg.id,reprint_reason:"Label corner wrinkled during shelving",
  });
  assert.equal(secondPrint.labels[0].reprint,true);
  assert.equal(secondPrint.labels[0].print_count,2);

  // Readback verification rejects mismatched barcode and accepts matching barcode
  const mismatchVerify=await receiving.fetch("/staff/labels/verify",{
    expected_code:sampleItem.code,scanned_code:"S-WRONG-999",
  },"POST",409);
  assert.equal(mismatchVerify.error.code,"LABEL_READBACK_MISMATCH");
  const okVerify=await receiving.fetch("/staff/labels/verify",{
    expected_code:sampleItem.code,scanned_code:sampleItem.code,
  });
  assert.equal(okVerify.verified,true);
  assert.equal(okVerify.target_id,sampleItem.id);
});

test("intake quarantine, half-unpacking, suit components, post-pay & cross-order mapping, unmatched owner binding, and zero-order return (TASK-056 to TASK-060, TASK-170)",async()=>{
  const receiving=await staffLogin("receiving");
  const {c,registration,terms}=await signCustomer();
  const termsId=terms.find((t:{kind:string})=>t.kind==="terms")!.id;
  const {locations,rates}=await receiving.fetch("/staff/desk");
  const r01=locations.find((l:{code:string})=>l.code==="R-01")??locations[0];

  // 1. TASK-059 & T11: Unmatched parcel check-in creates internal identity_unclear ticket; staff can bind owner via label receiving_code
  const unmWaybill="ZTO"+randomUUID().slice(0,8).toUpperCase();
  const outer1=await receiving.photo("intake_outer");
  const outer2=await receiving.photo("intake_outer");
  // TASK-060 & T12/T46: Concurrent check-in of the same waybill produces a single package
  const [unmPkg1,unmPkg2]=await Promise.all([
    receiving.fetch("/staff/intake/check-in",{tracking_no:unmWaybill,carrier_code:"zto",weight_g:820,outer_media_ids:[outer1],condition_note:"No matching intake advice."},"POST",201),
    receiving.fetch("/staff/intake/check-in",{tracking_no:unmWaybill,carrier_code:"zto",weight_g:820,outer_media_ids:[outer2],condition_note:"No matching intake advice."},"POST",201),
  ]);
  assert.equal(unmPkg1.id,unmPkg2.id);
  assert.equal(unmPkg1.state,"unmatched");

  const {rows:unmTickets}=await pool.query(
    "select id,state from tickets where category='identity_unclear' and org_id is null and details->>'package_id'=$1",
    [unmPkg1.id]
  );
  assert.equal(unmTickets.length,1);
  assert.equal(unmTickets[0].state,"open");

  const other=(await signCustomer()).c;
  const proof=await sharp({create:{width:100,height:80,channels:3,background:"#11736d"}}).png().toBuffer();
  async function submitOwnership(client:Client) {
    const fields=new FormData();
    fields.set("tracking_no",unmWaybill);
    fields.set("carrier_code","zto");
    fields.set("photo",new Blob([new Uint8Array(proof)],{type:"image/png"}),"seller.png");
    return client.fetch("/me/intake-claims",fields,"POST",201);
  }
  const claim=await submitOwnership(c),competing=await submitOwnership(other);

  const otherProfile=await other.fetch("/me/receiving-address");
  const legacyCode=registration.receiving_code.replace(/^QCW/,"QCW-");
  await pool.query("update customer_receiving_profiles set receiving_code=$2 where user_id=$1",[otherProfile.user_id,legacyCode]);
  try {
    const legacyLabel=`@${legacyCode}@`;
    const ambiguous=await receiving.fetch(`/staff/packages/${unmPkg1.id}/bind-owner`,{
      revision:unmPkg1.revision,receiving_code:legacyLabel,evidence_ids:[await receiving.photo("label_photo")],
      reason:"Ambiguous fixture receiving label must never assign an owner",
    },"POST",409);
    assert.equal(ambiguous.error.code,"AMBIGUOUS_RECEIVING_CODE");
    await receiving.fetch("/staff/scan/"+encodeURIComponent(legacyLabel),undefined,"GET",409);
    assert.equal((await pool.query("select org_id from packages where id=$1",[unmPkg1.id])).rows[0].org_id,null);
  } finally {
    await pool.query("update customer_receiving_profiles set receiving_code=$2 where user_id=$1",[otherProfile.user_id,otherProfile.receiving_code]);
  }
  const bound=await receiving.fetch(`/staff/packages/${unmPkg1.id}/bind-owner`,{
    revision:unmPkg1.revision,
    receiving_code:registration.receiving_code,
    evidence_ids:[await receiving.photo("label_photo")],
    reason:"Verified customer receiving code printed on shipping label",
  });
  assert.equal(bound.state,"checked_in");
  assert.equal(bound.receiving_code,registration.receiving_code);
  const {rows:[resolvedUnm]}=await pool.query("select state from tickets where id=$1",[unmTickets[0].id]);
  assert.equal(resolvedUnm.state,"resolved");
  const customerReview=await c.fetch("/cases/"+claim.id);
  assert.equal(customerReview.state,"resolved");
  assert.equal(customerReview.ownership_review.decision,"approve");
  assert.equal((await c.fetch("/me/parcels/"+customerReview.ownership_review.advice_id+"/tracking")).tracking_no,unmWaybill);
  assert.equal((await other.fetch("/cases/"+competing.id)).ownership_review.advice_id,null);
  await other.fetch("/cases/"+claim.id,undefined,"GET",404);
  assert.equal((await pool.query("select count(*)::int n from outbox_events where payload->>'dedupe_key'=$1",["intake-claim.decision:"+claim.id])).rows[0].n,1);

  // 2. TASK-058 & TASK-170 & T101: Half-unpacking (2 batches) + suit sub-component (component_of does not inflate received_quantity)
  const mainCode1=newSampleCode();
  const batch1=await receiving.fetch(`/staff/packages/${unmPkg1.id}/items`,{
    revision:bound.revision,
    items:[{code:mainCode1,location_id:r01.id}],
  },"POST",201);
  const mainItem1Id=batch1.item_ids[0];

  const compCode1=newSampleCode();
  const mainCode2=newSampleCode();
  const batch2=await receiving.fetch(`/staff/packages/${unmPkg1.id}/items`,{
    revision:batch1.revision,
    items:[
      {code:compCode1,location_id:r01.id,component_of:mainItem1Id},
      {code:mainCode2,location_id:r01.id},
    ],
  },"POST",201);
  const mainItem2Id=batch2.item_ids[1];

  const pkgView=await receiving.fetch(`/staff/packages/${unmPkg1.id}`);
  assert.equal(pkgView.parcel.received_quantity,2); // 2 top-level items, 1 sub-component excluded from billable count
  const batchIds=new Set(pkgView.items.map((x:{intake_batch_id:string})=>x.intake_batch_id));
  assert.equal(batchIds.size,2); // 2 distinct unpacking batches

  const item1View=await receiving.fetch("/staff/items/by-code?"+new URLSearchParams({code:mainCode1}));
  assert.equal(item1View.item.components.length,1);
  assert.equal(item1View.item.components[0].code,compCode1);

  // 3. TASK-170 & T101: Post-payment order creation (先入仓后付费) and cross-order reassignment (跨本人订单映射)
  const offer=(await c.fetch("/catalog")).offers.find((o:{sku_code:string})=>o.sku_code==="apparel-inspection-1");
  const {draft:order1}=await createAndPay(c,[{category_id:offer.category_id,offer_id:offer.offer_id,quantity:2}],terms);
  const {draft:order2}=await createAndPay(c,[{category_id:offer.category_id,offer_id:offer.offer_id,quantity:1}],terms);

  // Assign mainItem1Id to order1 position 1 (leaves order1 in awaiting_samples because quantity is 2)
  const item1Positions=(await receiving.fetch("/staff/items/by-code?"+new URLSearchParams({code:mainCode1}))).positions;
  const o1Pos=item1Positions.find((p:{public_no:string})=>p.public_no===order1.public_no);
  assert(o1Pos);
  const assigned1=await receiving.fetch(`/staff/items/${mainItem1Id}/assign`,{
    revision:1,order_line_id:o1Pos.order_line_id,expected_item_id:o1Pos.id,evidence_ids:[await receiving.photo("label_photo")],
  });
  assert(assigned1.assignment_id);

  // Now unassign mainItem1Id from order1 and reassign it to order2 (cross-order mapping on the same warehouse_item without recreating inventory)
  const unassigned=await receiving.fetch(`/staff/items/${mainItem1Id}/unassign`,{
    revision:assigned1.revision,reason:"Customer requested mapping this suit to their single-item order",
  });
  assert.equal(unassigned.unlinked_assignment_id,assigned1.assignment_id);

  const refreshedPositions=(await receiving.fetch("/staff/items/by-code?"+new URLSearchParams({code:mainCode1}))).positions;
  const o2Pos=refreshedPositions.find((p:{public_no:string})=>p.public_no===order2.public_no);
  assert(o2Pos);
  await receiving.fetch(`/staff/items/${mainItem1Id}/assign`,{
    revision:unassigned.revision,order_line_id:o2Pos.order_line_id,expected_item_id:o2Pos.id,evidence_ids:[await receiving.photo("label_photo")],
  });
  // order2 had 1 item and was already paid -> enters queued once!
  const o2Detail=await c.fetch(`/orders/${order2.id}`);
  assert.equal(o2Detail.state,"queued");
  const componentId=batch2.item_ids[0];
  const componentBefore=(await pool.query("select revision,location_id,identity_state,condition_state from warehouse_items where id=$1",[componentId])).rows[0];
  await receiving.fetch(`/staff/items/${componentId}/quarantine`,{revision:componentBefore.revision,reason:"Fixture: one component needs isolation."});
  try {
    const listed=(await c.fetch("/me/items")).items.find((item:{item_id:string})=>item.item_id===mainItem1Id);
    assert.deepEqual(listed.allowed_actions,[]);
    const inventory=(await c.fetch("/me/inventory")).rows;
    assert.equal(inventory.find((item:{item_id:string})=>item.item_id===mainItem1Id).handling_hold,"quarantine");
    assert.equal((await c.fetch(`/orders/${order2.id}`)).items[0].handling_hold,"quarantine");
    assert.equal(inventory.find((item:{item_id:string})=>item.item_id===mainItem2Id).handling_hold,null);
  } finally {
    await pool.query("update warehouse_items set location_id=$2,identity_state=$3,condition_state=$4 where id=$1",
      [componentId,componentBefore.location_id,componentBefore.identity_state,componentBefore.condition_state]);
  }

  // 4. TASK-170 & T107: Zero-order uncommissioned item return to seller (mainItem2Id has no inspection order)
  const original=(await c.fetch("/me/inventory")).rows.find((r:{item_id:string})=>r.item_id===mainItem2Id);
  assert.equal(original.original_return_review_available,true,"Allow review of the proven historical original parcel.");
  assert.equal(original.enabled_dispatch_channels,null,"Do not invent a warehouse channel policy for old stock.");
  const disp=await c.fetch(`/me/items/${mainItem2Id}/dispositions`,{
    action:"return_to_seller",
    destination:{recipient:"Seller Return Dept",phone:"13800138000",address:"No. 88 Return Rd, Hangzhou"},
    return_info:{requested_from_seller:true,customer_pays_shipping:true},
    terms_version_id:termsId,
  },"POST",201);
  const {shipment,actual:returnWaybill}=await shipOne(c,receiving,rates[0].id,disp.id,mainItem2Id,async(path,hand)=>{
    const item=(await pool.query("SELECT identity_state,commission_state FROM warehouse_items WHERE id=$1",[mainItem2Id])).rows[0];
    assert.deepEqual(item,{identity_state:"pending",commission_state:"uncommissioned"});
    for(const [identity,commission] of [["mismatch","uncommissioned"],["pending","wrong_item_hold"]]) {
      try {
        await pool.query("UPDATE warehouse_items SET identity_state=$2,commission_state=$3 WHERE id=$1",[mainItem2Id,identity,commission]);
        const denied=await receiving.fetch(path,hand,"POST",409);
        assert.equal(denied.error.code,"ITEM_FROZEN_OR_BLOCKED");
        assert.equal((await pool.query("SELECT custody_state FROM warehouse_items WHERE id=$1",[mainItem2Id])).rows[0].custody_state,"received");
        assert.equal((await pool.query("SELECT 1 FROM tracking_records WHERE tracking_norm=$1",[hand.tracking_no])).rowCount,0);
      } finally {
        await pool.query("UPDATE warehouse_items SET identity_state=$2,commission_state=$3 WHERE id=$1",
          [mainItem2Id,item.identity_state,item.commission_state]);
      }
    }
  });
  const shipmentPath=`/shipments/${shipment.shipment_id}`;
  const directShipment=await c.fetch(shipmentPath);
  assert.equal(directShipment.action,"return_to_seller");
  assert.equal(directShipment.tracking_norm,returnWaybill);
  assert.equal(directShipment.destination_snapshot.recipient,"Seller Return Dept");
  assert.equal(directShipment.items.length,1);
  assert.equal(directShipment.items[0].returned_at,null);
  await c.fetch(`/orders/${order2.id}${shipmentPath}`,undefined,"GET",404);
  await receiving.fetch(shipmentPath,undefined,"GET",403);
  const returnTrack=await c.fetch(`/shipments/${shipment.shipment_id}/tracking`);
  assert.equal(returnTrack.tracking_no,returnWaybill);
  assert.equal(returnTrack.direction,"outbound_return");
  assert.equal(returnTrack.warehouse_state,"shipped");

  // 5. TASK-057: Restricted / prohibited parcel quarantine blocks unpacking and outbound release
  const quarWaybill="ZTO"+randomUUID().slice(0,8).toUpperCase();
  const quarAdvice=await c.fetch("/me/parcels",{
    address_id:registration.warehouse_address.id,tracking_no:quarWaybill,carrier_code:"zto",order_ids:[],
  },"POST",201);
  const quarPkg=await receiving.fetch("/staff/intake/check-in",{
    tracking_no:quarWaybill,advice_id:quarAdvice.id,carrier_code:"zto",outer_media_ids:[await receiving.photo("intake_outer")],
  },"POST",201);
  const quarResult=await receiving.fetch(`/staff/packages/${quarPkg.id}/quarantine`,{
    revision:quarPkg.revision,reason:"Contains prohibited pressurized aerosol container",
  });
  assert.equal(quarResult.state,"quarantined");
  assert(quarResult.ticket_id);
  const unpackQuarErr=await receiving.fetch(`/staff/packages/${quarPkg.id}/items`,{
    revision:quarResult.revision,items:[{code:newSampleCode(),location_id:r01.id}],
  },"POST",409);
  assert.equal(unpackQuarErr.error.code,"PACKAGE_QUARANTINED");
});

test("item identity mismatch, customer discrepancy response, 3-to-2 conversion, upward scope payment, and SLA calendar/hold/resume (TASK-061 to TASK-065)",async()=>{
  const receiving=await staffLogin("receiving");
  const {c,registration,terms}=await signCustomer();
  const {locations}=await receiving.fetch("/staff/desk");
  const r01=locations.find((l:{code:string})=>l.code==="R-01")??locations[0];

  // 1. TASK-064 & T31: businessDeadline skips weekend and statutory holidays (and honors extra_workdays)
  // Friday 2026-10-02 08:00 UTC (16:00 China time, Friday afternoon).
  // Suppose Monday 2026-10-05 and Tuesday 2026-10-06 are statutory holidays, so 2 business days should land on Thursday 2026-10-08!
  const friAfternoon=new Date("2026-10-02T08:00:00.000Z");
  const dueWithHolidays=businessDeadline(friAfternoon,2,["2026-10-05","2026-10-06"],[]);
  assert.equal(new Date(dueWithHolidays.valueOf()+8*3600000).toISOString().slice(0,10),"2026-10-08");

  // 2. TASK-061 & TASK-062 (T14, T47): Mismatch identification -> order on_hold -> customer replace_sample & proceed_as_received
  const cat=(await c.fetch("/catalog")).offers;
  const inspOffer=cat.find((o:{sku_code:string})=>o.sku_code==="apparel-inspection-1");
  const {draft:orderA}=await createAndPay(
    c,
    [{
      category_id:inspOffer.category_id,
      offer_id:inspOffer.offer_id,
      quantity:1,
      items:[{sample_code:"A-01",size_label:"M",color_declared:"Navy"}],
    }],
    terms
  );

  // Check in a parcel with 2 items (first item has wrong size label L instead of M; second item is the replacement)
  const waybillA="ZTO"+randomUUID().slice(0,8).toUpperCase();
  const adviceA=await c.fetch("/me/parcels",{
    address_id:registration.warehouse_address.id,tracking_no:waybillA,carrier_code:"zto",order_ids:[orderA.id],
  },"POST",201);
  const pkgA=await receiving.fetch("/staff/intake/check-in",{
    tracking_no:waybillA,advice_id:adviceA.id,carrier_code:"zto",outer_media_ids:[await receiving.photo("intake_outer")],
  },"POST",201);
  const codeWrong=newSampleCode();
  const codeReplacement=newSampleCode();
  const unpackedA=await receiving.fetch(`/staff/packages/${pkgA.id}/items`,{
    revision:pkgA.revision,
    items:[{code:codeWrong,location_id:r01.id},{code:codeReplacement,location_id:r01.id}],
  },"POST",201);
  await completeRecordedParcel(receiving,pkgA.id,unpackedA,2);
  const [wrongItemId,replacementItemId]=unpackedA.item_ids;

  const wrongLookup=await receiving.fetch("/staff/items/by-code?"+new URLSearchParams({code:codeWrong}));
  const posA=wrongLookup.positions.find((p:{public_no:string})=>p.public_no===orderA.public_no);
  assert(posA);

  // Identify wrongItemId as mismatch directly (TASK-061, PAGE-H06, T14)
  const mismatchRes=await receiving.fetch(`/staff/items/${wrongItemId}/identify`,{
    revision:1,
    order_line_id:posA.order_line_id,
    expected_item_id:posA.id,
    matches_advice:false,
    actual_label_info:{size_label:"XL",color_found:"Red"},
    mismatch_note:"Tag reads XL Red instead of declared M Navy",
    media_ids:[await receiving.photo("label_photo")],
  });
  assert.equal(mismatchRes.identity_state,"mismatch");
  assert.equal(mismatchRes.order_state,"on_hold");
  assert(mismatchRes.ticket_id);

  // TASK-065 & T38: Duplicate outbox event for order.identity_mismatch produces only 1 notification and 1 email
  await pool.query(
    `insert into outbox_events(type,payload) values('order.identity_mismatch',$1)`,
    [JSON.stringify({order_id:orderA.id,item_id:wrongItemId,expected_item_id:posA.id,ticket_id:mismatchRes.ticket_id})]
  );
  while(await workOnce()) {}
  const mismatchNotifs=await pool.query(
    `select id from notifications where order_id=$1 and template='order.identity_mismatch'`,
    [orderA.id]
  );
  assert.equal(mismatchNotifs.rowCount,1);

  // Customer responds with replace_sample (TASK-062, PAGE-C07/C08)
  const respReplace=await c.fetch(`/orders/${orderA.id}/mismatch-response`,{
    expected_item_id:posA.id,
    decision:"replace_sample",
    note:"Please unlink the wrong XL item and use the replacement sample in the parcel",
  });
  assert.equal(respReplace.state,"awaiting_samples");

  // Now link replacementItemId and report mismatch first, then customer responds proceed_as_received
  const repMismatch=await receiving.fetch(`/staff/samples/${replacementItemId}/identify`,{
    revision:1,
    order_line_id:posA.order_line_id,
    expected_item_id:posA.id,
    matches_advice:false,
    actual_label_info:{size_label:"M",color_found:"Dark Navy"},
    mismatch_note:"Shade is slightly darker navy than description",
  });
  assert.equal(repMismatch.order_state,"on_hold");

  // UX-C04: a stale item, conflicting selectors, or a missing label cannot
  // silently select the replacement, even though it is the sole discrepancy.
  const sampleActions=async()=> (await c.fetch("/actions")).rows.filter(
    (row:{kind:string;order_public_no:string})=>row.kind==="sample_mismatch"&&row.order_public_no===orderA.public_no);
  assert.deepEqual((await sampleActions()).map((row:{id:string})=>row.id),[replacementItemId]);
  for(const selectors of [{item_id:wrongItemId},{expected_item_id:randomUUID()},
    {expected_item_id:posA.id,item_id:wrongItemId},{sample_label:"not-the-current-label"},{sample_label:""}]) {
    const rejected=await c.fetch(`/orders/${orderA.id}/mismatch-response`,{
      ...selectors,decision:"proceed_as_received",
    },"POST",422);
    assert.equal(rejected.error.code,"MISMATCH_NOT_FOUND");
  }
  const pending=(await c.fetch(`/orders/${orderA.id}/scope-revisions`)).positions.find((r:{id:string})=>r.id===posA.id);
  assert.equal(pending.item_id,replacementItemId);
  assert.equal(pending.mismatch_pending,true);
  assert.equal((await sampleActions()).length,1);
  const respProceed=await c.fetch(`/orders/${orderA.id}/mismatch-response`,{
    item_id:replacementItemId,
    expected_item_id:posA.id,
    decision:"proceed_as_received",
    note:"Dark Navy is fine, please proceed with inspection",
  });
  assert.equal(respProceed.state,"queued");
  assert.equal((await sampleActions()).length,0);
  const reviewed=(await c.fetch(`/orders/${orderA.id}/scope-revisions`)).positions.find((r:{id:string})=>r.id===posA.id);
  assert.equal(reviewed.identity_state,"identified");
  assert.equal(reviewed.mismatch_pending,false);
  assert.equal(reviewed.declared_fields.accepted_mismatch,true);
  assert.equal(reviewed.declared_fields.mismatch_note,"Shade is slightly darker navy than description");

  // 3. TASK-064 & T32: Hold & resume on a queued order extends sla_due_at by the hold duration
  const beforeHold=await c.fetch(`/orders/${orderA.id}`);
  assert(beforeHold.sla_due_at);
  await receiving.fetch(`/staff/orders/${orderA.id}/hold`,{reason:"Temporary equipment calibration check"});
  // Backdate held_at by 2 hours in DB to verify deterministic SLA extension
  await pool.query("update orders set held_at=now()-interval '2 hours' where id=$1",[orderA.id]);
  const resumed=await receiving.fetch(`/staff/orders/${orderA.id}/resume`,{reason:"Calibration verified"});
  assert.equal(resumed.state,"queued");
  const afterResume=await c.fetch(`/orders/${orderA.id}`);
  const deltaMs=new Date(afterResume.sla_due_at).valueOf()-new Date(beforeHold.sla_due_at).valueOf();
  assert(deltaMs>=7100_000,"Expected sla_due_at to be extended by ~2 hours after hold/resume");

  // 4. TASK-063 & T47: 3-to-2 comparison conversion (三改二差额只退一次，迟到件仍可追踪)
  const cmp3Offer=cat.find((o:{sku_code:string})=>o.sku_code==="apparel-compare-3");
  const {draft:cmpOrder}=await createAndPay(
    c,
    [{
      category_id:cmp3Offer.category_id,
      offer_id:cmp3Offer.offer_id,
      quantity:3,
      items:[
        {sample_code:"CMP-A",size_label:"M",color_declared:"Black"},
        {sample_code:"CMP-B",size_label:"M",color_declared:"Black"},
        {sample_code:"CMP-C",size_label:"M",color_declared:"Black"},
      ],
    }],
    terms
  );
  // Extend sample arrival window (POST /orders/{id}/extend)
  const extRes=await c.fetch(`/orders/${cmpOrder.id}/extend`,{
    revision:(await c.fetch(`/orders/${cmpOrder.id}`)).revision,
    extend_days:5,
    reason:"Supplier C delayed dispatch by 5 days",
  });
  assert(extRes.extended_until);
  assert.equal(extRes.sla_due_at,null);

  // Check in 2 items for CMP-A and CMP-B; CMP-C has not arrived yet
  const cmpWaybill="YTO"+randomUUID().slice(0,8).toUpperCase();
  const cmpAdvice=await c.fetch("/me/parcels",{
    address_id:registration.warehouse_address.id,tracking_no:cmpWaybill,carrier_code:"yto",order_ids:[cmpOrder.id],
  },"POST",201);
  const cmpPkg=await receiving.fetch("/staff/intake/check-in",{
    tracking_no:cmpWaybill,advice_id:cmpAdvice.id,carrier_code:"yto",outer_media_ids:[await receiving.photo("intake_outer")],
  },"POST",201);
  const cmpCode1=newSampleCode();
  const cmpCode2=newSampleCode();
  const cmpUnpacked=await receiving.fetch(`/staff/packages/${cmpPkg.id}/items`,{
    revision:cmpPkg.revision,
    items:[{code:cmpCode1,location_id:r01.id},{code:cmpCode2,location_id:r01.id}],
  },"POST",201);
  await completeRecordedParcel(receiving,cmpPkg.id,cmpUnpacked,2);
  const cmpPositions=(await receiving.fetch("/staff/items/by-code?"+new URLSearchParams({code:cmpCode1}))).positions
    .filter((p:{public_no:string})=>p.public_no===cmpOrder.public_no);
  assert.equal(cmpPositions.length,3);
  await receiving.fetch(`/staff/items/${cmpUnpacked.item_ids[0]}/assign`,{
    revision:1,order_line_id:cmpPositions[0].order_line_id,expected_item_id:cmpPositions[0].id,evidence_ids:[await receiving.photo("label_photo")],
  });
  await receiving.fetch(`/staff/items/${cmpUnpacked.item_ids[1]}/assign`,{
    revision:1,order_line_id:cmpPositions[1].order_line_id,expected_item_id:cmpPositions[1].id,evidence_ids:[await receiving.photo("label_photo")],
  });

  assert.equal((await c.fetch(`/orders/${cmpOrder.id}`)).state,"awaiting_samples");
  // Convert 3-to-2 by dropping the 3rd unreceived position (cmpPositions[2])
  const conv=await c.fetch(`/orders/${cmpOrder.id}/convert-to-two`,{
    expected_item_id:cmpPositions[2].id,
    reason:"Sample C is delayed; proceed with 2-item comparison",
  });
  assert.equal(conv.state,"queued"); // 2 retained items are already identified -> immediately enters queued!
  assert.equal(conv.adjustment_cents,-2000); // $59 - $79 = -$20.00
  assert(conv.refund_ticket_id);

  // Attempting convert-to-two a second time is rejected (差额只退一次)
  const convAgain=await c.fetch(`/orders/${cmpOrder.id}/convert-to-two`,{
    expected_item_id:cmpPositions[2].id,
  },"POST",409);
  assert.equal(convAgain.error.code,"CONVERT_TO_TWO_UNAVAILABLE");

  // 5. TASK-063 & T84/T108: Upward scope revision requires supplemental payment before activating new positions; stale supplemental payment cannot activate old scope
  const {draft:upOrder}=await createAndPay(
    c,
    [{category_id:inspOffer.category_id,offer_id:inspOffer.offer_id,quantity:2}],
    terms
  );
  const upScopeView=await c.fetch(`/orders/${upOrder.id}/scope-revisions`);
  const upPosIds=upScopeView.positions.map((p:{id:string})=>p.id);
  const lineId=upScopeView.positions[0].line_id;

  // Propose adding 1 extra item (+$29.00)
  const upProp=await c.fetch(`/orders/${upOrder.id}/scope-additions`,{
    revision:upScopeView.order.revision,
    reason:"Add 1 extra sample sent by seller in the same box",
    positions:upPosIds,
    additions:[{order_line_id:lineId,count:1,declared_fields:[{sample_code:"EXTRA-03",size_label:"L",color_declared:"Black"}]}],
  },"POST",201);
  assert.equal(upProp.adjustment_cents,2900);

  const upAccepted=await c.fetch(`/scope-revisions/${upProp.scope_revision_id}/accept`,{revision:upProp.revision});
  assert.equal(upAccepted.state,"awaiting_supplemental_payment");

  // Before paying the supplemental charge, positions count in scope is still 2
  const afterAcceptView=await c.fetch(`/orders/${upOrder.id}/scope-revisions`);
  assert.equal(afterAcceptView.positions.filter((p:{in_scope:boolean})=>p.in_scope).length,2);
  const suppCharge=afterAcceptView.proposals[0].supplemental_charge;
  assert(suppCharge && !suppCharge.paid);

  // Pay supplemental charge -> activates the 3rd position and resolves scope_payment_pending block!
  const suppCheckout=await c.fetch(`/charges/${suppCharge.id}/checkout`,{quote_revision:suppCharge.quote_revision});
  await c.fetch(new URL(suppCheckout.checkout_url).pathname,{});
  const afterSuppPayView=await c.fetch(`/orders/${upOrder.id}/scope-revisions`);
  assert.equal(afterSuppPayView.positions.filter((p:{in_scope:boolean})=>p.in_scope).length,3);
});

test("inspection workbench: SLA queue, scan switching, multi-component suit, retry measurement policy, shots isolation, step timings, offline conflict, and completeness (TASK-066 to TASK-075)",async()=>{
  const {c,terms}=await signCustomer();
  const receiving=await staffLogin("receiving");
  const inspector=await staffLogin("inspector");
  const reviewer=await staffLogin("reviewer");
  const admin=await staffLogin("admin");

  const desk=await receiving.fetch("/staff/desk");
  const locId=(desk.locations.find((l:{code:string})=>l.code==="R-01")??desk.locations[0]).id as string;

  // Create & publish a multi-component suit template with measurement_policy, derived circumference, parts, and component shots
  const adminDeskData=await admin.fetch("/staff/admin/desk");
  const apparelCat=adminDeskData.categories.find((cat:{slug:string})=>cat.slug==="apparel")!;
  const inspectService=adminDeskData.services.find((s:{code:string})=>s.code==="inspection")!;
  const capId=adminDeskData.capabilities[0].id as string;

  const suitTplContent={
    components:[
      {id:"top",code:"Top (上装)"},
      {id:"bottom",code:"Bottom (下装)"},
    ],
    measure_conditions:"Lay flat on a clean table without stretching.",
    measurement_policy:{
      attempts:2,
      extra_attempt_on_difference:true,
      threshold_by_unit:{cm:0.5,g:1},
    },
    checks:[
      {
        key:"waist_flat",
        label:"Flat width",
        zh:"平铺宽度",
        type:"number",
        unit:"cm",
        method:"Measure flat width with steel tape",
        required:true,
        evidence:true,
        diagram:"leggings.svg#waist",
        derived:{circumference_cm:"value*2"},
      },
      {
        key:"garment_weight",
        label:"Garment weight",
        zh:"整件克重",
        type:"number",
        unit:"g",
        method:"Electronic scale 1g",
        required:true,
        evidence:false,
      },
      {
        key:"stitch_defects",
        label:"Skipped or open stitches",
        zh:"跳线或开线",
        type:"boolean",
        method:"Visual observation",
        required:true,
        evidence:false,
        parts:["front","back","waistband","crotch","hem"],
      },
      {
        key:"pocket_check",
        label:"Pocket lining check",
        zh:"口袋内衬检查",
        type:"boolean",
        method:"Visual observation",
        required:true,
        evidence:false,
        applies_if:{"attributes.has_pocket":true},
      },
    ],
    shots:[
      {code:"front_full",name:"Front full length",zh:"正面全身照",required:true},
    ],
  };

  const suitTpl=await inspector.fetch("/staff/admin/templates",{
    template_key:"apparel-sports-set-test-"+randomUUID().slice(0,8),
    category_id:apparelCat.id,
    service_type_id:inspectService.id,
    capability_ids:[capId],
    content:suitTplContent,
  });
  await reviewer.fetch(`/staff/admin/templates/${suitTpl.id}/publish`,{});

  const suitSku="apparel-suit-test-"+randomUUID().slice(0,6);
  const suitOffer=await admin.fetch("/staff/admin/offers",{
    sku_code:suitSku,
    service_type_id:inspectService.id,
    category_id:apparelCat.id,
    template_version_id:suitTpl.id,
    title:{en:"Sports set inspection","zh-CN":"运动套装逐件检查"},
    enabled:true,
  });
  await admin.seedArchivedTariff(suitSku,{minimum:1,maximum:30,unit_cents:3900,business_days:3,demo:true});

  // Create a 2-item standard inspection order on the suit SKU (with has_pocket: false so pocket_check is auto NOT_APPLICABLE)
  const {draft:suitOrder}=await createAndPay(
    c,
    [{
      category_id:apparelCat.id,
      offer_id:suitOffer.id,
      quantity:2,
      attributes:{has_pocket:false},
      items:[
        {sample_code:"SUIT-1",size_label:"M",color_declared:"Black"},
        {sample_code:"SUIT-2",size_label:"M",color_declared:"Navy"},
      ],
    }],
    terms
  );

  const addr=(await c.fetch("/me/receiving-address")).warehouse_address.id as string;
  const suitTrk="SF"+randomUUID().replaceAll("-","").slice(0,10).toUpperCase();
  const suitAdv=await c.fetch("/me/parcels",{address_id:addr,carrier_code:"sf",tracking_no:suitTrk,order_ids:[suitOrder.id]},"POST",201);
  const suitPkg=await receiving.fetch("/staff/intake/check-in",{
    tracking_no:suitTrk,carrier_code:"sf",advice_id:suitAdv.id,weight_g:920,outer_media_ids:[await receiving.photo("intake_outer")],
  },"POST",201);
  const suitCode1=newSampleCode();
  const suitCode2=newSampleCode();
  const suitItems=await receiving.fetch(`/staff/packages/${suitPkg.id}/items`,{
    revision:suitPkg.revision,
    items:[
      {code:suitCode1,location_id:locId},
      {code:suitCode2,location_id:locId},
    ],
  },"POST",201);

  await completeRecordedParcel(receiving,suitPkg.id,suitItems,2);
  const suitPos=(await receiving.fetch("/staff/items/by-code?"+new URLSearchParams({code:suitCode1}))).positions
    .filter((p:{public_no:string})=>p.public_no===suitOrder.public_no);
  assert.equal(suitPos.length,2);

  await receiving.fetch(`/staff/items/${suitItems.item_ids[0]}/identify`,{
    revision:1,order_line_id:suitPos[0].order_line_id,expected_item_id:suitPos[0].id,matches_advice:true,media_ids:[await receiving.photo("label_photo")],
  });
  const id2=await receiving.fetch(`/staff/items/${suitItems.item_ids[1]}/identify`,{
    revision:1,order_line_id:suitPos[1].order_line_id,expected_item_id:suitPos[1].id,matches_advice:true,media_ids:[await receiving.photo("label_photo")],
  });
  assert.equal(id2.order_state,"queued");

  // 1. TASK-066 & TASK-067: Scan lookup by item code S-... and sibling_tasks list
  const lookup1=await inspector.fetch("/staff/inspection-tasks/lookup?"+new URLSearchParams({code:suitCode1,order_id:suitOrder.id}));
  const lookup2=await inspector.fetch("/staff/inspection-tasks/lookup?"+new URLSearchParams({code:suitCode2,order_id:suitOrder.id}));
  assert.notEqual(lookup1.task_id,lookup2.task_id);
  assert.equal(lookup1.item_code,suitCode1);
  assert.equal(lookup2.item_code,suitCode2);

  // PAGE-H08: a real hold blocks both the queue action and direct claim. Supervisors stay read-only.
  const taskId=lookup1.task_id as string;
  const queueRow=async (client:Client,id:string)=>(await client.fetch("/staff/desk")).tasks.find(row=>row.id===id);
  const beforeClaim=await queueRow(inspector,taskId);
  assert.equal(beforeClaim.can_claim,true);
  assert.equal(beforeClaim.can_resume,false);
  assert.equal(typeof beforeClaim.sla_remaining_minutes,"number");
  assert.equal((await queueRow(reviewer,taskId)).can_claim,false);
  await reviewer.fetch(`/staff/inspection-tasks/${taskId}/start`,{revision:lookup1.revision},"POST",403);
  await receiving.fetch(`/staff/orders/${suitOrder.id}/hold`,{reason:"Check workbench readiness before inspection"});
  const blocked=await queueRow(inspector,taskId);
  assert.equal(blocked.blocked,true);
  assert.equal(blocked.can_claim,false);
  assert(blocked.order_blocks.length>0||blocked.order_state==="on_hold");
  await inspector.fetch(`/staff/inspection-tasks/${taskId}/start`,{revision:lookup1.revision},"POST",409);
  await receiving.fetch(`/staff/orders/${suitOrder.id}/resume`,{reason:"Ready to inspect"});
  assert.equal((await queueRow(inspector,taskId)).can_claim,true);
  const started=await inspector.fetch(`/staff/inspection-tasks/${taskId}/start`,{revision:lookup1.revision});
  assert.equal(started.state,"IN_PROGRESS");

  // Concurrency guard: claiming an already-started task fails with 409
  await inspector.fetch(`/staff/inspection-tasks/${taskId}/start`,{revision:started.revision},"POST",409);

  const detail1=await inspector.fetch(`/staff/inspection-tasks/${taskId}`);
  assert.equal(detail1.sibling_tasks.length,2);
  assert.deepEqual(detail1.components.map((m:{id:string})=>m.id),["top","bottom"]);
  // Rule O3: pocket_check (applies_if has_pocket: true) was automatically seeded as NOT_APPLICABLE on both top and bottom!
  const autoNa=detail1.results.filter((r:{item_key:string;status:string;is_final:boolean})=>r.item_key==="pocket_check" && r.status==="NOT_APPLICABLE" && r.is_final);
  assert.equal(autoNa.length,2);

  // 2. TASK-072: Record step timings for prep & measure
  const stepStart=await inspector.fetch(`/staff/inspection-tasks/${taskId}/steps`,{step_code:"measure",action:"start"});
  assert.equal(stepStart.step_code,"measure");
  const stepStop=await inspector.fetch(`/staff/inspection-tasks/${taskId}/steps`,{step_code:"measure",action:"stop"});
  assert(stepStop.ended_at);

  // 3. TASK-068 & TASK-069 (T16, T48): Record 2 attempts on top.waist_flat that exceed 0.5cm threshold (32.0cm vs 33.2cm -> diff 1.2cm)
  const topWaistPhoto=await inspector.photo("shot");
  let taskRev=started.revision as number;
  const afterTwoAttempts=await inspector.fetch(`/staff/inspection-tasks/${taskId}/results`,{
    revision:taskRev,
    results:[
      {item_key:"waist_flat",component:"top",attempt:1,status:"RECORDED",method:"Measure flat width with steel tape",typed_value:32.0,unit:"cm",is_final:true,evidence_ids:[topWaistPhoto]},
      {item_key:"waist_flat",component:"top",attempt:2,status:"RECORDED",method:"Measure flat width with steel tape",typed_value:33.2,unit:"cm",is_final:true},
    ],
  },"PUT");
  taskRev=afterTwoAttempts.revision;

  // Completeness check must flag top.waist_flat as needing a 3rd retry measurement!
  const compAfter2=await inspector.fetch(`/staff/inspection-tasks/${taskId}/completeness`);
  assert.equal(compAfter2.ok,false);
  assert(compAfter2.missing.some((m:{component:string;code:string;hint:string})=>m.component==="top" && m.code==="waist_flat" && m.hint.includes("3rd attempt")));

  // Record 3rd attempt on top.waist_flat (32.3cm -> diff with attempt 1 is 0.3cm <= 0.5cm -> attempt 1 (32.0cm, derived_circumference 64) wins!)
  const afterThreeAttempts=await inspector.fetch(`/staff/inspection-tasks/${taskId}/results`,{
    revision:taskRev,
    results:[
      {item_key:"waist_flat",component:"top",attempt:3,status:"RECORDED",method:"Measure flat width with steel tape",typed_value:32.3,unit:"cm",is_final:true},
    ],
  },"PUT");
  taskRev=afterThreeAttempts.revision;

  const detailAfter3=await inspector.fetch(`/staff/inspection-tasks/${taskId}`);
  const topWaistFinal=detailAfter3.results.find((r:{item_key:string;component:string;is_final:boolean})=>r.item_key==="waist_flat" && r.component==="top" && r.is_final);
  assert.equal(topWaistFinal.attempt,1);
  assert.equal(topWaistFinal.typed_value,32);
  assert.equal(topWaistFinal.details.derived_circumference,64);

  // 4. TASK-071 & T48: Attempting to reuse topWaistPhoto on bottom.waist_flat is rejected with EVIDENCE_MISMATCH!
  const reuseErr=await inspector.fetch(`/staff/inspection-tasks/${taskId}/results`,{
    revision:taskRev,
    results:[
      {item_key:"waist_flat",component:"bottom",attempt:1,status:"RECORDED",method:"Measure flat width with steel tape",typed_value:34.0,unit:"cm",is_final:true,evidence_ids:[topWaistPhoto]},
    ],
  },"PUT",409);
  assert.equal(reuseErr.error.code,"EVIDENCE_MISMATCH");

  // 5. TASK-070 (T17): OBSERVED_ISSUE without photo is rejected (422 EVIDENCE_REQUIRED); with invalid part_code is rejected (422 RESULT_INVALID)
  const noPhotoIssue=await inspector.fetch(`/staff/inspection-tasks/${taskId}/results`,{
    revision:taskRev,
    results:[
      {item_key:"stitch_defects",component:"top",attempt:1,status:"OBSERVED_ISSUE",method:"Visual observation",is_final:true,reason:"Open seam",details:{severity:"attention",part_code:"crotch"}},
    ],
  },"PUT",422);
  assert.equal(noPhotoIssue.error.code,"EVIDENCE_REQUIRED");

  const defectPhoto=await inspector.photo("shot");
  const badPartIssue=await inspector.fetch(`/staff/inspection-tasks/${taskId}/results`,{
    revision:taskRev,
    results:[
      {item_key:"stitch_defects",component:"top",attempt:1,status:"OBSERVED_ISSUE",method:"Visual observation",is_final:true,reason:"Open seam",details:{severity:"attention",part_code:"invalid_part"},evidence_ids:[defectPhoto]},
    ],
  },"PUT",422);
  assert.equal(badPartIssue.error.code,"RESULT_INVALID");

  // Complete remaining checks on top & bottom (including 3 uncertain attempts on bottom.garment_weight -> median 205g with reason)
  const bottomWaistPhoto=await inspector.photo("shot");
  const savedAllChecks=await inspector.fetch(`/staff/inspection-tasks/${taskId}/results`,{
    revision:taskRev,
    results:[
      {item_key:"garment_weight",component:"top",attempt:1,status:"RECORDED",method:"Electronic scale 1g",typed_value:180,unit:"g",is_final:true},
      {item_key:"garment_weight",component:"top",attempt:2,status:"RECORDED",method:"Electronic scale 1g",typed_value:181,unit:"g",is_final:false},
      {item_key:"stitch_defects",component:"top",attempt:1,status:"OBSERVED_ISSUE",method:"Visual observation",is_final:true,reason:"Minor loose stitch at waistband",details:{severity:"attention",part_code:"waistband"},evidence_ids:[defectPhoto]},
      {item_key:"waist_flat",component:"bottom",attempt:1,status:"RECORDED",method:"Measure flat width with steel tape",typed_value:34.0,unit:"cm",is_final:true,evidence_ids:[bottomWaistPhoto]},
      {item_key:"waist_flat",component:"bottom",attempt:2,status:"RECORDED",method:"Measure flat width with steel tape",typed_value:34.2,unit:"cm",is_final:false},
      {item_key:"garment_weight",component:"bottom",attempt:1,status:"RECORDED",method:"Electronic scale 1g",typed_value:200,unit:"g",is_final:false},
      {item_key:"garment_weight",component:"bottom",attempt:2,status:"RECORDED",method:"Electronic scale 1g",typed_value:205,unit:"g",is_final:false},
      {item_key:"garment_weight",component:"bottom",attempt:3,status:"RECORDED",method:"Electronic scale 1g",typed_value:210,unit:"g",is_final:true,reason:"Thick drawstring moisture variance; median selected"},
      {item_key:"stitch_defects",component:"bottom",attempt:1,status:"NOT_OBSERVED",method:"Visual observation",is_final:true},
    ],
  },"PUT");
  taskRev=savedAllChecks.revision;

  // 6. TASK-071 & TASK-075 (T15, T18, T48): Upload top front_full shot, try reusing it for bottom front_full (rejected), verify missing bottom front_full blocks submitTask!
  const topShotPhoto=await inspector.photo("shot");
  const afterTopShot=await inspector.fetch(`/staff/inspection-tasks/${taskId}/shots`,{
    revision:taskRev,component:"top",shot_code:"front_full",media_id:topShotPhoto,
  });
  taskRev=afterTopShot.revision;

  const shotReuseErr=await inspector.fetch(`/staff/inspection-tasks/${taskId}/shots`,{
    revision:taskRev,component:"bottom",shot_code:"front_full",media_id:topShotPhoto,
  },"POST",409);
  assert.equal(shotReuseErr.error.code,"EVIDENCE_MISMATCH");

  const compMissingBottomShot=await inspector.fetch(`/staff/inspection-tasks/${taskId}/completeness`);
  assert.equal(compMissingBottomShot.ok,false);
  assert.equal(compMissingBottomShot.missing.length,1);
  assert.equal(compMissingBottomShot.missing[0].component,"bottom");
  assert.equal(compMissingBottomShot.missing[0].code,"front_full");

  const submitBlocked=await inspector.fetch(`/staff/inspection-tasks/${taskId}/submit`,{revision:taskRev},"POST",409);
  assert.equal(submitBlocked.error.code,"INSPECTION_INCOMPLETE");

  // 7. TASK-074 (T41): Stale offline revision conflict returns 409 VERSION_CONFLICT; uploading bottom front_full with fresh revision succeeds and allows submitTask!
  const staleConflict=await inspector.fetch(`/staff/inspection-tasks/${taskId}/results`,{
    revision:1,
    results:[{item_key:"stitch_defects",component:"bottom",attempt:1,status:"NOT_OBSERVED",method:"Visual observation",is_final:true}],
  },"PUT",409);
  assert.equal(staleConflict.error.code,"VERSION_CONFLICT");

  const bottomShotPhoto=await inspector.photo("shot");
  const afterBottomShot=await inspector.fetch(`/staff/inspection-tasks/${taskId}/shots`,{
    revision:taskRev,component:"bottom",shot_code:"front_full",media_id:bottomShotPhoto,
  });
  taskRev=afterBottomShot.revision;

  const compOk=await inspector.fetch(`/staff/inspection-tasks/${taskId}/completeness`);
  assert.equal(compOk.ok,true);
  assert.deepEqual(compOk.missing,[]);

  const submittedTask=await inspector.fetch(`/staff/inspection-tasks/${taskId}/submit`,{revision:taskRev});
  assert.equal(submittedTask.state,"SUBMITTED");

  // Two distinct active inspectors submit the same second task revision at once.
  const secondId=randomUUID(),secondEmail=`queue-${secondId}@qcw.test`;
  await pool.query("insert into users(id,display_name,locale,status) values($1,'Queue Inspector','zh-CN','active')",[secondId]);
  await pool.query("insert into user_emails(user_id,original_email,normalized_email,verified_at,is_primary,login_enabled) values($1,$2::text,($2::text)::citext,now(),true,true)",[secondId,secondEmail]);
  await pool.query(`insert into auth_identities(user_id,email_id,provider,issuer,subject,status,linked_at)
    select user_id,id,'email_otp','qcwarehouse',id::text,'active',now() from user_emails where user_id=$1`,[secondId]);
  await pool.query("insert into staff_roles(user_id,role) values($1,'inspector')",[secondId]);
  const second=new Client();
  assert.equal((await second.login(secondEmail)).kind,"staff");
  const actors=[inspector,second];
  const path=`/staff/inspection-tasks/${lookup2.task_id}`;
  const claims=await Promise.allSettled(actors.map(a=>a.fetch(path+"/start",{revision:lookup2.revision})));
  const winnerIndex=claims.findIndex(r=>r.status==="fulfilled");
  assert.equal(claims.filter(r=>r.status==="fulfilled").length,1);
  const denied=claims[1-winnerIndex];
  assert(denied.status==="rejected"&&denied.reason instanceof assert.AssertionError);
  assert.equal(denied.reason.actual,409);
  assert.match(denied.reason.message,/VERSION_CONFLICT/);
  const winner=actors[winnerIndex],loser=actors[1-winnerIndex];
  const winnerRow=await queueRow(winner,lookup2.task_id);
  assert.equal(winnerRow.can_resume,true);
  assert.equal(winnerRow.can_claim,false);
  const loserRow=await queueRow(loser,lookup2.task_id);
  assert.equal(loserRow.assigned_elsewhere,true);
  assert.equal(loserRow.can_resume,false);
  assert.equal(loserRow.can_claim,false);
  assert.equal((await loser.fetch(path)).can_resume,false);
  assert.equal((await reviewer.fetch(path)).can_resume,false);
  const continued=await winner.fetch(path);
  assert.equal(continued.can_resume,true);
  assert.equal(continued.revision,lookup2.revision+1);
  assert.equal(continued.assignee_id,winnerRow.assignee_id);
  assert.equal((await winner.fetch(`/staff/orders/${suitOrder.public_no}/inspection`)).recommended_task_id,lookup2.task_id);
});

test("report review, wording guard, English translation review, comparison diffs, tolerance display, PDF retry recovery, and report dispute case (TASK-076 to TASK-085, TASK-161)",async()=>{
  const {c,terms}=await signCustomer();
  const receiving=await staffLogin("receiving");
  const inspector=await staffLogin("inspector");
  const reviewer=await staffLogin("reviewer");

  const desk=await receiving.fetch("/staff/desk");
  const locId=(desk.locations.find((l:{code:string})=>l.code==="R-01")??desk.locations[0]).id as string;
  const cat=await c.fetch("/catalog");
  const compareOffer=cat.offers.find((o:{service:string})=>o.service==="compare")!;

  // Create a 2-sample comparison order WITHOUT customer tolerance (T23)
  const {draft}=await createAndPay(
    c,
    [{
      category_id:compareOffer.category_id,
      offer_id:compareOffer.offer_id,
      quantity:2,
      attributes:{name:"Compare Hoodie Set",size_label:"L"},
    }],
    terms
  );

  // Check in 2 items and identify them onto the comparison order
  const addr=(await c.fetch("/me/receiving-address")).warehouse_address.id as string;
  const trk="SF"+randomUUID().replaceAll("-","").slice(0,10).toUpperCase();
  const adv=await c.fetch("/me/parcels",{address_id:addr,carrier_code:"sf",tracking_no:trk,order_ids:[draft.id]},"POST",201);
  const pkg=await receiving.fetch("/staff/intake/check-in",{
    tracking_no:trk,carrier_code:"sf",advice_id:adv.id,weight_g:900,outer_media_ids:[await receiving.photo("intake_outer")],
  },"POST",201);
  const code1=newSampleCode();
  const code2=newSampleCode();
  const intake=await receiving.fetch(`/staff/packages/${pkg.id}/items`,{
    revision:pkg.revision,
    items:[
      {code:code1,location_id:locId},
      {code:code2,location_id:locId},
    ],
  },"POST",201);
  await completeRecordedParcel(receiving,pkg.id,intake,2);
  const positions=(await receiving.fetch("/staff/items/by-code?"+new URLSearchParams({code:code1}))).positions
    .filter((p:{public_no:string})=>p.public_no===draft.public_no);
  assert.equal(positions.length,2);
  await receiving.fetch(`/staff/items/${intake.item_ids[0]}/identify`,{
    revision:1,order_line_id:positions[0].order_line_id,expected_item_id:positions[0].id,matches_advice:true,media_ids:[await receiving.photo("label_photo")],
  });
  await receiving.fetch(`/staff/items/${intake.item_ids[1]}/identify`,{
    revision:1,order_line_id:positions[1].order_line_id,expected_item_id:positions[1].id,matches_advice:true,media_ids:[await receiving.photo("label_photo")],
  });

  const staffTasks=(await inspector.fetch("/staff/desk")).tasks.filter((t:{public_no:string})=>t.public_no===draft.public_no);
  assert.equal(staffTasks.length,1);
  const [t1]=staffTasks;
  const started=await inspector.fetch(`/staff/inspection-tasks/${t1.id}/start`,{revision:t1.revision});
  const view=await inspector.fetch(`/staff/inspection-tasks/${t1.id}`);
  assert.equal(view.components.length,2);
  const [compA,compB]=view.components.map((m:{id:string})=>m.id);
  const numCheck=view.content.checks.find((ch:{type:string})=>ch.type==="number")!;
  const boolCheck=view.content.checks.find((ch:{key:string})=>ch.key!==numCheck.key) ?? view.content.checks[0];

  // 1. TASK-077 (T19): Subjective/certification forbidden wording is rejected with 422 FORBIDDEN_WORDING
  const forbiddenErr=await inspector.fetch(`/staff/inspection-tasks/${t1.id}/results`,{
    revision:started.revision,
    results:[{
      item_key:boolCheck.key,
      component:compA,
      attempt:1,
      status:"OBSERVED_ISSUE",
      method:boolCheck.method,
      reason:"This item is 100% authentic and Factory A is better.",
      evidence_ids:[await inspector.photo("shot")],
      is_final:true,
    }],
  },"PUT",422);
  assert.equal(forbiddenErr.error.code,"FORBIDDEN_WORDING");

  // 2. Record valid results on compA and compB (numCheck on compB is NOT_TESTED -> missing value for T24, plus Chinese reason on boolCheck for T82)
  const resultsPayload=[];
  for(const ch of view.content.checks) {
    if(ch.key===numCheck.key) {
      resultsPayload.push({
        item_key:ch.key,component:compA,attempt:1,status:"RECORDED",typed_value:70.0,
        ...(ch.unit?{unit:ch.unit}:{}),
        method:ch.method,evidence_ids:[await inspector.photo("shot")],is_final:true,
      });
      resultsPayload.push({
        item_key:ch.key,component:compB,attempt:1,status:"NOT_TESTED",reason:"Drawstring sealed by seller tag",
        method:ch.method,is_final:true,
      });
    } else if(ch.key===boolCheck.key) {
      resultsPayload.push({
        item_key:ch.key,component:compA,attempt:1,status:"RECORDED",typed_value:ch.type==="boolean"?true:ch.type==="number"?50:"OK",
        ...(ch.unit?{unit:ch.unit}:{}),
        method:ch.method,evidence_ids:[await inspector.photo("shot")],is_final:true,
      });
      resultsPayload.push({
        item_key:ch.key,component:compB,attempt:1,status:"OBSERVED_ISSUE",reason:"袖口处有明显跳线大约2厘米",
        method:ch.method,evidence_ids:[await inspector.photo("shot")],is_final:true,
      });
    } else {
      for(const comp of [compA,compB]) {
        resultsPayload.push({
          item_key:ch.key,component:comp,attempt:1,status:"RECORDED",
          typed_value:ch.type==="boolean"?true:ch.type==="number"?50:"OK",
          ...(ch.unit?{unit:ch.unit}:{}),
          method:ch.method,evidence_ids:[await inspector.photo("shot")],is_final:true,
        });
      }
    }
  }
  const rSaved=await inspector.fetch(`/staff/inspection-tasks/${t1.id}/results`,{
    revision:started.revision,
    results:resultsPayload,
  },"PUT");
  await inspector.fetch(`/staff/inspection-tasks/${t1.id}/submit`,{revision:rSaved.revision});

  // 3. Submit report candidate
  const ordReady=await c.fetch(`/orders/${draft.id}`);
  const repSub=await inspector.fetch(`/staff/orders/${draft.id}/report/submit`,{
    revision:ordReady.revision,
    task_ids:[t1.id],
  });
  assert.equal(repSub.state,"submitted");

  // 4. TASK-078 (T20): Self-review by inspector is forbidden
  const selfRevErr=await inspector.fetch(`/staff/reports/${repSub.id}/approve`,{
    revision:1,checklist:["reviewed_en","evidence_checked"],
  },"POST",403);
  assert.ok(["FORBIDDEN","SELF_REVIEW_FORBIDDEN"].includes(selfRevErr.error.code));

  // 5. TASK-161 (T82): Approving while untranslated Chinese remains in customer-facing reason is rejected with 422 ENGLISH_TRANSLATION_REQUIRED
  const zhApproveErr=await reviewer.fetch(`/staff/reports/${repSub.id}/approve`,{
    revision:1,checklist:["reviewed_en","evidence_checked"],
  },"POST",422);
  assert.equal(zhApproveErr.error.code,"ENGLISH_TRANSLATION_REQUIRED");

  // Translate candidate report reason to English via PATCH /staff/reports/{id}/candidate
  const staffRep=await reviewer.fetch(`/staff/reports/${repSub.id}`);
  const defectIdx=staffRep.snapshot.sections[0].results.findIndex((r:{item_key:string;status:string})=>r.item_key===boolCheck.key&&r.status==="OBSERVED_ISSUE");
  const translated=await reviewer.fetch(`/staff/reports/${repSub.id}/candidate`,{
    revision:staffRep.revision,
    translations:[{
      section:0,
      result:defectIdx,
      reason_en:"Visible skipped stitch approximately 2 cm at right cuff",
    }],
  },"PATCH");
  assert.equal(translated.revision,staffRep.revision+1);

  // Now approveReport succeeds and worker renders & publishes PDF!
  const approved=await reviewCandidate(reviewer,`/staff/reports/${repSub.id}`,translated.revision);
  assert.equal(approved.state,"qa_approved");
  for(let i=0;i<50;i++){if(!await workOnce())break;}

  // 6. TASK-081, TASK-082 (T23, T24): Read published report, verify no within_tolerance when customer omitted tolerance, and verify comparison diff is "—" when a sample is NOT_TESTED
  const pubReport=await c.fetch(`/orders/${draft.id}/report`);
  assert.equal(pubReport.state,"published");
  assert.equal(pubReport.version,1);
  const sec0=pubReport.snapshot.sections[0];
  assert.equal(sec0.summary.expected_count,2);
  assert.equal(sec0.summary.checked_count,2);
  assert.equal(sec0.summary.issue_count,1);
  for(const res of sec0.results) {
    assert.equal(res.within_tolerance,undefined,"within_tolerance must be omitted when customer did not provide tolerance (T23)");
  }
  const lenDiff=sec0.comparison.diffs.find((d:{point_code:string})=>d.point_code===numCheck.key);
  assert.ok(lenDiff);
  assert.equal(lenDiff.max_minus_min,null);
  assert.equal(lenDiff.display_diff,"—");

  // 7. TASK-161 (T81): Verify signed PDF download URL generation
  const pdfMeta=await c.fetch(`/orders/${draft.id}/report/versions/1/pdf`);
  assert.equal(pdfMeta.version,1);
  assert.ok(pdfMeta.url.includes("/api/v1/orders/"));
  const file=await c.fetch(pdfMeta.url.split("/api/v1")[1]);
  assert.match(file.disposition,/^attachment; filename="[A-Z0-9-]+-v1\.pdf"$/i);
  assert.equal(createHash("sha256").update(file.pdf).digest("hex"),
    (await pool.query("select pdf_sha256 from report_versions where id=$1",[repSub.id])).rows[0].pdf_sha256);

  // 8. TASK-084: Customer opens a report dispute linked to version 1 and checkpoint boolCheck.key
  const disputeItem=sec0.results[defectIdx].item;
  const dispute=await c.fetch(`/orders/${draft.id}/report/disputes`,{
    version:1,
    item_code:disputeItem,
    item_key:boolCheck.key,
    message:"Please confirm whether the skipped stitch affects the inner lining seam.",
  },"POST",201);
  assert.equal(dispute.category,"measurement_dispute");
  assert.equal(dispute.details.dispute_type,"report_dispute");
  assert.equal(dispute.state,"waiting_internal");
  assert.equal(dispute.details.report_version,1);
  assert.equal(dispute.details.item_key,boolCheck.key);
  const reportId=(await pool.query("select report_id from report_versions where id=$1",[repSub.id])).rows[0].report_id;
  const amendment=await reviewer.fetch(`/staff/reports/${reportId}/amend`,{base_version:1,reason:"Correct a comparison measurement and condition result."});
  const measured=sec0.results.find((r:{item_key:string;status:string})=>r.item_key===numCheck.key&&r.status==="RECORDED");
  const missing=sec0.results.findIndex((r:{item_key:string;status:string})=>r.item_key===numCheck.key&&r.status==="NOT_TESTED");
  assert(measured&&missing>=0);
  const amendmentPath="/staff/reports/"+amendment.id;
  await reviewer.fetch(amendmentPath,{revision:amendment.revision,changes:[
    {section:0,result:missing,status:"RECORDED",typed_value:Number(measured.typed_value)+2,reason:"Corrected from the original measurement evidence."},
    {section:0,result:defectIdx,status:"RECORDED",typed_value:true,reason:"Corrected condition from the original evidence."},
  ]},"PATCH");
  const amendedSection=(await reviewer.fetch(amendmentPath)).snapshot.sections[0];
  assert.equal(amendedSection.summary.issue_count,0);
  assert.equal(amendedSection.comparison.diffs.find((d:{point_code:string})=>d.point_code===numCheck.key).max_minus_min,2);
  assert.deepEqual((await c.fetch(`/orders/${draft.id}/report/versions/1`)).snapshot.sections[0],sec0);
});

test("TASK-086..100 & TASK-160: per-item dispositions, shipping rates & calculator, manual parcel pricing, consolidation/split amendments, storage reminders, and financial reconciliation",async()=>{
  const admin=await staffLogin("admin");
  const receiving=await staffLogin("receiving");
  const {c,terms}=await signCustomer();
  const termsId=terms.find((t:{kind:string})=>t.kind==="terms")?.id ?? terms[0].id;
  const stdOffer=(await historicalTemplateRates(await c.fetch("/catalog"))).offers.find((o:{sku_code:string})=>o.sku_code==="apparel-inspection-1");

  // 1. TASK-091 & TASK-092: Publish a new shipping rate version and verify the shipping rate calculator
  const newRate=await admin.fetch("/staff/admin/shipping-rates",{
    first_weight_g:1000,first_cents:900,extra_step_g:500,extra_cents:250,handling_cents:150,
  },"POST",201);
  assert.ok(newRate.version>=2);

  const calcPreview=await admin.fetch("/staff/admin/shipping-rates/calculate",{
    rate_version_id:newRate.id,
    parcels:[{weight_g:800},{weight_g:1350}],
  });
  assert.equal(calcPreview.version,newRate.version);
  // 800g -> 900 cents; 1350g -> 900 + 1*250 = 1150 cents; handling = 150 cents -> total 2200 cents
  assert.equal(calcPreview.parcels[0].amount_cents,900);
  assert.equal(calcPreview.parcels[1].amount_cents,1150);
  assert.equal(calcPreview.handling_cents,150);
  assert.equal(calcPreview.total_cents,2200);

  // 2. Create two orders (o1 with 2 items, o2 with 1 item) plus 1 zero-order stored item for c
  const {draft:o1}=await createAndPay(c,[{category_id:stdOffer.category_id,offer_id:stdOffer.offer_id,quantity:2,attributes:{name:"STD-DISP-1"}}],terms);
  const {draft:o2}=await createAndPay(c,[{category_id:stdOffer.category_id,offer_id:stdOffer.offer_id,quantity:1,attributes:{name:"STD-DISP-2"}}],terms);
  const addr=(await c.fetch("/me/receiving-address")).warehouse_address.id as string;
  const desk=await receiving.fetch("/staff/desk");
  const locId=(desk.locations.find((l:{code:string})=>l.code==="R-01")??desk.locations[0]).id as string;

  const approvedBin=await reviewedExitBin();
  async function receiveAndIdentify(order:{id:string;public_no:string},count:number) {
    const trk="SF"+randomUUID().replaceAll("-","").slice(0,10).toUpperCase();
    const adv=await c.fetch("/me/parcels",{address_id:addr,carrier_code:"sf",tracking_no:trk,order_ids:[order.id]},"POST",201);
    const pkg=await receiving.fetch("/staff/intake/check-in",{
      tracking_no:trk,carrier_code:"sf",advice_id:adv.id,location_id:approvedBin,weight_g:900,outer_media_ids:[await receiving.photo("intake_outer")],
    },"POST",201);
    const codes=Array.from({length:count},()=>newSampleCode());
    const unpacked=await receiving.fetch(`/staff/packages/${pkg.id}/items`,{
      revision:pkg.revision,
      items:codes.map(code=>({code,location_id:locId})),
    },"POST",201);
    const pos=(await receiving.fetch("/staff/items/by-code?"+new URLSearchParams({code:codes[0]}))).positions
      .filter((p:{public_no:string})=>p.public_no===order.public_no);
    for(let i=0;i<count;i++) {
      await receiving.fetch(`/staff/items/${unpacked.item_ids[i]}/identify`,{
        revision:1,order_line_id:pos[i].order_line_id,expected_item_id:pos[i].id,matches_advice:true,media_ids:[await receiving.photo("label_photo")],
      });
    }
    const ordNow=await c.fetch(`/orders/${order.id}`);
    await c.fetch(`/orders/${order.id}/cancel`,{revision:ordNow.revision,reason:"Cancel before inspection to test item disposition"});
    return unpacked.item_ids as string[];
  }

  const [item1A,item1B]=await receiveAndIdentify(o1,2);
  const [item2A]=await receiveAndIdentify(o2,1);

  // Also check in a zero-order parcel for customer c and unpack itemZero
  const zeroTrk="SF"+randomUUID().replaceAll("-","").slice(0,10).toUpperCase();
  const zeroAdv=await c.fetch("/me/parcels",{address_id:addr,carrier_code:"sf",tracking_no:zeroTrk,order_ids:[]},"POST",201);
  const zeroPkg=await receiving.fetch("/staff/intake/check-in",{
    tracking_no:zeroTrk,carrier_code:"sf",advice_id:zeroAdv.id,weight_g:500,outer_media_ids:[await receiving.photo("intake_outer")],
  },"POST",201);
  const zeroCode=newSampleCode();
  const zeroUnpacked=await receiving.fetch(`/staff/packages/${zeroPkg.id}/items`,{
    revision:zeroPkg.revision,
    items:[{code:zeroCode,location_id:locId}],
  },"POST",201);
  const itemZero=zeroUnpacked.item_ids[0] as string;

  // 3. TASK-086, TASK-087, TASK-089, TASK-090 (T62):
  // - Forwarder disposition without member_code (or blank member_code) is rejected with 422 DESTINATION_INCOMPLETE
  const missingMember=await c.fetch(`/orders/${o1.id}/dispositions`,{
    item_id:item1A,
    action:"to_forwarder",
    terms_version_id:termsId,
    destination:{recipient:"Fwd Hub",phone:"13800001111",address:"Shenzhen Baoan Hub",member_code:"   "},
  },"POST",422);
  assert.equal(missingMember.error.code,"DESTINATION_INCOMPLETE");

  // - Request retain (storage extension for 45 days) on item1B, then cancel it before payment, then switch to return_to_seller
  const retainDisp=await c.fetch(`/orders/${o1.id}/dispositions`,{
    item_id:item1B,
    action:"retain",
    days:45,
    terms_version_id:termsId,
  },"POST",201);
  assert.ok(retainDisp.id);
  const instructionOf = async (orderId:string,itemId:string) =>
    (await c.fetch(`/orders/${orderId}`)).items.find((row:{item_id:string})=>row.item_id===itemId)?.instruction;
  assert.equal((await instructionOf(o1.id,item1B))?.can_cancel,true,"An unbatched retain request remains cancellable");

  // Duplicate active disposition on item1B is rejected with 409 ITEM_RESERVED
  const dupDisp=await c.fetch(`/orders/${o1.id}/dispositions`,{
    item_id:item1B,
    action:"return_to_seller",
    terms_version_id:termsId,
    destination:{recipient:"Seller",phone:"13900002222",address:"Hangzhou"},
    return_info:{requested_from_seller:true,customer_pays_shipping:true},
  },"POST",409);
  assert.equal(dupDisp.error.code,"ITEM_RESERVED");

  // Cancel unlocked retain disposition on item1B
  const cancelledDisp=await c.fetch(`/me/dispositions/${retainDisp.id}/cancel`,{});
  assert.equal(cancelledDisp.state,"cancelled");

  // Verified cancellation alone cannot reserve stock or authorize a parcel.
  const returnDest={recipient:"Seller Return Dept",phone:"13900002222",address:"Hangzhou Binjiang Rd"};
  const missingReview=await c.fetch(`/orders/${o1.id}/dispositions`,{
    item_id:item1B,action:"return_to_seller",terms_version_id:termsId,destination:returnDest,
    return_info:{requested_from_seller:true,customer_pays_shipping:true},
  },"POST",409);
  assert.equal(missingReview.error.code,"PRE_REPORT_EXIT_INVALID");
  assert.equal((await pool.query("SELECT FROM disposition_requests WHERE item_id=$1 AND state='requested'",[item1B])).rowCount,0);
  const cancelledReturn=await reviewCancelledItem(c,o1.id,item1B,returnDest);
  // Now item1B can be instructed to return_to_seller!
  const retDisp1B=await c.fetch(`/orders/${o1.id}/dispositions`,{
    item_id:item1B,
    action:"return_to_seller",
    terms_version_id:termsId,
    destination:{recipient:"Seller Return Dept",phone:"13900002222",address:"Hangzhou Binjiang Rd"},
    return_info:{requested_from_seller:true,customer_pays_shipping:true},
  },"POST",201);
  assert.ok(retDisp1B.id);

  // 4. TASK-160 (T76, T79, T80, T111): Consolidate item1A (order 1), item2A (order 2), and itemZero (zero-order) into a single to_forwarder batch!
  const fwdDest={recipient:"Fwd Warehouse",phone:"13800001111",address:"Shenzhen Logistics Park",member_code:"MBR-8899"};
  const approval1=await reviewCancelledItem(c,o1.id,item1A,fwdDest);
  const approval2=await reviewCancelledItem(c,o2.id,item2A,fwdDest);
  const disp1A=await c.fetch(`/orders/${o1.id}/dispositions`,{
    item_id:item1A,action:"to_forwarder",terms_version_id:termsId,destination:fwdDest,
  },"POST",201);
  const disp2A=await c.fetch(`/orders/${o2.id}/dispositions`,{
    item_id:item2A,action:"to_forwarder",terms_version_id:termsId,destination:fwdDest,
  },"POST",201);
  const dispZero=await c.fetch(`/me/items/${itemZero}/dispositions`,{
    action:"to_forwarder",terms_version_id:termsId,destination:fwdDest,
  },"POST",201);

  const batch=await c.fetch("/dispatch-batches",{disposition_ids:[disp1A.id,disp2A.id,dispZero.id]},"POST",201);
  assert.equal((await instructionOf(o1.id,item1A))?.can_cancel,true,"A draft batch must not hide a valid cancellation");
  const confirmedBatch=await c.fetch(`/dispatch-batches/${batch.batch_id}/confirm`,{revision:batch.revision});
  assert.equal(confirmedBatch.revision,batch.revision+1);
  assert.equal((await instructionOf(o1.id,item1A))?.can_cancel,false,"A confirmed batch can no longer be cancelled by item");

  // Attempting to cancel a disposition locked in a confirmed batch is rejected with 409 BATCH_LOCKED
  const lockedCancelErr=await c.fetch(`/me/dispositions/${disp1A.id}/cancel`,{},"POST",409);
  assert.equal(lockedCancelErr.error.code,"BATCH_LOCKED");

  // 5. TASK-094: Out-of-rule manual parcel pricing requires manual_reason (422 MANUAL_REASON_REQUIRED without reason)
  const missingManualReason=await admin.fetch(`/staff/dispatch-batches/${batch.batch_id}/manual-quote`,{
    revision:confirmedBatch.revision,
    rate_version_id:newRate.id,
    parcels:[
      {item_ids:[item1A,item2A],weight_g:1200,manual_amount_cents:2500},
      {item_ids:[itemZero],weight_g:600},
    ],
  },"POST",422);
  assert.equal(missingManualReason.error.code,"MANUAL_REASON_REQUIRED");

  const q1=await admin.fetch(`/staff/dispatch-batches/${batch.batch_id}/manual-quote`,{
    revision:confirmedBatch.revision,
    rate_version_id:newRate.id,
    manual_reason:"Oversized coat box requires custom carrier surcharge",
    parcels:[
      {item_ids:[item1A,item2A],weight_g:1200,manual_amount_cents:2500},
      {item_ids:[itemZero],weight_g:600},
    ],
  });
  // Parcel 1 = 2500 (manual), Parcel 2 = 900 (first weight), handling = 150 -> total 3550 cents
  assert.equal(q1.amount_cents,3550);

  // Accept q1 to create charge1 (and verify cross-order + zero-order allocation!)
  const acc1=await c.fetch(`/quotes/${q1.quote_id}/accept`,{revision:q1.revision});
  assert.equal(acc1.amount_cents,3550);
  const chk1=await c.fetch(`/charges/${acc1.charge_item_id}/checkout`,{quote_revision:q1.revision});

  // 6. TASK-160 (T80): Customer amends the batch BEFORE paying (changes destination address), which voids charge1 and resets batch to confirmed
  const batchBeforeAmend=await c.fetch(`/dispatch-batches/${batch.batch_id}`);
  const newForwarder={...fwdDest,address:"Shenzhen New Bonded Zone #2"};
  const beforeAmend=await c.fetch(`/dispatch-batches/${batch.batch_id}/amend`,{
    revision:batchBeforeAmend.revision,destination:newForwarder,
  },"POST",409);
  assert.equal(beforeAmend.error.code,"PRE_REPORT_EXIT_INVALID");
  const renewed1=await reviewCancelledItem(c,o1.id,item1A,newForwarder);
  // One renewed authorization never covers a second order in this batch.
  await c.fetch(`/dispatch-batches/${batch.batch_id}/amend`,{
    revision:batchBeforeAmend.revision,destination:newForwarder,
  },"POST",409);
  const renewed2=await reviewCancelledItem(c,o2.id,item2A,newForwarder);
  const amendedPrePay=await c.fetch(`/dispatch-batches/${batch.batch_id}/amend`,{
    revision:batchBeforeAmend.revision,
    destination:{...fwdDest,address:"Shenzhen New Bonded Zone #2"},
  });
  assert.equal(amendedPrePay.state,"confirmed");
  assert.equal(amendedPrePay.refund_ticket_id,null);

  // Late payment arriving for superseded q1/acc1 must NOT mark batch paid and must open a payment_refund reconciliation ticket!
  await pool.query("update charge_items set voided_at=null where id=$1",[acc1.charge_item_id]);
  await c.fetch(`/checkout/demo/${chk1.attempt_id}`,{});
  const batchAfterLate=await c.fetch(`/dispatch-batches/${batch.batch_id}`);
  assert.equal(batchAfterLate.state,"confirmed","Late payment on superseded quote must not mark amended batch paid (T80)");

  // 7. Re-quote the amended batch, accept, and pay
  const q2=await receiving.fetch(`/staff/dispatch-batches/${batch.batch_id}/quote`,{
    revision:batchAfterLate.revision,
    rate_version_id:newRate.id,
    parcels:[
      {item_ids:[item1A,item2A],weight_g:1200},
      {item_ids:[itemZero],weight_g:600},
    ],
  });
  const acc2=await c.fetch(`/quotes/${q2.quote_id}/accept`,{revision:q2.revision});
  const chk2=await c.fetch(`/charges/${acc2.charge_item_id}/checkout`,{quote_revision:q2.revision});
  await c.fetch(`/checkout/demo/${chk2.attempt_id}`,{});

  // Pack Parcel 1 ([item1A, item2A]) and hand it over to carrier, leaving itemZero unshipped
  const batchPaid=await c.fetch(`/dispatch-batches/${batch.batch_id}`);
  assert.equal(batchPaid.state,"paid");
  const pack1=await receiving.fetch(`/staff/dispatch-batches/${batch.batch_id}/parcels`,{
    revision:batchPaid.revision,
    quote_id:q2.quote_id,
    item_ids:[item1A,item2A],
    weight_g:1200,
    packed_media_ids:[await receiving.photo("dispatch")],
  },"POST",201);
  const shipTrk1="SF"+randomUUID().replaceAll("-","").slice(0,10).toUpperCase();
  const ship1=await receiving.fetch(`/staff/shipments/${pack1.shipment_id}/handover`,{
    revision:pack1.revision,
    item_ids:[item1A,item2A],
    carrier_code:"sf",
    tracking_no:shipTrk1,
    evidence_ids:[await receiving.photo("dispatch")],
    handed_at:new Date().toISOString(),
  });
  assert.equal(ship1.state,"shipped");
  const decisions=async (order:string)=>(await c.fetch("/orders/"+order+"/send-items")).exit_requests;
  const stateOf=async(order:string,id:string)=>(await decisions(order)).find((r:{id:string})=>r.id===id)?.status;
  assert.equal(await stateOf(o1.id,approval1),"superseded");
  assert.equal(await stateOf(o2.id,approval2),"superseded");
  assert.equal(await stateOf(o1.id,renewed1),"completed");
  assert.equal(await stateOf(o2.id,renewed2),"completed");
  assert.equal((await pool.query(`SELECT FROM tickets k JOIN pre_report_exit_requests r ON r.ticket_id=k.id
    WHERE r.id=ANY($1::uuid[]) AND k.state='resolved'`,[[approval1,approval2,renewed1,renewed2]])).rowCount,4);

  // Attempting to remove already-shipped item1A via amend is rejected with 409 SHIPMENT_ALREADY_HANDED_OVER
  const batchPart=await c.fetch(`/dispatch-batches/${batch.batch_id}`);
  assert.equal(batchPart.state,"paid");
  const shipAmendErr=await c.fetch(`/dispatch-batches/${batch.batch_id}/amend`,{
    revision:batchPart.revision,
    remove_item_ids:[item1A],
  },"POST",409);
  assert.equal(shipAmendErr.error.code,"SHIPMENT_ALREADY_HANDED_OVER");
  const pendingPhoto=await receiving.photo("dispatch");
  const packedOnly=await receiving.fetch(`/staff/dispatch-batches/${batch.batch_id}/parcels`,{
    revision:batchPart.revision,quote_id:q2.quote_id,item_ids:[itemZero],weight_g:600,packed_media_ids:[pendingPhoto],
  },"POST",201);
  const packedBatch=await c.fetch(`/dispatch-batches/${batch.batch_id}`);

  // Amending remaining unshipped itemZero (removing it from this batch so it returns to requested, while the batch with shipped items completes)
  const splitRes=await c.fetch(`/dispatch-batches/${batch.batch_id}/amend`,{
    revision:packedBatch.revision,
    remove_item_ids:[itemZero],
  });
  assert.equal(splitRes.state,"completed");
  assert.ok(splitRes.refund_ticket_id,"Post-payment amendment must open a payment_refund reconciliation ticket");
  assert.equal((await pool.query("select id from shipments where id=$1",[packedOnly.shipment_id])).rowCount,0);
  assert.equal((await pool.query("select shipment_id from media_assets where id=$1",[pendingPhoto])).rows[0].shipment_id,null);
  assert.equal((await pool.query("select state from shipments where id=$1",[pack1.shipment_id])).rows[0].state,"shipped");

  // 8. TASK-099 (T53): Cancel retDisp1B so item1B has no pending instruction, then check storage reminders and verify round deduplication
  await c.fetch(`/me/dispositions/${retDisp1B.id}/cancel`,{});
  assert.equal(await stateOf(o1.id,cancelledReturn),"cancelled");
  await pool.query("update warehouse_items set storage_until=now() + interval '2 days' where id=$1",[item1B]);
  const rem1=await admin.fetch("/staff/admin/storage/check-reminders",{});
  assert.ok(rem1.sent_count>=1);
  const rem2=await admin.fetch("/staff/admin/storage/check-reminders",{});
  assert.equal(rem2.sent_count,0,"Second reminder check in same storage_until window must be deduplicated (T53)");

  // Confirm customer /actions includes storage_expiring for item1B
  const cActions=await c.fetch("/actions");
  assert.ok(cActions.rows.some((r:{kind:string;state:string})=>r.kind==="storage"&&r.state==="storage_expiring"));

  // 9. TASK-100 (T56, T111): Verify joint financial reconciliation across inspection, dispatch (with cross-order + zero-order balance), storage, and refunds
  const recon=await admin.fetch("/staff/admin/reconciliation");
  assert.ok(recon.summary.inspection_paid_cents>0);
  assert.ok(recon.summary.dispatch_paid_cents>0);
  const dispatchReconRow=recon.rows.find((r:{charge_id:string})=>r.charge_id===acc2.charge_item_id);
  assert.ok(dispatchReconRow);
  assert.equal(dispatchReconRow.allocation_balanced,true);
  assert.equal(dispatchReconRow.allocations.length,2,"Two order allocations (o1 and o2)");
  assert.ok(dispatchReconRow.unallocated_cents>0,"Zero-order item share is tracked in unallocated_cents");
  assert.equal(dispatchReconRow.allocated_cents+dispatchReconRow.unallocated_cents,dispatchReconRow.amount_cents);
  const includedOrderIds=new Set(dispatchReconRow.allocations.map((allocation:{order_id:string})=>allocation.order_id));
  async function allocatedFee() {
    const ledger=await admin.fetch("/staff/admin/finance/ledger?include_test=1&limit=30");
    const attributed=ledger.orders.filter((row:{order_id:string})=>includedOrderIds.has(row.order_id));
    assert.equal(attributed.length,2);
    return attributed.reduce((sum:number,row:{channel_fee_cents:number})=>sum+row.channel_fee_cents,0);
  }
  const feesBefore=await allocatedFee();
  const fee=101;
  await pool.query(`insert into payment_settlements(provider_transaction_id,payment_id,gross_minor,fee_minor,net_minor,currency,settled_at)
    select $2,id,amount_cents,$3::bigint,amount_cents-$3::bigint,'USD',now() from payments where id=$1`,
  [chk2.attempt_id,"txn_split_fee_fixture_"+randomUUID(),fee]);
  assert.equal(await allocatedFee()-feesBefore,
    Math.round(fee*dispatchReconRow.allocated_cents/dispatchReconRow.amount_cents),
    "Order allocation totals match the recorded fee share without counting the unallocated parcel");
});

test("Stocktake, warehouse incident compensation, stage refunds, dispute freezes, and order closure (TASK-171, TASK-101..110, TASK-157, T33..T35, T52..T53, T102..T103)",async t=>{
  const {c,terms}=await signCustomer();
  const termsId=terms.find((x:{kind:string})=>x.kind==="terms")!.id;
  const stdOffer=(await historicalTemplateRates(await c.fetch("/catalog"))).offers.find((o:{sku_code:string})=>o.sku_code==="apparel-inspection-1")!;
  const receiving=await staffLogin("receiving");
  const inspector=await staffLogin("inspector");
  const reviewer=await staffLogin("reviewer");
  const admin=await staffLogin("admin");
  const addr=(await c.fetch("/me/receiving-address")).warehouse_address.id as string;
  const desk=await receiving.fetch("/staff/desk");
  const locId=(desk.locations.find((l:{code:string})=>l.code==="R-01")??desk.locations[0]).id as string;

  // 1. T33: Stage-based refund policy before_receipt (100%)
  const {draft:oBefore}=await createAndPay(c,[{category_id:stdOffer.category_id,offer_id:stdOffer.offer_id,quantity:1,attributes:{name:"Stage Before Receipt"}}],terms);
  const prevBefore=await c.fetch(`/orders/${oBefore.id}/refund-preview`);
  assert.equal(prevBefore.stage.stage,"before_receipt");
  assert.equal(prevBefore.stage.refund_rate_pct,100);
  assert.equal(prevBefore.stage.can_request_reinspection,false);
  assert.equal(prevBefore.stage.recommended_refund_cents,prevBefore.stage.paid_cents);

  // 2. Receive physical items for Order oMain (2 items) and verify received_before_inspection (100%) -> inspecting (50%) -> report_published (0% / 100% platform fault)
  const {draft:oMain}=await createAndPay(c,[{category_id:stdOffer.category_id,offer_id:stdOffer.offer_id,quantity:2,attributes:{name:"Stocktake & Incident Jacket"}}],terms);
  const trk="SF"+randomUUID().replaceAll("-","").slice(0,10).toUpperCase();
  const adv=await c.fetch("/me/parcels",{address_id:addr,tracking_no:trk,carrier_code:"sf",order_ids:[oMain.id]},"POST",201);
  const pkg=await receiving.fetch("/staff/intake/check-in",{
    tracking_no:trk,carrier_code:"sf",advice_id:adv.id,weight_g:950,outer_media_ids:[await receiving.photo("intake_outer")],
  },"POST",201);
  const codeA=newSampleCode();
  const codeB=newSampleCode();
  const unpacked=await receiving.fetch(`/staff/packages/${pkg.id}/items`,{
    revision:pkg.revision,
    items:[{code:codeA,location_id:locId},{code:codeB,location_id:locId}],
  },"POST",201);
  const itemA=unpacked.item_ids[0] as string;
  const itemB=unpacked.item_ids[1] as string;

  const prevReceived=await c.fetch(`/orders/${oMain.id}/refund-preview`);
  assert.equal(prevReceived.stage.stage,"received_before_inspection");
  assert.equal(prevReceived.stage.refund_rate_pct,100);
  assert.equal(prevReceived.stage.can_request_reinspection,false);

  await completeRecordedParcel(receiving,pkg.id,unpacked,2);
  // Identify both items onto oMain and start inspection -> stage becomes inspecting (50%)
  const positions=(await receiving.fetch("/staff/items/by-code?"+new URLSearchParams({code:codeA}))).positions
    .filter((p:{public_no:string})=>p.public_no===oMain.public_no);
  await receiving.fetch(`/staff/items/${itemA}/identify`,{
    revision:1,order_line_id:positions[0].order_line_id,expected_item_id:positions[0].id,matches_advice:true,media_ids:[await receiving.photo("label_photo")],
  });
  await receiving.fetch(`/staff/items/${itemB}/identify`,{
    revision:1,order_line_id:positions[1].order_line_id,expected_item_id:positions[1].id,matches_advice:true,media_ids:[await receiving.photo("label_photo")],
  });
  const staffTasks=(await inspector.fetch("/staff/desk")).tasks.filter((tk:{public_no:string})=>tk.public_no===oMain.public_no);
  assert.equal(staffTasks.length,2);
  const started0=await inspector.fetch(`/staff/inspection-tasks/${staffTasks[0].id}/start`,{revision:staffTasks[0].revision});

  const prevInspecting=await c.fetch(`/orders/${oMain.id}/refund-preview`);
  assert.equal(prevInspecting.stage.stage,"inspecting");
  assert.equal(prevInspecting.stage.refund_rate_pct,50);
  assert.equal(prevInspecting.stage.can_request_reinspection,false);
  const earlyReinspection=await c.fetch(`/orders/${oMain.id}/after-sales`,{
    resolution_type:"re_inspect", reason:"Review before a report is published",
  },"POST",409);
  assert.equal(earlyReinspection.error.code,"REINSPECT_UNAVAILABLE");
  assert.equal(prevInspecting.stage.recommended_refund_cents,Math.round(prevInspecting.stage.paid_cents*0.5));

  // Complete and publish report -> stage becomes report_published (0% standard, 100% platform fault)
  for(let idx=0;idx<staffTasks.length;idx++) {
    const tk=staffTasks[idx];
    const startRev=idx===0?started0.revision:(await inspector.fetch(`/staff/inspection-tasks/${tk.id}/start`,{revision:tk.revision})).revision;
    const view=await inspector.fetch(`/staff/inspection-tasks/${tk.id}`);
    const resultsPayload=[];
    for(const comp of view.components.map((m:{id:string})=>m.id)) {
      for(const ch of view.content.checks) {
        resultsPayload.push({
          item_key:ch.key,component:comp,attempt:1,status:"RECORDED",
          typed_value:ch.type==="boolean"?true:ch.type==="number"?52:"OK",
          ...(ch.unit?{unit:ch.unit}:{}),
          method:ch.method,evidence_ids:[await inspector.photo("shot")],is_final:true,
        });
      }
    }
    const saved=await inspector.fetch(`/staff/inspection-tasks/${tk.id}/results`,{revision:startRev,results:resultsPayload},"PUT");
    await inspector.fetch(`/staff/inspection-tasks/${tk.id}/submit`,{revision:saved.revision});
  }
  const ordReady=await c.fetch(`/orders/${oMain.id}`);
  const repSub=await inspector.fetch(`/staff/orders/${oMain.id}/report/submit`,{revision:ordReady.revision,task_ids:staffTasks.map((tk:{id:string})=>tk.id)});
  await reviewCandidate(reviewer,`/staff/reports/${repSub.id}`,1);
  for(let i=0;i<50;i++){if(!await workOnce())break;}

  const prevPublished=await c.fetch(`/orders/${oMain.id}/refund-preview`);
  assert.equal(prevPublished.stage.stage,"report_published");
  assert.equal(prevPublished.stage.refund_rate_pct,0);
  assert.equal(prevPublished.stage.can_request_reinspection,true);
  assert.equal(prevPublished.stage.recommended_refund_cents,0);
  const prevFault=await c.fetch(`/orders/${oMain.id}/refund-preview?platform_fault=1`);
  assert.equal(prevFault.stage.refund_rate_pct,100);
  assert.equal(prevFault.stage.recommended_refund_cents,prevFault.stage.paid_cents);

  // T52: Customer requests after-sales re-inspection
  const afterSales=await c.fetch(`/orders/${oMain.id}/after-sales`,{
    resolution_type:"re_inspect",
    reason:"Please re-verify sleeve measurement on Jacket-A",
  },"POST",201);
  assert.match(afterSales.ticket_no,/^TKT-/);
  assert.equal(afterSales.resolution_type,"re_inspect");

  // 3. TASK-171 (T102): Stocktake creation, concurrent move triggering recount_required, missing item freezing outbound/move, found unfreezing, and independent supervisor approval
  // Move itemA and itemB to a dedicated newly-created location so the stocktake snapshot contains exactly [itemA, itemB]
  const stLocBatch=await admin.fetch("/staff/admin/storage/locations",{
    prefix:"Z",zone:"post_inspection",rack:99,level:1,start:1,end:2,capacity:10,notes:"Stocktake test locations",
  });
  const stLoc1=stLocBatch.added[0] ?? (await admin.fetch("/staff/admin/storage/locations")).rows.find((r:{code:string})=>r.code==="Z-99-01-01")!;
  const stLoc2=stLocBatch.added[1] ?? (await admin.fetch("/staff/admin/storage/locations")).rows.find((r:{code:string})=>r.code==="Z-99-01-02")!;
  for(const itId of [itemA,itemB]) {
    const rev=(await pool.query<{revision:number}>("select revision from warehouse_items where id=$1",[itId])).rows[0].revision;
    await receiving.fetch("/staff/storage/move",{item_id:itId,revision:rev,location_id:stLoc1.id});
  }

  const stCreated=await receiving.fetch("/staff/stocktakes",{
    location_ids:[stLoc1.id],
    note:"Routine post-inspection stocktake",
  },"POST",201);
  const stId=stCreated.id;
  assert.ok(stCreated.item_ids.includes(itemA));
  assert.ok(stCreated.item_ids.includes(itemB));

  // Simulate concurrent move of itemA after stocktake snapshot -> scanning itemA as missing at old location detects concurrent movement and requires recount
  const curItemA=await pool.query<{revision:number}>("select revision from warehouse_items where id=$1",[itemA]);
  await receiving.fetch("/staff/storage/move",{item_id:itemA,revision:curItemA.rows[0].revision,location_id:stLoc2.id});

  const scanConcurrent=await receiving.fetch(`/staff/stocktakes/${stId}/scan`,{
    item_id:itemA,
    status:"missing",
  });
  assert.equal(scanConcurrent.state,"recount_required","Concurrent move after snapshot must mark item recount_required (T102)");
  assert.equal(scanConcurrent.recount_required,true);
  const readStocktake=async()=> (await receiving.fetch(`/staff/stocktakes?id=${stId}`)).rows[0];
  const afterMove=(await readStocktake()).items.find(row=>row.item_id===itemA);
  assert.equal(afterMove.state,"recount_required");
  assert.equal(afterMove.evidence[0].event,"concurrent_movement_recount");
  assert.equal(afterMove.expected_location,stLoc2.id);

  // Recount itemA at its actual new location -> matched
  const scanRecounted=await receiving.fetch(`/staff/stocktakes/${stId}/scan`,{
    item_id:itemA,
    status:"matched",
    actual_location:stLoc2.id,
  });
  assert.equal(scanRecounted.state,"matched");

  // Mark itemB as missing -> state becomes investigating and freezes itemB from disposition/move/outbound
  const scanMissing=await receiving.fetch(`/staff/stocktakes/${stId}/scan`,{
    item_id:itemB,
    status:"missing",
    note:"Not found on shelf during initial count",
  });
  assert.equal(scanMissing.state,"investigating");
  assert.equal(scanMissing.frozen,true);
  const itemBCode=(await c.fetch(`/orders/${oMain.id}`)).items.find(row=>row.item_id===itemB).code;
  const readItemHold=async()=> (await c.fetch("/me/inventory?code="+itemBCode)).rows[0];
  assert.equal((await readItemHold()).handling_hold,"stocktake");
  assert.deepEqual((await readItemHold()).allowed_actions,[]);
  assert(!(await c.fetch("/me/inventory?filter=handling")).rows.some(row=>row.item_id===itemB));

  const frozenDispErr=await c.fetch(`/orders/${oMain.id}/dispositions`,{
    item_id:itemB,
    action:"to_forwarder",
    terms_version_id:termsId,
    destination:{recipient:"Fwd",phone:"13800001111",address:"Shenzhen Fwd",member_code:"FWD-B"},
  },"POST",409);
  assert.equal(frozenDispErr.error.code,"ITEM_UNAVAILABLE");
  const curItemB=await pool.query<{revision:number}>("select revision from warehouse_items where id=$1",[itemB]);
  const frozenMoveErr=await receiving.fetch("/staff/storage/move",{item_id:itemB,revision:curItemB.rows[0].revision,location_id:stLoc2.id},"POST",409);
  assert.equal(frozenMoveErr.error.code,"ITEM_UNAVAILABLE");

  // Submit stocktake with discrepancy -> state becomes submitted; creator cannot self-approve
  const stSubmitted=await receiving.fetch(`/staff/stocktakes/${stId}/submit`,{reason:"1 missing item"});
  assert.equal(stSubmitted.state,"submitted");
  const selfApproveSt=await receiving.fetch(`/staff/stocktakes/${stId}/approve`,{decision:"approve",reason:"Self approve"},"POST",403);
  assert.equal(selfApproveSt.error.code,"SELF_REVIEW_FORBIDDEN");

  // Recover itemB (found) before final approval -> unfreezes itemB
  const scanFound=await receiving.fetch(`/staff/stocktakes/${stId}/scan`,{
    item_id:itemB,
    status:"found",
    actual_location:stLoc1.id,
    note:"Found on back of shelf Z-99-01-01",
  });
  assert.equal(scanFound.state,"matched");
  assert.equal(scanFound.recovered,true);

  const adminApproveSt=await admin.fetch(`/staff/stocktakes/${stId}/approve`,{decision:"approve",reason:"Approved after item recovery"});
  assert.equal(adminApproveSt.state,"approved");
  const archivedStocktake=await readStocktake();
  assert.equal(archivedStocktake.id,stId);
  assert.equal(archivedStocktake.state,"approved");
  assert.equal(archivedStocktake.original_discrepancy_count,1);
  assert.equal(archivedStocktake.approved_adjustment_count,0);
  assert.equal(archivedStocktake.approval_reason,"Approved after item recovery");
  assert.deepEqual(archivedStocktake.items.find(row=>row.item_id===itemB).evidence.map((e:{status:string})=>e.status),["missing","found"]);

  // 4. TASK-171 (T103): Warehouse incident & compensation workflow on itemB
  const incCreated=await receiving.fetch("/staff/incidents",{
    item_id:itemB,
    kind:"damage",
    summary_en:"Minor water stain on outer sleeve during storage move",
  },"POST",201);
  const incId=incCreated.id;
  assert.equal(incCreated.state,"open");

  // While incident is unresolved, itemB is frozen again
  const incFrozenErr=await c.fetch(`/orders/${oMain.id}/dispositions`,{
    item_id:itemB,
    action:"to_forwarder",
    terms_version_id:termsId,
    destination:{recipient:"Fwd",phone:"13800001111",address:"Shenzhen Fwd",member_code:"FWD-B"},
  },"POST",409);
  assert.equal(incFrozenErr.error.code,"ITEM_UNAVAILABLE");
  assert.equal((await readItemHold()).handling_hold,"incident");
  assert.equal((await c.fetch(`/orders/${oMain.id}`)).items.find(row=>row.item_id===itemB).handling_hold,"incident");

  // Propose resolution separating service fee refund (within Stripe balance) and merchandise compensation
  // First verify excessive service_refund_cents (> paid order balance) is rejected with 409 REFUND_EXCEEDS_PAYMENT
  const excessSrvErr=await admin.fetch(`/staff/incidents/${incId}/propose`,{
    service_refund_cents:999999,
    compensation_cents:1500,
    currency:"USD",
    summary_en:"Excessive service refund test",
  },"POST",409);
  assert.equal(excessSrvErr.error.code,"REFUND_EXCEEDS_PAYMENT");

  const proposedInc=await receiving.fetch(`/staff/incidents/${incId}/propose`,{
    service_refund_cents:500,
    compensation_cents:2500,
    currency:"USD",
    summary_en:"Refund $5 service fee + $25 merchandise compensation",
  });
  assert.equal(proposedInc.state,"proposed");
  const incidentCasePath=`/cases/${incCreated.ticket_id}`;
  const customerDraft=await c.fetch(`/me/incidents/${incId}`);
  const caseDraft=(await c.fetch(incidentCasePath)).incident;
  for(const draft of [customerDraft,caseDraft]) {
    assert.equal(draft.decision_required,false);
    assert.equal(draft.proposal_visible,false);
    assert.equal(draft.compensation_cents,0);
    assert.equal(draft.service_refund_cents,0);
    assert.equal(draft.proposal_summary_en,null);
  }
  const unrelated=(await signCustomer()).c;
  await unrelated.fetch(incidentCasePath,undefined,"GET",404);
  await c.fetch(`/me/incidents/${incId}/response`,{decision:"accept"},"POST",409);

  // Non-finance staff (receiving) listing incidents sees resolution.financial_restricted = true and undefined compensation_cents
  const recvIncList=await receiving.fetch("/staff/incidents");
  const recvIncRow=recvIncList.rows.find((r:{id:string})=>r.id===incId)!;
  assert.equal(recvIncRow.resolution.financial_restricted,true);
  assert.equal(recvIncRow.resolution.compensation_cents,undefined);

  // TASK-179 × T103: resolving the conversation does not settle the incident.
  // Use each support agent's own activation, claim and resolution, then retire
  // them via the normal endpoint while the ticket is outside the open set.
  const incidentEvents="/staff/tickets/"+incCreated.ticket_id+"/events";
  const ticketSnapshot=async(db:Pick<import("../packages/db").DB,"query">=pool)=>(await db.query(
    "select id,public_no,org_id,order_id,warehouse_id,assignee_id,state,revision from tickets where id=$1",
    [incCreated.ticket_id])).rows[0];
  async function retireIncidentOwner(expectedState:"open"|"waiting_internal") {
    const agent=new Client(),email="incident-"+randomUUID()+"@qcw.test",password="Test7-"+randomUUID();
    const invite=await admin.fetch("/staff/admin/employees",{
      display_name:"Incident support",work_email:email,roles:["support"],
    },"POST",201);
    const token=invite.activation_token;
    const setup=await agent.fetch("/staff/invitations/start-mfa",{token});
    const otp=(offset:number)=>{
      const counter=Buffer.alloc(8);
      counter.writeBigUInt64BE(BigInt(Math.floor(Date.now()/30000)+offset));
      const h=createHmac("sha1",Buffer.from(setup.totp_secret_hex,"hex")).update(counter).digest();
      return String((h.readUInt32BE(h[19]&15)&0x7fffffff)%1000000).padStart(6,"0");
    };
    await agent.fetch("/staff/invitations/accept",{token,password,totp_code:otp(0)});
    await agent.fetch("/staff/auth/login",{email,password,otp:otp(1)});
    const taken=await agent.fetch(incidentEvents,{kind:"claim",revision:(await ticketSnapshot()).revision});
    assert.equal(taken.state,expectedState);
    const completed=await agent.fetch(incidentEvents,{kind:"resolve",revision:taken.revision,body:"Support conversation completed."});
    assert.equal(completed.state,"resolved");
    const before=await ticketSnapshot();
    assert.equal(before.assignee_id,invite.user_id);
    if(expectedState==="waiting_internal") {
      // Exercise rejection with an eligible owner on the same approved offer.
      // Roll it back so the existing acceptance and payout tests are unchanged.
      const {customerRespondIncident}=await import("../packages/core/storage");
      const customer=(await c.fetch("/me")).actor;
      const client=await pool.connect();
      try {
        await client.query("begin");
        const rejected=await customerRespondIncident(client,customer,incId,{decision:"reject"});
        assert.equal(rejected.state,"customer_rejected");
        assert.deepEqual(await ticketSnapshot(client),{...before,state:"waiting_internal"});
      } finally {
        await client.query("rollback");
        client.release();
      }
    }
    const departure=await admin.fetch("/staff/admin/employees/"+invite.user_id+"/offboard",{reason:"Resolved support duty ended"});
    assert.equal(departure.employment_status,"offboarded");
    assert.deepEqual(await ticketSnapshot(),before);
    return before;
  }
  async function assertReclaimed(before:Awaited<ReturnType<typeof ticketSnapshot>>,state:string) {
    assert.deepEqual(await ticketSnapshot(),{...before,state,assignee_id:null,revision:before.revision+1});
    const queue=await admin.fetch("/staff/tickets?assignee=unassigned&state="+state+"&reference="+before.public_no);
    assert.ok(queue.rows.some((r:{id:string})=>r.id===before.id));
    const stale=await admin.fetch(incidentEvents,{kind:"claim",revision:before.revision},"POST",409);
    assert.equal(stale.error.code,"VERSION_CONFLICT");
    assert.equal((await pool.query("select id from ticket_events where ticket_id=$1 and actor_id=$2 and kind='internal_note'",
      [before.id,before.assignee_id])).rowCount,1);
  }
  const approvalOwner=await retireIncidentOwner("open");

  // Admin (finance/super_admin) approves independently
  const approvedInc=await admin.fetch(`/staff/incidents/${incId}/approve`,{
    reason:"Approved $5 service refund and $25 compensation",
  });
  assert.equal(approvedInc.state,"approved_awaiting_customer");
  await assertReclaimed(approvalOwner,"waiting_customer");
  assert.ok(approvedInc.service_refund_id,"Service refund creates a linked refund record without mixing merchandise compensation into Stripe refund");

  // Verify the created refund record only has 500 cents (service fee), NOT 3000 cents
  const srvRefundRow=await pool.query<{amount_cents:number}>("select amount_cents from refunds where id=$1",[approvedInc.service_refund_id]);
  assert.equal(srvRefundRow.rows[0].amount_cents,500);

  // Customer reads and accepts incident proposal -> state becomes awaiting_payout (NOT paid yet!)
  const custIncView=await c.fetch(`/me/incidents/${incId}`);
  assert.equal(custIncView.service_refund_cents,500);
  assert.equal(custIncView.compensation_cents,2500);
  const pendingCase=await c.fetch(incidentCasePath);
  assert.equal(pendingCase.incident.decision_required,true);
  assert.equal(pendingCase.incident.proposal_summary_en,custIncView.proposal_summary_en);
  assert.equal((await c.fetch(incidentCasePath+"/messages",{revision:pendingCase.revision,body:"I have read the proposal and will decide separately."})).state,"waiting_internal");
  const action=(await c.fetch("/actions")).rows.find(row=>row.id===incCreated.ticket_id);
  assert.equal(action.state,"incident_decision");
  assert.equal(action.due_at,null);
  await unrelated.fetch(`/me/incidents/${incId}/response`,{decision:"accept"},"POST",404);
  for(let i=0;i<80;i++) {
    const notices=await c.fetch("/me/notifications");
    if(notices.rows.some(row=>row.case_id===incCreated.ticket_id&&row.template==="ticket.reply")) break;
    if(!await workOnce()) break;
  }
  assert.equal((await c.fetch("/me/notifications")).rows.filter(row=>row.case_id===incCreated.ticket_id&&row.template==="ticket.reply").length,1);
  const responseOwner=await retireIncidentOwner("waiting_internal");
  const custAcceptInc=await c.fetch(`/me/incidents/${incId}/response`,{
    decision:"accept",
    note:"I accept the $5 service refund + $25 compensation.",
  });
  assert.equal(custAcceptInc.state,"awaiting_payout");
  await assertReclaimed(responseOwner,"waiting_internal");
  assert.equal(custAcceptInc.paid,false,"Accepting compensation proposal must not mark payout as completed until payment_proof is recorded (T103)");
  assert(!(await c.fetch("/actions")).rows.some(row=>row.id===incCreated.ticket_id));
  const acceptedCase=(await c.fetch(incidentCasePath)).incident;
  assert.equal(acceptedCase.customer_decision,"accept");
  assert.equal(acceptedCase.decision_required,false);
  assert.equal(acceptedCase.paid,false);

  // Admin records actual payout proof -> state becomes resolved and paid = true, unfreezing itemB
  const resolvedInc=await admin.fetch(`/staff/incidents/${incId}/resolve`,{
    payout_reference:"BANK-TXN-20261107-8899",
    payout_method:"bank_transfer",
    paid_amount_cents:2500,
    note:"Payout transferred and verified",
  });
  assert.equal(resolvedInc.state,"resolved");
  assert.equal(resolvedInc.paid,true);
  assert.equal((await readItemHold()).handling_hold,null);
  assert((await readItemHold()).allowed_actions.includes("request_disposition"));
  assert((await c.fetch("/me/inventory?filter=handling")).rows.some(row=>row.item_id===itemB));

  // 5. TASK-105 (T53): Closing order while items are still in storage fails with 409 ITEMS_STILL_IN_STORAGE
  const closeEarlyErr=await admin.fetch(`/staff/orders/${oMain.id}/close`,{},"POST",409);
  assert.equal(closeEarlyErr.error.code,"ITEMS_STILL_IN_STORAGE");

  // 6. TASK-109, TASK-110 (T34, T35): Dispatch batch payment, Stripe dashboard refund sync (T34), and Stripe dispute freeze/unfreeze (T35)
  const dispA=await c.fetch(`/orders/${oMain.id}/dispositions`,{
    item_id:itemA,
    action:"to_forwarder",
    terms_version_id:termsId,
    destination:{recipient:"Fwd",phone:"13800001111",address:"Shenzhen Fwd",member_code:"FWD-MAIN"},
  },"POST",201);
  const dispB=await c.fetch(`/orders/${oMain.id}/dispositions`,{
    item_id:itemB,
    action:"to_forwarder",
    terms_version_id:termsId,
    destination:{recipient:"Fwd",phone:"13800001111",address:"Shenzhen Fwd",member_code:"FWD-MAIN"},
  },"POST",201);
  const batchMain=await c.fetch("/dispatch-batches",{disposition_ids:[dispA.id,dispB.id]},"POST",201);
  const confirmedBatch=await c.fetch(`/dispatch-batches/${batchMain.batch_id}/confirm`,{revision:batchMain.revision});
  const rateId=(await pool.query<{id:string}>("select id from shipping_rate_versions order by version desc limit 1")).rows[0].id;
  const qMain=await receiving.fetch(`/staff/dispatch-batches/${batchMain.batch_id}/quote`,{
    revision:confirmedBatch.revision,
    rate_version_id:rateId,
    parcels:[{item_ids:[itemA,itemB],weight_g:950}],
  });
  const accMain=await c.fetch(`/quotes/${qMain.quote_id}/accept`,{revision:qMain.revision});
  const chkMain=await c.fetch(`/charges/${accMain.charge_item_id}/checkout`,{quote_revision:qMain.revision});
  await c.fetch(`/checkout/demo/${chkMain.attempt_id}`,{});

  const payRow=(await pool.query<{id:string;provider_payment_intent_id:string;amount_cents:number;currency:string}>(
    "select id,provider_data->>'payment_intent' as provider_payment_intent_id,amount_cents,currency from payments where id=$1",[chkMain.attempt_id]
  )).rows[0];
  assert(payRow.amount_cents>0);
  assert.equal(payRow.currency,"USD");
  const oBeforePayRow=(await pool.query<{id:string;provider_payment_intent_id:string}>(
    `select p.id,p.provider_data->>'payment_intent' as provider_payment_intent_id
     from inspection_quotes q join charge_items c on c.inspection_quote_id=q.id join payments p on p.charge_item_id=c.id
     where q.order_id=$1 limit 1`,
    [oBefore.id]
  )).rows[0];

  await pool.query("update payments set provider_ref=$2 where id=$1",[oBeforePayRow.id,"cs_test_refund_"+randomUUID()]);
  setFixtureEnv(t,{QCW_DEMO:"0",STRIPE_SECRET_KEY:"sk_test_fixture",STRIPE_WEBHOOK_SECRET:"whsec_fixture"});
  function sendStripeWebhook(payload:object) {
    const body=JSON.stringify(payload);
    const signature=Stripe.webhooks.generateTestHeaderString({payload:body,secret:"whsec_fixture"});
    return handle(new Request(origin+"/api/v1/webhooks/stripe",{method:"POST",headers:{"stripe-signature":signature},body}),"/webhooks/stripe");
  }

  // T34: Stripe dashboard direct refund (no pre-existing local refund row) creates provider_dashboard refund + reconciliation ticket
  const extRefundId="re_dashboard_"+randomUUID().slice(0,8);
  const refundedAtSec=Math.floor(Date.now()/1000);
  const refWebhookRes=await sendStripeWebhook({
    id:"evt_ref_"+randomUUID(),
    created:refundedAtSec,
    object:"event",
    livemode:false,
    type:"refund.created",
    data:{object:{
      id:extRefundId,
      payment_intent:oBeforePayRow.provider_payment_intent_id,
      amount:100,
      currency:"usd",
      status:"succeeded",
      reason:"requested_by_customer",
    }},
  });
  assert.equal(refWebhookRes.status,200);
  const dashRefRow=await pool.query<{source:string;state:string;succeeded_at:Date}>("select source,state,succeeded_at from refunds where provider_ref=$1",[extRefundId]);
  assert.equal(dashRefRow.rowCount,1);
  assert.equal(dashRefRow.rows[0].source,"provider_dashboard");
  assert.equal(dashRefRow.rows[0].state,"succeeded");
  assert.equal(dashRefRow.rows[0].succeeded_at.valueOf(),refundedAtSec*1000);
  async function refundUpdate(ref:string,status:string,type="refund.updated",eventId="evt_ref_"+randomUUID()) {
    const response=await sendStripeWebhook({id:eventId,object:"event",livemode:false,type,
      data:{object:{id:ref,payment_intent:oBeforePayRow.provider_payment_intent_id,amount:100,currency:"usd",status}}});
    assert.equal(response.status,200);
  }
  await refundUpdate(extRefundId,"pending");
  assert.equal((await pool.query("select state from refunds where provider_ref=$1",[extRefundId])).rows[0].state,"succeeded");
  assert.equal((await pool.query("select count(*)::int n from tickets where details->>'provider_ref'=$1",[extRefundId])).rows[0].n,1);
  const pendingRef="re_pending_"+randomUUID();
  await refundUpdate(pendingRef,"pending","refund.created");
  const {rows:[originalCash]}=await pool.query("select charge_item_id,amount_cents from payments where id=$1",[oBeforePayRow.id]);
  const reconcilePath="/staff/admin/reconciliation";
  const cash=(await admin.fetch(reconcilePath)).rows.find((r:{charge_item_id:string})=>r.charge_item_id===originalCash.charge_item_id);
  assert.equal(cash.paid_cents,originalCash.amount_cents);
  assert.equal(cash.refunded_cents,100);
  assert.equal(cash.pending_refund_cents,100);
  assert.equal(cash.net_cents,originalCash.amount_cents-100);
  assert(!(await admin.fetch(reconcilePath+"?include_test=0")).rows.some((r:{charge_item_id:string})=>r.charge_item_id===originalCash.charge_item_id));
  const failedEventId="evt_ref_failed_"+randomUUID();
  await refundUpdate(extRefundId,"failed","refund.failed",failedEventId);
  await refundUpdate(extRefundId,"failed","refund.failed",failedEventId);
  await refundUpdate(extRefundId,"succeeded");
  assert.equal((await pool.query("select state from payments where id=$1",[oBeforePayRow.id])).rows[0].state,"succeeded");
  const failedRefund=(await pool.query("select id,state from refunds where provider_ref=$1",[extRefundId])).rows[0];
  assert.equal(failedRefund.state,"failed");
  await refundUpdate(pendingRef,"succeeded");
  await refundUpdate(pendingRef,"pending");
  const successfulRefund=(await pool.query("select id,state from refunds where provider_ref=$1",[pendingRef])).rows[0];
  assert.equal(successfulRefund.state,"succeeded");
  assert.equal((await pool.query("select state from payments where id=$1",[oBeforePayRow.id])).rows[0].state,"partially_refunded");
  process.env.QCW_DEMO="1";
  try { for(let count=0;count<500&&await workOnce();count++){ /* drain notification jobs */ } }
  finally {process.env.QCW_DEMO="0";}
  const notices=await c.fetch("/me/notifications?category=billing");
  assert(notices.rows.some((n:{template:string;charge_id:string})=>n.template==="refund.failed"&&n.charge_id===originalCash.charge_item_id));
  const relevant=(await pool.query(`select template,payload->>'refund_id' refund_id from notifications
    where payload->>'refund_id'=any($1::text[]) order by template`,[[failedRefund.id,successfulRefund.id]])).rows;
  assert.deepEqual(relevant,[{template:"refund.failed",refund_id:failedRefund.id},{template:"refund.succeeded",refund_id:successfulRefund.id}]);

  // T35: Stripe charge.dispute.created freezes dispatch batch packing/handover and places linked order on_hold
  const disputeId="dp_test_"+randomUUID().slice(0,8);
  const dispCreatedRes=await sendStripeWebhook({
    id:"evt_dp_open_"+randomUUID(),
    object:"event",
    livemode:false,
    type:"charge.dispute.created",
    created:1999,
    data:{object:{
      id:disputeId,
      payment_intent:payRow.provider_payment_intent_id,
      amount:payRow.amount_cents,
      currency:"usd",
      status:"needs_response",
      reason:"fraudulent",
    }},
  });
  assert.equal(dispCreatedRes.status,200);
  const resolvePath=`/staff/disputes/${disputeId}/resolve`;
  const disputeRow=async()=>(await admin.fetch("/staff/admin/desk")).disputes.find((row:{provider_dispute_id:string})=>row.provider_dispute_id===disputeId);
  assert.equal((await disputeRow()).can_review,false);

  // Order oMain is now on_hold due to payment_dispute
  const oMainFrozen=await c.fetch(`/orders/${oMain.id}`);
  assert.equal(oMainFrozen.state,"on_hold");

  // Attempting to pack shipment while dispute is active fails with 409 SHIPMENT_BLOCKED
  const batchBeforePack=await c.fetch(`/dispatch-batches/${batchMain.batch_id}`);
  const packBlockedErr=await receiving.fetch(`/staff/dispatch-batches/${batchMain.batch_id}/parcels`,{
    revision:batchBeforePack.revision,
    quote_id:qMain.quote_id,
    item_ids:[itemA,itemB],
    weight_g:950,
    packed_media_ids:[await receiving.photo("dispatch")],
  },"POST",409);
  assert.equal(packBlockedErr.error.code,"SHIPMENT_BLOCKED");

  // Stripe sends charge.dispute.closed (won), but per T35 it must remain frozen until staff explicitly reviews and resolves
  const dispClosedRes=await sendStripeWebhook({
    id:"evt_dp_close_"+randomUUID(),
    object:"event",
    livemode:false,
    type:"charge.dispute.closed",
    created:2000,
    data:{object:{
      id:disputeId,
      payment_intent:payRow.provider_payment_intent_id,
      amount:payRow.amount_cents,
      currency:"usd",
      status:"won",
      reason:"fraudulent",
    }},
  });
  assert.equal(dispClosedRes.status,200);
  assert.equal((await disputeRow()).can_review,true);
  async function staleDispute() {
    return sendStripeWebhook({id:"evt_stale_dispute_"+randomUUID(),livemode:false,type:"charge.dispute.created",created:1999,
      data:{object:{id:disputeId,payment_intent:payRow.provider_payment_intent_id,amount:payRow.amount_cents,currency:"usd",status:"needs_response"}}});
  }
  assert.equal((await staleDispute()).status,200);
  assert.equal((await pool.query("select state from payment_disputes where provider_id=$1",[disputeId])).rows[0].state,"won");
  const stillBlockedErr=await receiving.fetch(`/staff/dispatch-batches/${batchMain.batch_id}/parcels`,{
    revision:batchBeforePack.revision,
    quote_id:qMain.quote_id,
    item_ids:[itemA,itemB],
    weight_g:950,
    packed_media_ids:[await receiving.photo("dispatch")],
  },"POST",409);
  assert.equal(stillBlockedErr.error.code,"SHIPMENT_BLOCKED","Closed dispute must remain frozen until staff review (T35)");

  // Staff explicitly resolves the payment dispute and releases freeze
  const maintainReason="Channel review is complete; keep the hold while accounting checks the dispute entry.";
  await admin.fetch(resolvePath,{decision:"maintain_hold",reason:maintainReason});
  assert.equal((await disputeRow()).staff_note,maintainReason);
  assert.equal((await c.fetch(`/orders/${oMain.id}`)).state,"on_hold");
  const resolvedDisp=await admin.fetch(resolvePath,{
    decision:"release_freeze",
    reason:"Dispute won in Stripe; releasing shipment and order freeze",
  });
  assert.equal(resolvedDisp.state,"resolved_by_staff");
  assert.equal((await disputeRow()).can_review,false);
  assert.equal((await staleDispute()).status,200);
  assert.equal((await pool.query("select state from payment_disputes where provider_id=$1",[disputeId])).rows[0].state,"resolved_by_staff");

  // Now pack and hand over [itemA, itemB] -> both items become outbound
  const packedMain=await receiving.fetch(`/staff/dispatch-batches/${batchMain.batch_id}/parcels`,{
    revision:batchBeforePack.revision,
    quote_id:qMain.quote_id,
    item_ids:[itemA,itemB],
    weight_g:950,
    packed_media_ids:[await receiving.photo("dispatch")],
  },"POST",201);
  const shipMainTrk="SF"+randomUUID().replaceAll("-","").slice(0,10).toUpperCase();
  const handedMain=await receiving.fetch(`/staff/shipments/${packedMain.shipment_id}/handover`,{
    revision:packedMain.revision,
    item_ids:[itemA,itemB],
    carrier_code:"sf",
    tracking_no:shipMainTrk,
    evidence_ids:[await receiving.photo("dispatch")],
    handed_at:new Date().toISOString(),
  });
  assert.equal(handedMain.state,"shipped");

  // 7. TASK-105 (T53) + Wave 67 Six-Dimension Gate:
  // Incident service fee refund (approvedInc.service_refund_id) is still 'requested', so closure must block until settled.
  const closePendingRefund=await admin.fetch(`/staff/orders/${oMain.id}/close`,{},"POST",409);
  assert.equal(closePendingRefund.error.code,"PENDING_REFUND_BLOCKS_CLOSURE");
  await admin.fetch(`/staff/refunds/${approvedInc.service_refund_id}/approve`,{revision:1},"POST",202);
  process.env.QCW_DEMO="1";
  try { for(let count=0;count<500&&await workOnce();count++){ /* execute incident service fee refund */ } }
  finally { process.env.QCW_DEMO="0"; }

  // Open after-sales re-inspection ticket (afterSales.ticket_id) also blocks closure until resolved.
  const closeOpenTicket=await admin.fetch(`/staff/orders/${oMain.id}/close`,{},"POST",409);
  assert.equal(closeOpenTicket.error.code,"OPEN_AFTER_SALES_TICKET");
  const casePath=`/cases/${afterSales.ticket_id}`;
  const staffEvents=`/staff/tickets/${afterSales.ticket_id}/events`;
  const staffReply=`/staff/support/tickets/${afterSales.ticket_id}/reply-translated`;
  const currentCase=await c.fetch(casePath);
  const internalNote="Stocktake and handover reviewed. No new physical measurement was taken.";
  const deniedResolve=await admin.fetch(staffEvents,{
    kind:"resolve",revision:currentCase.revision,body:internalNote,
  },"POST",409);
  assert.equal(deniedResolve.error.code,"INVALID_STATE");
  assert.equal((await admin.fetch(`/staff/orders/${oMain.id}/close`,{},"POST",409)).error.code,"OPEN_AFTER_SALES_TICKET");
  const resultText="The sample has already been handed to the carrier. It could not be measured again.";
  const result=await admin.fetch(staffReply,{
    revision:currentCase.revision,source_body:resultText,source_locale:"en-US",target_locale:"en-US",
    review_result:true,confirm_high_risk:true,
  },"POST",201);
  const publicCase=await c.fetch(casePath);
  assert.equal(publicCase.review_result_event_id,result.event_id);
  assert.ok(publicCase.events.some((entry:{id:string;body:string})=>entry.id===result.event_id&&entry.body===resultText));
  assert.doesNotMatch(JSON.stringify(publicCase),/Stocktake and handover reviewed/);
  const solvedCase=await admin.fetch(staffEvents,{
    kind:"resolve",revision:result.revision,body:internalNote,
  });
  const closedCase=await c.fetch(casePath+"/confirm-or-reopen",{
    action:"confirm_resolved",revision:solvedCase.revision,
  });
  assert.equal(closedCase.state,"closed");

  // Now all items are outbound, refunds are settled, and the customer closed the after-sales case.
  const closedMain=await admin.fetch(`/staff/orders/${oMain.id}/close`,{});
  assert.equal(closedMain.state,"closed");
});

test("tickets queue assignment, linked incidents, work-hours contribution, and 30-order ledger with test isolation and CSV export (TASK-111..120, T25/T26/T39/T45/T52/T54/T56)",async()=>{
  const {c,terms}=await signCustomer();
  const stdOffer=(await historicalTemplateRates(await c.fetch("/catalog"))).offers.find((o:{sku_code:string})=>o.sku_code==="apparel-inspection-1")!;
  const admin=await staffLogin("admin");
  const receiving=await staffLogin("receiving");
  const inspector=await staffLogin("inspector");
  const support=admin;
  const addr=(await c.fetch("/me/receiving-address")).warehouse_address.id as string;
  const locId=((await receiving.fetch("/staff/desk")).locations.find((l:{code:string})=>l.code==="R-01")).id as string;

  // 1. Create a production order and a test order (is_test = true)
  const {draft:oProd}=await createAndPay(c,[{category_id:stdOffer.category_id,offer_id:stdOffer.offer_id,quantity:1,attributes:{name:"Ledger Prod Item"}}],terms);
  const {draft:oTest}=await createAndPay(c,[{category_id:stdOffer.category_id,offer_id:stdOffer.offer_id,quantity:1,attributes:{name:"Ledger Test Item"}}],terms);
  await pool.query("update orders set is_test=false where id=$1",[oProd.id]);
  await pool.query("update orders set is_test=true where id=$1",[oTest.id]);

  // Check in and assign 1 item to oProd, record step timings (1800s = 0.5h)
  const trk="SF"+randomUUID().replaceAll("-","").slice(0,10).toUpperCase();
  const adv=await c.fetch("/me/parcels",{address_id:addr,tracking_no:trk,carrier_code:"sf",order_ids:[oProd.id]},"POST",201);
  const pkg=await receiving.fetch("/staff/intake/check-in",{
    tracking_no:trk,carrier_code:"sf",advice_id:adv.id,weight_g:500,outer_media_ids:[await receiving.photo("intake_outer")]
  },"POST",201);
  const itemCode=newSampleCode();
  const unp=await receiving.fetch(`/staff/packages/${pkg.id}/items`,{
    revision:pkg.revision,items:[{code:itemCode,location_id:locId}]
  },"POST",201);
  await completeRecordedParcel(receiving,pkg.id,unp,1);
  const itemProd=unp.item_ids[0] as string;
  const pos=(await receiving.fetch("/staff/items/by-code?"+new URLSearchParams({code:itemCode}))).positions
    .find((p:{public_no:string})=>p.public_no===oProd.public_no)!;
  await receiving.fetch(`/staff/items/${itemProd}/identify`,{
    revision:1,order_line_id:pos.order_line_id,expected_item_id:pos.id,matches_advice:true,media_ids:[await receiving.photo("label_photo")]
  });
  const taskRow=(await inspector.fetch("/staff/desk")).tasks.find((tk:{public_no:string})=>tk.public_no===oProd.public_no)!;
  await inspector.fetch(`/staff/inspection-tasks/${taskRow.id}/steps`,{
    step_code:"prep",action:"record",seconds:600
  });
  await inspector.fetch(`/staff/inspection-tasks/${taskRow.id}/steps`,{
    step_code:"measure",action:"record",seconds:1200
  });

  // 2. Create a support ticket and verify category/assignee filters and staff assignment (TASK-111..114)
  const createdCase=await c.fetch("/me/cases",{
    order_id:oProd.id,
    category:"payment_refund",
    subject:"Question about invoice receipt",
    message:"Can I download my invoice receipt?",
  });
  const unassignedQueue=await support.fetch("/staff/tickets?category=payment_refund&assignee=unassigned");
  assert.ok(unassignedQueue.rows.some((r:{id:string})=>r.id===createdCase.id));

  const ticketView=await support.fetch(`/staff/tickets/${createdCase.id}`);
  assert.ok(Array.isArray(ticketView.staff_candidates) && ticketView.staff_candidates.length>0);
  const supportCandidate=ticketView.staff_candidates.find((u:{email:string})=>u.email==="support@qcwarehouse.test")??ticketView.staff_candidates[0];

  const assigned=await support.fetch(`/staff/tickets/${createdCase.id}/events`,{
    kind:"assign",
    revision:ticketView.revision,
    assignee_id:supportCandidate.id,
    body:"Assigning billing question to support specialist",
  });
  assert.equal(assigned.revision,ticketView.revision+1);

  const myQueue=await support.fetch("/staff/tickets?category=payment_refund&assignee=mine");
  assert.ok(myQueue.rows.some((r:{id:string})=>r.id===createdCase.id));

  // Add internal note and verify customer cannot see internal note or state_change events (T25/T54)
  await support.fetch(`/staff/tickets/${createdCase.id}/events`,{
    kind:"internal_note",
    revision:assigned.revision,
    body:"Internal billing check passed",
  });
  const custCaseView=await c.fetch(`/cases/${createdCase.id}`);
  assert.ok(custCaseView.events.every((e:{kind:string})=>e.kind==="message"));

  // 3. Verify AdminDesk overviewMetrics & disputes (TASK-116, TASK-117)
  const desk=await admin.fetch("/staff/admin/desk");
  assert.ok(desk.overviewMetrics);
  assert.ok(typeof desk.overviewMetrics.production_orders==="number" && desk.overviewMetrics.production_orders>=1);
  assert.ok(typeof desk.overviewMetrics.test_orders==="number" && desk.overviewMetrics.test_orders>=1);
  assert.ok(Array.isArray(desk.disputes));

  // 4. Verify 30-order ledger, work-hours & contribution, test isolation, and CSV export (TASK-118..120, T39, T56)
  const ledgerProd=await admin.fetch("/staff/admin/finance/ledger?include_test=0&limit=30");
  assert.equal(ledgerProd.summary.include_test,false);
  assert.equal(ledgerProd.summary.recomputable_balanced,true);
  assert.equal(ledgerProd.summary.all_channel_reconciled,true);
  assert.ok(ledgerProd.orders.every((r:{is_test:boolean})=>r.is_test===false),"Test orders must be excluded when include_test=0 (T39)");

  const prodRow=ledgerProd.orders.find((r:{order_id:string})=>r.order_id===oProd.id);
  assert.ok(prodRow,"Production order must appear in ledger");
  assert.equal(prodRow.inspection_seconds,1800);
  // Default hourly labor is 1500 cents ($15/h), so 1800s (0.5h) = 750 cents
  assert.equal(prodRow.labor_cost_cents,750);
  assert.equal(prodRow.contribution_cents,prodRow.net_inspection_cents+prodRow.storage_allocated_cents-prodRow.labor_cost_cents);
  assert.equal(prodRow.channel_reconciled,true);
  assert.ok(prodRow.provider_refs.length>=1);

  // Verify summing order rows equals summary totals (T56: 订单明细可重算汇总，代收运费单列)
  const sumNetInsp=ledgerProd.orders.reduce((n:number,r:{net_inspection_cents:number})=>n+r.net_inspection_cents,0);
  const sumShipping=ledgerProd.orders.reduce((n:number,r:{pass_through_shipping_cents:number})=>n+r.pass_through_shipping_cents,0);
  const sumLabor=ledgerProd.orders.reduce((n:number,r:{labor_cost_cents:number})=>n+r.labor_cost_cents,0);
  const sumContrib=ledgerProd.orders.reduce((n:number,r:{contribution_cents:number})=>n+r.contribution_cents,0);
  assert.equal(sumNetInsp,ledgerProd.summary.net_inspection_cents);
  assert.equal(sumShipping,ledgerProd.summary.pass_through_shipping_cents);
  assert.equal(sumLabor,ledgerProd.summary.total_labor_cost_cents);
  assert.equal(sumContrib,ledgerProd.summary.total_contribution_cents);

  // When include_test=1, oTest is included
  const ledgerAll=await admin.fetch("/staff/admin/finance/ledger?include_test=1&limit=200");
  assert.equal(ledgerAll.summary.include_test,true);
  assert.ok(ledgerAll.orders.some((r:{order_id:string;is_test:boolean})=>r.order_id===oTest.id && r.is_test===true));

  // Verify CSV export endpoint
  const csvRes=await admin.fetch("/staff/admin/finance/ledger.csv?include_test=0");
  assert.match(csvRes.csv,/^public_no,state,is_test,category_slug,service_code/);
  assert.ok(csvRes.csv.includes("SUMMARY,TOTAL,0,ALL,ALL"));
});

test("admin governance, terms preview/publish, multi-warehouse address & calendar, staff roles, privacy export/retention & backup drill (TASK-121..130, T04, T26, T27, T30, T37, T38, T40, T54)",async()=>{
  const {c,terms}=await signCustomer();
  const stdOffer=(await historicalTemplateRates(await c.fetch("/catalog"))).offers.find((o:{sku_code:string})=>o.sku_code==="apparel-inspection-1")!;
  const admin=await staffLogin("admin");
  const staffMember=await staffLogin("inspector");
  const adminMe=(await admin.fetch("/me")).actor as {id:string};
  const staffMemberMe=(await staffMember.fetch("/me")).actor as {id:string};
  const initialAddr=(await c.fetch("/me/receiving-address")).warehouse_address as {id:string};

  // 1. Create an order and submit under initial terms & initial SKU price (T27/T30/T40)
  const {draft:o1,quote:q1}=await createAndPay(
    c,
    [{category_id:stdOffer.category_id,offer_id:stdOffer.offer_id,quantity:1,attributes:{name:"Gov Historical Item"}}],
    terms
  );

  // Register an inbound parcel on initialAddr (T04)
  const trk="SF"+randomUUID().replaceAll("-","").slice(0,10).toUpperCase();
  const adv1=await c.fetch("/me/parcels",{
    address_id:initialAddr.id,
    tracking_no:trk,
    carrier_code:"sf",
    order_ids:[o1.id],
  },"POST",201);

  // 2. TASK-121: Publish a new SKU price version and verify o1 retains its historical price snapshot (T27/T40)
  const newPrice=await admin.seedArchivedTariff("apparel-inspection-1",
    {minimum:1,maximum:1,package_cents:2900,business_days:2});
  assert.ok(newPrice.version>=2);
  const o1Detail=await c.fetch(`/orders/${o1.id}`);
  assert.equal(o1Detail.price_cents,q1.amount_cents,"Historical order must retain original quoted price (T27/T40)");
  // Restore apparel-inspection-1 price to original rules so subsequent tests see standard baseline price
  await admin.seedArchivedTariff("apparel-inspection-1",stdOffer.rules);

  // 3. TASK-122: Create a draft terms version (preview), verify it's not yet in /public/terms, then publish it and verify old order consent snapshot is preserved (T30)
  const draftTerms=await admin.fetch("/staff/admin/terms",{
    kind:"terms",
    version:"2026.9-"+randomUUID().slice(0,8),
    content_md:"# Updated Terms 2026.9\n\nPreview draft content before effective publication.",
    publish_now:false,
  },"POST",201);
  assert.equal(draftTerms.state,"draft");
  const pubBefore=await c.fetch("/public/terms");
  assert.ok(!pubBefore.terms.some((t:{id:string})=>t.id===draftTerms.id),"Draft terms must not be active in /public/terms before publication");

  const publishedTerms=await admin.fetch(`/staff/admin/terms/${draftTerms.id}/publish`,{});
  assert.equal(publishedTerms.state,"published");
  const pubAfter=await c.fetch("/public/terms");
  assert.ok(pubAfter.terms.some((t:{id:string})=>t.id===draftTerms.id),"Published terms must become active in /public/terms");

  const oldConsent=(await pool.query("select terms_version_ids from consents where order_id=$1",[o1.id])).rows[0];
  assert.ok(!oldConsent.terms_version_ids.includes(draftTerms.id),"Historical order consent must retain original terms_version_ids (T30)");

  // 4. TASK-123: Multi-warehouse addresses (candidate + unique default switch + historical advice preservation) & business calendar (T04)
  const candidateAddr=await admin.fetch("/staff/admin/warehouse-addresses",{
    address_zh:"浙江省杭州市萧山区候选仓 88 号",
    address_en:"No. 88 Candidate Warehouse, Xiaoshan, Hangzhou",
    contact_name:"Candidate Receiver",
    contact_phone:"13900008888",
    is_default:false,
  });
  assert.equal(candidateAddr.is_default,false);
  assert.equal(candidateAddr.active,true);

  // Switch candidateAddr to unique default
  const promotedAddr=await admin.fetch(`/staff/admin/warehouse-addresses/${candidateAddr.id}`,{
    is_default:true,
  });
  assert.equal(promotedAddr.is_default,true);
  const currentDefault=await c.fetch("/me/receiving-address");
  assert.equal(currentDefault.warehouse_address.id,candidateAddr.id);
  const switchedAt=(await c.fetch("/me/desk")).warehouse_address_changed_at;
  assert(switchedAt);
  await admin.fetch(`/staff/admin/warehouse-addresses/${candidateAddr.id}`,{is_default:true});
  assert.equal((await c.fetch("/me/desk")).warehouse_address_changed_at,switchedAt);
  const newCustomer=(await signCustomer()).c;
  const newDesk=await newCustomer.fetch("/me/desk");
  assert.equal(newDesk.profile.warehouse_address.id,candidateAddr.id);
  assert.equal(newDesk.warehouse_address_changed_at,null);

  // Cannot deactivate current default address without promoting another first
  const deactDefault=await admin.fetch(`/staff/admin/warehouse-addresses/${candidateAddr.id}`,{active:false},"POST",409);
  assert.equal(deactDefault.error.code,"DEFAULT_ADDRESS_REQUIRED");

  // Restore original default address and deactivate candidateAddr while verifying adv1 still references initialAddr
  await admin.fetch(`/staff/admin/warehouse-addresses/${initialAddr.id}`,{is_default:true});
  const deactivated=await admin.fetch(`/staff/admin/warehouse-addresses/${candidateAddr.id}`,{active:false});
  assert.equal(deactivated.active,false);
  const advRow=(await pool.query("select address_id from package_advices where id=$1",[adv1.id])).rows[0];
  assert.equal(advRow.address_id,initialAddr.id,"Historical parcel advice must retain its original address_id (T04)");

  // Configure business calendar
  const cal=await admin.fetch("/staff/admin/calendar",{
    holidays:["2026-10-01","2026-10-02"],
    extra_workdays:["2026-10-10"],
  });
  assert.deepEqual(cal.holidays,["2026-10-01","2026-10-02"]);
  assert.deepEqual(cal.extra_workdays,["2026-10-10"]);

  // 5. TASK-124: Staff role assignment, self-lockout guard, and disable/restore (T26)
  const selfStrip=await admin.fetch(`/staff/users/${adminMe.id}/roles`,{
    roles:["support"],
    reason:"Attempt to strip own super_admin",
  },"POST",409);
  assert.equal(selfStrip.error.code,"SELF_LOCKOUT_FORBIDDEN","Super admin must not strip own super_admin role");

  const updatedRoles=await admin.fetch(`/staff/users/${staffMemberMe.id}/roles`,{
    roles:["inspector","reviewer"],
    reason:"Grant reviewer role after qualification",
  });
  assert.deepEqual(updatedRoles.roles,["inspector","reviewer"]);

  // Disable staffMember and verify active session is immediately rejected (T26)
  await admin.fetch(`/staff/users/${staffMemberMe.id}/status`,{
    status:"disabled",
    reason:"Temporary leave",
  });
  await staffMember.fetch("/staff/desk",undefined,"GET",401);

  await admin.fetch(`/staff/users/${staffMemberMe.id}/status`,{
    status:"active",
    reason:"Returned from leave",
  });
  await admin.fetch(`/staff/users/${staffMemberMe.id}/roles`,{
    roles:["inspector"],
    reason:"Restore default inspector role",
  });
  await staffMember.login("inspector@qcw.test");

  // 6. TASK-129: Customer privacy data export & deletion request with retention exceptions (PAGE-C16, T54)
  const exported=await c.fetch("/me/privacy/export");
  assert.ok(exported.orders.some((o:{id:string})=>o.id===o1.id));
  assert.equal(exported.retention_exceptions.active_orders,1);
  assert.equal(exported.retention_exceptions.can_close_immediately,false);
  assert.equal(exported.retention_exceptions.financial_and_audit_retained,true);

  const delReq=await c.fetch("/me/privacy/requests",{
    kind:"deletion",
    note:"Please review account deletion and retention obligations",
  },"POST",201);
  assert.match(delReq.public_no,/^PRV-/);
  assert.equal(delReq.retention_exceptions.active_orders,1);
  assert.equal(delReq.retention_exceptions.can_close_immediately,false);

  // Attempting immediate account closure while o1 is active must be blocked with 409
  const reauthStart=await c.fetch("/auth/reauth/start",{},"POST",202);
  await c.fetch("/auth/reauth/verify",{challenge_id:reauthStart.challenge_id,code:reauthStart.demo_code});
  const closeBlocked=await c.fetch("/me/account/close",{},"POST",409);
  assert.equal(closeBlocked.error.code,"ACCOUNT_HAS_ACTIVE_OBLIGATIONS");

  // 7. TASK-125 & TASK-130: System health check, recovery drill, and immutable audit log query
  const health=await admin.fetch("/staff/admin/system-health");
  assert.equal(health.healthy,true);
  assert.ok(health.immutable_triggers.includes("immutable_audit"));
  assert.ok(health.immutable_triggers.includes("freeze_report"));

  const drill=await admin.fetch("/staff/admin/recovery-runs",{
    note:"Scheduled point-in-time recovery verification drill",
  },"POST",201);
  assert.ok(drill.id);
  assert.equal(drill.reconciliation.verified,true);

  const auditRes=await admin.fetch(`/staff/audit?actor_id=${adminMe.id}&action=record_recovery_run`);
  assert.ok(auditRes.rows.some((r:{entity_id:string;action:string})=>r.entity_id===drill.id && r.action==="record_recovery_run"));
});

test("tracking monitor, exception episode deduplication, dual-control overdue disposal guard, and post-restore security replay (TASK-158, TASK-159, TASK-164, TASK-172, TASK-173, TASK-174)",async()=>{
  const admin=await staffLogin("admin");
  const reviewer=await staffLogin("reviewer");
  const receiving=await staffLogin("receiving");
  const {c,registration,terms}=await signCustomer();
  const stdOffer=(await historicalTemplateRates(await c.fetch("/catalog"))).offers.find((o:{sku_code:string})=>o.sku_code==="apparel-inspection-1")!;
  const {draft:o1}=await createAndPay(
    c,
    [{category_id:stdOffer.category_id,offer_id:stdOffer.offer_id,quantity:1,attributes:{name:"Tracking & Disposal Item"}}],
    terms
  );

  // 1. TASK-158, TASK-159, TASK-164: Create parcel advice and test delivered-unreceived queue (T69/T78) + exception episode deduplication (T77)
  const waybill="ZTO"+randomUUID().slice(0,8).toUpperCase();
  const adv=await c.fetch("/me/parcels",{
    address_id:registration.warehouse_address.id,
    carrier_code:"zto",
    tracking_no:waybill,
    order_ids:[o1.id],
  },"POST",201);
  const {rows:[tracker]}=await pool.query("select id from tracking_records where advice_id=$1 order by generation desc limit 1",[adv.id]);
  const trackerId=tracker.id as string;

  const token=randomBytes(32).toString("hex"),salt=randomBytes(32).toString("hex");
  await pool.query(`insert into tracking_subscriptions(tracker_id,provider,callback_token,salt_ciphertext,credential_version,status)
    values($1,'kuaidi100',$2,$3,'test','active')`,[trackerId,token,encryptSecret(salt)]);
  const callback="/webhooks/tracking/kuaidi100/"+token;
  async function pushCallback(payload:object) {
    const param=JSON.stringify(payload);
    const sign=createHash("md5").update(param+salt).digest("hex").toUpperCase();
    const res=await handle(new Request(origin+"/api/v1"+callback,{method:"POST",body:new URLSearchParams({sign,param})}),callback);
    assert.equal(res.status,200);
    for(let i=0;i<50;i++){if(!await workOnce())break;}
  }

  // Carrier reports delivered before warehouse check-in -> must appear in delivered_unreceived (T69/T78)
  await pushCallback({
    status:"polling",
    lastResult:{
      com:"zhongtong",nu:waybill,state:"3",
      data:[{context:"快件已在门卫室签收",ftime:"2026-11-06 10:00:00",statusCode:"301"}],
    },
  });
  const mon1=await admin.fetch("/staff/tracking/monitor");
  assert.ok(mon1.carriers.length>=6,"Monitor must expose active carriers");
  assert.ok(mon1.delivered_unreceived.some((d:{tracking_id:string})=>d.tracking_id===trackerId),"Carrier delivered without physical check-in must appear in delivered_unreceived (T69/T78)");

  // Carrier reports exception (Episode 1)
  await pushCallback({
    status:"polling",
    lastResult:{
      com:"zhongtong",nu:waybill,state:"2",
      data:[
        {context:"快件派送异常：收件地址无人接听",ftime:"2026-11-06 12:00:00",statusCode:"201"},
        {context:"快件已在门卫室签收",ftime:"2026-11-06 10:00:00",statusCode:"301"},
      ],
    },
  });
  const notifsAfterEp1_a=(await c.fetch("/me/notifications")).rows.filter((n:{template:string})=>n.template==="tracking.exception_opened");
  assert.equal(notifsAfterEp1_a.length,1,"Episode 1 exception must trigger exactly 1 notification (T77)");

  // Second callback within same exception episode -> must NOT create a second notification (T77 deduplication)
  await pushCallback({
    status:"polling",
    lastResult:{
      com:"zhongtong",nu:waybill,state:"2",
      data:[
        {context:"快件异常处理中：等待二次联系",ftime:"2026-11-06 13:00:00",statusCode:"202"},
        {context:"快件派送异常：收件地址无人接听",ftime:"2026-11-06 12:00:00",statusCode:"201"},
      ],
    },
  });
  const notifsAfterEp1_b=(await c.fetch("/me/notifications")).rows.filter((n:{template:string})=>n.template==="tracking.exception_opened");
  assert.equal(notifsAfterEp1_b.length,1,"Repeated exception callbacks in same episode must deduplicate notification (T77)");

  // Staff acknowledges Episode 1 alert
  const monEp1=await admin.fetch("/staff/tracking/monitor");
  const alertEp1=monEp1.alerts.find((a:{tracker_id:string;kind:string;episode:number})=>a.tracker_id===trackerId && a.kind==="exception" && a.episode===1);
  assert.ok(alertEp1,"Episode 1 alert must be listed in monitor");
  const acked=await admin.fetch(`/staff/tracking-alerts/${alertEp1.id}`,{action:"acknowledge",note:"Contacting carrier"});
  assert.equal(acked.state,"acknowledged");

  // Carrier resumes normal transit -> automatically resolves Episode 1
  await pushCallback({
    status:"polling",
    lastResult:{
      com:"zhongtong",nu:waybill,state:"0",
      data:[
        {context:"快件已恢复正常派送中转",ftime:"2026-11-06 14:00:00",statusCode:"001"},
        {context:"快件异常处理中：等待二次联系",ftime:"2026-11-06 13:00:00",statusCode:"202"},
      ],
    },
  });
  const {rows:[resolvedEp1]}=await pool.query("select state from tracking_alerts where id=$1",[alertEp1.id]);
  assert.equal(resolvedEp1.state,"resolved","Normal transit event must auto-resolve Episode 1 alert");

  // Carrier enters a new exception later -> opens Episode 2 and delivers a 2nd notification (T77)
  await pushCallback({
    status:"polling",
    lastResult:{
      com:"zhongtong",nu:waybill,state:"2",
      data:[
        {context:"快件二次派送异常：园区临时封闭",ftime:"2026-11-06 16:00:00",statusCode:"203"},
        {context:"快件已恢复正常派送中转",ftime:"2026-11-06 14:00:00",statusCode:"001"},
      ],
    },
  });
  const notifsAfterEp2=(await c.fetch("/me/notifications")).rows.filter((n:{template:string})=>n.template==="tracking.exception_opened");
  assert.equal(notifsAfterEp2.length,2,"New exception episode (Episode 2) after recovery must send a new notification (T77)");

  const monEp2=await admin.fetch("/staff/tracking/monitor");
  const alertEp2=monEp2.alerts.find((a:{tracker_id:string;kind:string;episode:number})=>a.tracker_id===trackerId && a.kind==="exception" && a.episode===2);
  assert.ok(alertEp2,"Episode 2 alert must exist");
  const manualResolved=await admin.fetch(`/staff/tracking-alerts/${alertEp2.id}`,{action:"resolve",note:"Gate reopened"});
  assert.equal(manualResolved.state,"resolved");

  // 2. TASK-172: Overdue/restricted disposal queue, dual-control approval, list_hash guard, and production execution switch (PAGE-M05, T104)
  const outerPhoto=await receiving.photo("intake_outer");
  const pkg=await receiving.fetch("/staff/intake/check-in",{
    tracking_no:waybill,advice_id:adv.id,carrier_code:"zto",outer_media_ids:[outerPhoto],
  },"POST",201);
  const desk=await receiving.fetch("/staff/desk");
  const locId=desk.locations.find((l:{code:string})=>l.code==="R-01").id;
  const itemCode="DSP-"+randomUUID().slice(0,8).toUpperCase();
  const createdItems=await receiving.fetch(`/staff/packages/${pkg.id}/items`,{
    revision:pkg.revision,
    items:[{code:itemCode,location_id:locId}],
  },"POST",201);
  const dispItemId=createdItems.item_ids[0] as string;

  // Expire storage_until so the item is overdue
  await pool.query("update warehouse_items set storage_until=now()-interval '5 days' where id=$1",[dispItemId]);

  const dispQueue=await admin.fetch("/staff/disposals");
  assert.ok(dispQueue.overdue_items.some((i:{id:string})=>i.id===dispItemId),"Expired item must appear in overdue_items queue");

  const {rows:[custOrg]}=await pool.query("select org_id from orders where id=$1",[o1.id]);
  const dispCase=await receiving.fetch("/staff/disposals",{
    org_id:custOrg.org_id,
    item_ids:[dispItemId],
    reason:"Overdue > 30 days after two customer notices",
    legal_basis_version:"TOS-2026-V2",
  },"POST",201);
  assert.equal(dispCase.state,"pending_approval");
  assert.ok(dispCase.list_hash);

  // Requester cannot self-approve (dual-control guard)
  const selfApprove=await receiving.fetch(`/staff/disposals/${dispCase.id}/approve`,{
    revision:dispCase.revision,
    list_hash:dispCase.list_hash,
    reason:"Self approval attempt",
  },"POST",403);
  assert.equal(selfApprove.error.code,"SELF_REVIEW_FORBIDDEN");

  // Independent reviewer with tampered list_hash must fail with 409 DISPOSAL_LIST_CHANGED
  const wrongHash=await reviewer.fetch(`/staff/disposals/${dispCase.id}/approve`,{
    revision:dispCase.revision,
    list_hash:"0000000000000000000000000000000000000000000000000000000000000000",
    reason:"Tampered hash",
  },"POST",409);
  assert.equal(wrongHash.error.code,"DISPOSAL_LIST_CHANGED");

  // Independent reviewer approves with matching list_hash
  const approvedCase=await reviewer.fetch(`/staff/disposals/${dispCase.id}/approve`,{
    revision:dispCase.revision,
    list_hash:dispCase.list_hash,
    reason:"Verified overdue notices and item list snapshot",
  });
  assert.equal(approvedCase.state,"approved");

  // Executing disposal while production switch is disabled must be blocked (T104)
  const execBlocked=await admin.fetch(`/staff/disposals/${dispCase.id}/execute`,{
    revision:approvedCase.revision,
    method:"destroy",
    witness_note:"Attempt before production switch enabled",
  },"POST",409);
  assert.equal(execBlocked.error.code,"DISPOSAL_EXECUTION_DISABLED");

  // Enable production disposal switch with formal legal basis, execute, then turn switch back off
  await admin.fetch("/staff/admin/disposal-execution-switch",{
    enabled:true,
    legal_basis_version:"TOS-2026-V2",
    reason:"Legal counsel approved disposal policy v2",
  });
  try {
    const executedCase=await admin.fetch(`/staff/disposals/${dispCase.id}/execute`,{
      revision:approvedCase.revision,
      method:"destroy",
      witness_note:"Dual-person physical disposal completed",
    });
    assert.equal(executedCase.state,"executed");
    const {rows:[afterDisp]}=await pool.query("select custody_state,location_id from warehouse_items where id=$1",[dispItemId]);
    assert.equal(afterDisp.custody_state,"disposed");
    assert.equal(afterDisp.location_id,null);
  } finally {
    await admin.fetch("/staff/admin/disposal-execution-switch",{
      enabled:false,
      legal_basis_version:"TOS-2026-V2",
      reason:"Reset switch after test",
    });
  }

  // 3. TASK-173: Post-restore replay manifest (revoked sessions, suppressed emails) & external payment/handover reconciliation (T105, T106)
  const adminActorId=(await admin.fetch("/me")).actor.id as string;
  const {rows:[adminSession]}=await pool.query(
    `insert into sessions(id,user_id,kind,token_hash,auth_version,expires_at)
     values(gen_random_uuid(),$1,'staff',$2,1,now()+interval '1 day')
     returning id`,
    [adminActorId,"resurrected-token-"+randomUUID()]
  );
  const replayEmail=`resurrected-${randomUUID().slice(0,8)}@example.com`;
  const replayDrill=await admin.fetch("/staff/admin/recovery-runs",{
    environment:"staging-pitr-drill",
    backup_reference:"pg-basebackup-20261107-01",
    rpo_seconds:0,
    rto_seconds:38,
    revoked_session_ids:[adminSession.id],
    suppressed_emails:[replayEmail],
    notes:"Verify T105 post-restore revocation replay and T106 payment/handover reconciliation",
  },"POST",201);
  assert.equal(replayDrill.replayed.sessions_revoked,1,"Post-restore replay must revoke resurrected session IDs (T105)");
  assert.equal(replayDrill.replayed.emails_suppressed,1,"Post-restore replay must re-apply email suppressions (T105)");
  assert.equal(replayDrill.reconciliation.verified,true,"External payment and shipment handover reconciliation must verify cleanly (T106)");

  const {rows:[checkSess]}=await pool.query("select revoked_at from sessions where id=$1",[adminSession.id]);
  assert.ok(checkSess.revoked_at,"Resurrected session must have revoked_at set after recovery replay");
});

test("Week 28 full-chain regression: 1/5-item standard & 3-item compare, 3-to-2 with late-arriving 3rd sample, selective split outbound, and production catalog purity (TASK-136 to TASK-140, T43-T62, T107-T111)",async()=>{
  const {c,registration,terms}=await signCustomer();
  const other=await signCustomer();
  const receiving=await staffLogin("receiving");
  const inspector=await staffLogin("inspector");
  const reviewer=await staffLogin("reviewer");
  const admin=await staffLogin("admin");

  const desk=await receiving.fetch("/staff/desk");
  const locId=(desk.locations.find((l:{code:string})=>l.code==="R-01")??desk.locations[0]).id as string;
  const catalog=await c.fetch("/catalog");
  const apparelInspect=catalog.offers.find((o:{sku_code:string})=>o.sku_code==="apparel-inspection-1")!;
  const apparelCompare=catalog.offers.find((o:{sku_code:string})=>o.sku_code==="apparel-compare-3")!;

  // 1. TASK-137 (T59, T60): 5-item standard inspection order -> creates 5 expected_items and 5 individual inspection tasks upon assignment
  const {draft:fiveOrder}=await createAndPay(
    c,
    [{
      category_id:apparelInspect.category_id,
      offer_id:apparelInspect.offer_id,
      quantity:5,
      items:Array.from({length:5},(_,i)=>({sample_code:`STD5-${i+1}`,size_label:"M",color_declared:"Black"})),
    }],
    terms
  );
  const fiveDetail=await c.fetch(`/orders/${fiveOrder.id}`);
  assert.equal(fiveDetail.items.length,5,"5-item standard order must create 5 expected_items positions (T60)");

  const fiveWaybill="SF"+randomUUID().replaceAll("-","").slice(0,10).toUpperCase();
  const fiveAdv=await c.fetch("/me/parcels",{
    address_id:registration.warehouse_address.id,
    carrier_code:"sf",
    tracking_no:fiveWaybill,
    order_ids:[fiveOrder.id],
  },"POST",201);
  const fivePkg=await receiving.fetch("/staff/intake/check-in",{
    tracking_no:fiveWaybill,
    advice_id:fiveAdv.id,
    carrier_code:"sf",
    outer_media_ids:[await receiving.photo("intake_outer")],
  },"POST",201);
  const fiveIntake=await receiving.fetch(`/staff/packages/${fivePkg.id}/items`,{
    revision:fivePkg.revision,
    items:Array.from({length:5},()=>({code:newSampleCode(),location_id:locId})),
  },"POST",201);
  assert.equal(fiveIntake.item_ids.length,5);

  await completeRecordedParcel(receiving,fivePkg.id,fiveIntake,5);
  for(let i=0;i<5;i++) {
    await receiving.fetch(`/staff/items/${fiveIntake.item_ids[i]}/assign`,{
      revision:1,
      order_line_id:fiveDetail.items[i].order_line_id,
      expected_item_id:fiveDetail.items[i].id,
      evidence_ids:[await receiving.photo("label_photo")],
    });
  }
  const fiveQueued=await c.fetch(`/orders/${fiveOrder.id}`);
  assert.equal(fiveQueued.state,"queued","5-item order must transition to queued once all 5 items are assigned");
  const {rows:fiveTasks}=await pool.query(
    "select t.id from inspection_tasks t join order_lines l on l.id=t.order_line_id where l.order_id=$1",
    [fiveOrder.id]
  );
  assert.equal(fiveTasks.length,5,"5-item standard inspection must generate 5 per-item inspection_tasks");

  // 2. TASK-138 (T47): 3-item comparison order -> 2 items arrive -> convert-to-two -> 2 items inspected & report published -> 3rd late item arrives later and is independently returned to seller
  const {draft:cmp3Order}=await createAndPay(
    c,
    [{
      category_id:apparelCompare.category_id,
      offer_id:apparelCompare.offer_id,
      quantity:3,
      items:[
        {sample_code:"CMP-A",size_label:"L",color_declared:"Navy"},
        {sample_code:"CMP-B",size_label:"L",color_declared:"Navy"},
        {sample_code:"CMP-C-LATE",size_label:"L",color_declared:"Navy"},
      ],
    }],
    terms
  );
  const cmp3Detail=await c.fetch(`/orders/${cmp3Order.id}`);
  assert.equal(cmp3Detail.items.length,3);

  const earlyWaybill="ZTO"+randomUUID().replaceAll("-","").slice(0,10).toUpperCase();
  const earlyAdv=await c.fetch("/me/parcels",{
    address_id:registration.warehouse_address.id,
    carrier_code:"zto",
    tracking_no:earlyWaybill,
    order_ids:[cmp3Order.id],
  },"POST",201);
  const earlyPkg=await receiving.fetch("/staff/intake/check-in",{
    tracking_no:earlyWaybill,
    advice_id:earlyAdv.id,
    carrier_code:"zto",
    outer_media_ids:[await receiving.photo("intake_outer")],
  },"POST",201);
  const earlyItems=await receiving.fetch(`/staff/packages/${earlyPkg.id}/items`,{
    revision:earlyPkg.revision,
    items:[{code:newSampleCode(),location_id:locId},{code:newSampleCode(),location_id:locId}],
  },"POST",201);

  for(let i=0;i<2;i++) {
    await receiving.fetch(`/staff/items/${earlyItems.item_ids[i]}/assign`,{
      revision:1,
      order_line_id:cmp3Detail.items[i].order_line_id,
      expected_item_id:cmp3Detail.items[i].id,
      evidence_ids:[await receiving.photo("label_photo")],
    });
    await receiving.fetch(`/staff/items/${earlyItems.item_ids[i]}/identify`,{
      revision:2,
      matches_advice:true,
      evidence_ids:[await receiving.photo("label_photo")],
    });
  }

  await completeRecordedParcel(receiving,earlyPkg.id,earlyItems,2);
  assert.equal((await c.fetch(`/orders/${cmp3Order.id}`)).state,"awaiting_samples");
  // Convert 3-item comparison to 2-item comparison before 3rd sample arrives (T47)
  const convRes=await c.fetch(`/orders/${cmp3Order.id}/convert-to-two`,{
    expected_item_id:cmp3Detail.items[2].id,
    reason:"Supplier delayed 3rd sample; proceed with 2-item comparison",
  });
  assert.equal(convRes.state,"queued");
  assert.equal(convRes.adjustment_cents,-2000);
  assert.ok(convRes.refund_ticket_id,"3-to-2 conversion must create exactly 1 refund review ticket");

  // Complete inspection & publish report for the converted 2-item comparison order
  const {rows:cmp2Tasks}=await pool.query(
    "select t.id,t.revision from inspection_tasks t join order_lines l on l.id=t.order_line_id where l.order_id=$1 order by t.id",
    [cmp3Order.id]
  );
  assert.equal(cmp2Tasks.length,1);
  for(const tk of cmp2Tasks) {
    const started=await inspector.fetch(`/staff/inspection-tasks/${tk.id}/start`,{revision:tk.revision});
    const view=await inspector.fetch(`/staff/inspection-tasks/${tk.id}`);
    await submitRequiredChecks(inspector,tk.id,started.revision,view);
  }
  const cmp3AfterTasks=await c.fetch(`/orders/${cmp3Order.id}`);
  const cmpReport=await inspector.fetch(`/staff/orders/${cmp3Order.id}/report/submit`,{
    revision:cmp3AfterTasks.revision,
    task_ids:cmp2Tasks.map((t:{id:string})=>t.id),
  });
  await reviewCandidate(reviewer,`/staff/reports/${cmpReport.id}`,1);
  for(let i=0;i<50;i++){if(!await workOnce())break;}
  const cmp3Published=await c.fetch(`/orders/${cmp3Order.id}`);
  assert.equal(cmp3Published.state,"report_ready");

  // Now the 3rd late-arriving parcel physically arrives at the warehouse (T47)
  const lateWaybill="YTO"+randomUUID().replaceAll("-","").slice(0,10).toUpperCase();
  const lateAdv=await c.fetch("/me/parcels",{
    address_id:registration.warehouse_address.id,
    carrier_code:"yto",
    tracking_no:lateWaybill,
    order_ids:[cmp3Order.id],
    late_comparison_order_id:cmp3Order.id,
  },"POST",201);
  const latePkg=await receiving.fetch("/staff/intake/check-in",{
    tracking_no:lateWaybill,
    advice_id:lateAdv.id,
    carrier_code:"yto",
    outer_media_ids:[await receiving.photo("intake_outer")],
  },"POST",201);
  assert.equal(latePkg.state,"quarantined");
  assert.equal(cmp3Published.late_sample_registration,true);
  const lateActions=await c.fetch("/actions");
  const lateAction=lateActions.rows.find((action:{order_public_no:string;summary:string})=>action.order_public_no===cmp3Order.public_no&&action.summary==="Late parcel needs verification");
  assert.ok(lateAction);
  const lateCasePath=`/cases/${lateAction.id}`;
  const lateCase=await c.fetch(lateCasePath);
  await c.fetch(lateCasePath+"/messages",{revision:lateCase.revision,body:"The seller tracking number is correct."});
  const lateBlocked=await receiving.fetch(`/staff/packages/${latePkg.id}/items`,{
    revision:latePkg.revision,items:[{code:newSampleCode(),location_id:locId}],
  },"POST",409);
  assert.equal(lateBlocked.error.code,"PACKAGE_QUARANTINED");
  const clearedLate=await receiving.fetch(`/staff/packages/${latePkg.id}/late-sample-review`,{
    revision:latePkg.revision,reason:"The return label and receiving code match the late third comparison sample.",
  });
  assert.equal(clearedLate.state,"checked_in");
  assert.equal((await c.fetch(lateCasePath)).state,"waiting_internal");
  assert.equal((await c.fetch(`/orders/${cmp3Order.id}`)).state,"report_ready");
  const lateIntake=await receiving.fetch(`/staff/packages/${latePkg.id}/items`,{
    revision:clearedLate.revision,
    items:[{code:newSampleCode(),location_id:locId}],
  },"POST",201);
  // The late third item is for separate custody only; it cannot reopen the published comparison.
  assert.equal((await c.fetch(`/orders/${cmp3Order.id}`)).state,"report_ready");
  const lateItemId=lateIntake.item_ids[0] as string;

  // Late item cannot be assigned to the already-dropped 3rd position
  const assignDropped=await receiving.fetch(`/staff/items/${lateItemId}/assign`,{
    revision:1,
    order_line_id:cmp3Detail.items[2].order_line_id,
    expected_item_id:cmp3Detail.items[2].id,
    evidence_ids:[await receiving.photo("label_photo")],
  },"POST",409);
  assert.ok(assignDropped.error.code);

  // Customer still sees the late item in /me/items and can independently instruct return to seller (T47, T107)
  const myItems=(await c.fetch("/me/items")).items as {item_id:string;allowed_actions:string[]}[];
  const foundLate=myItems.find(x=>x.item_id===lateItemId);
  assert.ok(foundLate,"Late-arriving 3rd sample must remain traceable in customer's /me/items (T47)");
  assert.ok(foundLate.allowed_actions.includes("request_disposition"));

  const termsId=terms.find((t:{kind:string})=>t.kind==="terms")!.id as string;
  const lateDisp=await c.fetch(`/me/items/${lateItemId}/dispositions`,{
    action:"return_to_seller",
    destination:{
      recipient:"Seller Return Warehouse",
      phone:"13800009999",
      address:"No. 99 Seller Road, Guangzhou",
    },
    return_info:{
      requested_from_seller:true,
      customer_pays_shipping:true,
    },
    terms_version_id:termsId,
  },"POST",201);
  assert.ok(lateDisp.id);

  // 3. TASK-139 (T50, T51): Selective split disposition on the 2-item order (Item 1 -> forwarder, Item 2 -> return to seller)
  const dispForward=await c.fetch(`/orders/${cmp3Order.id}/dispositions`,{
    item_id:earlyItems.item_ids[0],
    action:"to_forwarder",
    destination:{
      recipient:"Forwarder Shenzhen",
      phone:"13900001111",
      address:"Forwarder Bay 12, Shenzhen",
      member_code:registration.receiving_code,
    },
    terms_version_id:termsId,
  },"POST",201);
  const dispReturn=await c.fetch(`/orders/${cmp3Order.id}/dispositions`,{
    item_id:earlyItems.item_ids[1],
    action:"return_to_seller",
    destination:{
      recipient:"Seller Return Dept",
      phone:"13800002222",
      address:"Seller Park 8, Hangzhou",
    },
    return_info:{
      requested_from_seller:true,
      customer_pays_shipping:true,
    },
    terms_version_id:termsId,
  },"POST",201);
  assert.ok(dispForward.id);
  assert.ok(dispReturn.id);

  // Attempting to merge two seller returns is blocked by BATCH_MISMATCH; each seller return forms its own traceable batch (T47, T76, T107)
  const mergeReturnErr=await c.fetch("/dispatch-batches",{
    disposition_ids:[dispReturn.id,lateDisp.id],
  },"POST",409);
  assert.equal(mergeReturnErr.error.code,"BATCH_MISMATCH");

  const lateReturnBatch=await c.fetch("/dispatch-batches",{
    disposition_ids:[lateDisp.id],
  },"POST",201);
  assert.ok(lateReturnBatch.batch_id);

  // 4. TASK-140 (T57, T58): Verify cross-tenant IDOR & offline version conflict recovery
  await other.c.fetch(`/orders/${cmp3Order.id}`,undefined,"GET",404);
  await other.c.fetch(`/orders/${cmp3Order.id}/report`,undefined,"GET",404);
  await c.fetch("/staff/admin/system-health",undefined,"GET",403);
});

test("Week 29 & Week 30 rehearsal archiving, Hong Kong legal entity configuration, and §23 go-live gate enforcement (TASK-141 to TASK-150, TASK-165)",async()=>{
  const {c}=await signCustomer();
  const admin=await staffLogin("admin");

  // Customer cannot access launch readiness or signoff endpoints
  await c.fetch("/staff/admin/launch-readiness",undefined,"GET",403);
  await c.fetch("/staff/admin/legal-entity",{
    entity_name:"Unauthorized Co",
    entity_address:"123 Fake St",
    br_number:"BR-000",
    support_email:"fake@example.com",
  },"POST",403);

  // 1. Initial launch readiness check before legal entity & 5 rehearsal scenarios are archived
  const initialReadiness=await admin.fetch("/staff/admin/launch-readiness");
  assert.equal(initialReadiness.gates.warehouse_address,false);
  assert.equal(initialReadiness.gates.legal_terms,false);
  assert.equal(initialReadiness.gates.legal_entity_configured,false);
  assert.equal(initialReadiness.gates.rehearsal_sets_completed,false);
  assert.equal(initialReadiness.gates.task_243_production_approval,false);
  assert.ok(initialReadiness.missing_gates.includes("task_243_production_approval"));
  assert.equal(initialReadiness.effective_mode,"staging_only");
  assert.equal(typeof initialReadiness.in_flight_summary.in_flight_orders,"number");

  const {rows:enabledOffers}=await pool.query("update service_offers set enabled=false where enabled returning id");
  try {
    assert.equal((await admin.fetch("/staff/admin/launch-readiness")).gates.catalog_purity,false);
  } finally {
    await pool.query("update service_offers set enabled=true where id=any($1::uuid[])",[enabledOffers.map(offer=>offer.id)]);
  }
  const {rows:[unauditedRate]}=await pool.query(`insert into shipping_rate_versions(id,version,rules,effective_at,published_by)
    select $1,(select max(version)+1 from shipping_rate_versions),rules,now(),published_by
    from shipping_rate_versions order by version desc limit 1 returning id,rules`,[randomUUID()]);
  assert.equal((await admin.fetch("/staff/admin/launch-readiness")).gates.shipping_rates,false);
  const publishedRate=await admin.fetch("/staff/admin/shipping-rates",unauditedRate.rules,"POST",201);
  assert.equal((await admin.fetch("/staff/admin/launch-readiness")).gates.shipping_rates,true);
  await pool.query("update shipping_rate_versions set effective_at=now()+interval '1 day' where id=$1",[publishedRate.id]);
  assert.equal((await admin.fetch("/staff/admin/launch-readiness")).gates.shipping_rates,false);
  await pool.query("update shipping_rate_versions set effective_at=now() where id=$1",[publishedRate.id]);

  // 2. Configure Hong Kong legal entity metadata (TASK-146 / Appendix C.12)
  const legalEntity=await admin.fetch("/staff/admin/legal-entity",{
    entity_name:"QC Warehouse Hong Kong Limited",
    entity_address:"Unit 1208, 12/F, Harbour Centre, Wan Chai, Hong Kong",
    br_number:"HK-BR-76543210",
    support_email:"legal-support@qcwarehouse.com",
  },"POST",200);
  assert.equal(legalEntity.entity_name,"QC Warehouse Hong Kong Limited");
  assert.equal(legalEntity.br_number,"HK-BR-76543210");

  // 3. Archive all 5 rehearsal scenarios (TASK-141 to TASK-145, TASK-165) with environment separation & reverification
  const scenarios=[
    {scenario:"set_1_standard",environment:"real_warehouse",media_count:18,carrier_codes:["sf"],reverified:true,notes:"Set 1: Standard intake -> inspection -> report PDF -> disposition & handover verified"},
    {scenario:"set_2_weak_network",environment:"real_warehouse",media_count:14,carrier_codes:["yto"],reverified:true,notes:"Set 2: Handheld weak network retry, offline draft recovery, label readback & bin move verified"},
    {scenario:"set_3_return_retain",environment:"real_warehouse",media_count:16,carrier_codes:["zto","sf"],reverified:true,notes:"Set 3: Return to seller, reference retention, and multi-item consolidation/split batch verified"},
    {scenario:"set_4_recovery_alerts",environment:"staging",media_count:10,carrier_codes:["ems"],reverified:true,notes:"Set 4: Carrier return receipt, background job alert & manual retry recovery verified"},
    {scenario:"three_carrier_30_items",environment:"real_warehouse",media_count:90,carrier_codes:["sf","yto","zto"],reverified:true,notes:"TASK-165: 3-carrier 30-item inbound/outbound tracking & receipt archive verified (separated from production)"},
  ] as const;

  for(const item of scenarios) {
    const selfReport=await admin.fetch("/staff/admin/rehearsal-runs",{...item,passed:true},"POST",409);
    assert.equal(selfReport.error.code,"INDEPENDENT_REHEARSAL_REQUIRED");
    const run=await admin.fetch("/staff/admin/rehearsal-runs",{...item,passed:false,reverified:false},"POST",201);
    assert.equal(run.scenario,item.scenario);
    assert.equal(run.evidence_status,"manual_registration_unverified");
    assert.equal(run.passed,false);
    assert.equal(run.reverified,false);
  }

  // A registered test drill cannot satisfy the §23 recovery evidence gate.
  await admin.fetch("/staff/admin/recovery-runs",{
    environment:"staging-prelaunch",
    backup_reference:"pg-dump-launch-gate",
    rpo_seconds:0,
    rto_seconds:30,
    notes:"Pre-launch PITR & reconciliation verification",
  },"POST",201);

  // Neither current registrations nor historical self-reports attest a physical trial.
  const updatedReadiness=await admin.fetch("/staff/admin/launch-readiness");
  assert.equal(updatedReadiness.gates.legal_entity_configured,true);
  assert.equal(updatedReadiness.gates.rehearsal_sets_completed,false);
  assert.equal(updatedReadiness.gates.recovery_drill_verified,false);
  assert.equal(updatedReadiness.rehearsal_coverage.completed_scenarios.length,0);
  assert.equal(updatedReadiness.rehearsal_coverage.missing_scenarios.length,5);
  assert.equal(updatedReadiness.rehearsal_coverage.reverified_count,0);
  assert.equal(updatedReadiness.rehearsal_coverage.registration_count,5);
  for(const [environment,passed,reverified] of [["staging",true,true],["real_warehouse",true,false],["real_warehouse",false,true],["real_warehouse",true,true]]) {
    const denied=await admin.fetch("/staff/admin/rehearsal-runs",{...scenarios[0],environment,passed,reverified},"POST",409);
    assert.equal(denied.error.code,"INDEPENDENT_REHEARSAL_REQUIRED");
    const check=await admin.fetch("/staff/admin/launch-readiness");
    assert.equal(check.gates.rehearsal_sets_completed,false);
    assert.equal(check.rehearsal_coverage.registration_count,5);
  }

  // TASK-148 to TASK-150: Staging sign-off records rollback contact, penny test ref, and first-order invite state.
  const stagingSignoff=await admin.fetch("/staff/admin/launch-signoff",{
    target_mode:"staging_only",
    rollback_contact:"ops-oncall@qcwarehouse.com (+852-5555-0199)",
    first_order_invite_enabled:true,
    live_penny_test_ref:"STRIPE-TEST-PENNY-001",
    notes:"All engineering & rehearsal gates verified; maintaining staging_only until live external credentials are switched by business owner.",
  },"POST",200);
  assert.equal(stagingSignoff.effective_mode,"staging_only");
  assert.equal(stagingSignoff.signoff.rollback_contact,"ops-oncall@qcwarehouse.com (+852-5555-0199)");
  assert.equal(stagingSignoff.signoff.first_order_invite_enabled,true);
  // T147: A production request through the legacy route cannot replace the staging sign-off.
  const prodBlocked=await admin.fetch("/staff/admin/launch-signoff",{
    target_mode:"production",
    rollback_contact:"ops-oncall@qcwarehouse.com",
    first_order_invite_enabled:false,
    notes:"Attempt production sign-off without TASK-243 evidence",
  },"POST",409);
  assert.equal(prodBlocked.error.code,"LAUNCH_GATES_INCOMPLETE");
  assert.deepEqual((await admin.fetch("/staff/admin/launch-readiness")).signoff,stagingSignoff.signoff);
  const previousSignoff={...stagingSignoff.signoff,target_mode:"production",effective_mode:"production"};
  await pool.query("update app_config set value=$1 where key='launch.signoff'",[previousSignoff]);
  try {
    const currentReadiness=await admin.fetch("/staff/admin/launch-readiness");
    assert.equal(currentReadiness.effective_mode,"staging_only");
    assert.equal(currentReadiness.all_gates_satisfied,false);
    assert.deepEqual(currentReadiness.signoff,previousSignoff);
    assert.equal((await admin.fetch("/staff/admin/desk")).effectiveLaunchMode,"staging_only");
  } finally {
    await pool.query("update app_config set value=$1 where key='launch.signoff'",[stagingSignoff.signoff]);
  }
});

test("parcel post-linking, staff object quick-summary RBAC, item_code incident filing, super_admin/finance media permissions, and enriched customer/admin desks",async()=>{
  const receiving=await staffLogin("receiving");
  const inspector=await staffLogin("inspector");
  const admin=await staffLogin("admin");
  await pool.query("insert into staff_roles(user_id,role) select id,'support' from users where display_name='reviewer' on conflict do nothing");
  staffSessions.delete("reviewer");
  const supportOnly=await staffLogin("reviewer");

  const {c,registration,terms}=await signCustomer();
  const {c:otherCustomer}=await signCustomer();
  const termsId=terms.find((t:{kind:string})=>t.kind==="terms")!.id;
  const offer=(await c.fetch("/catalog")).offers.find((o:{sku_code:string})=>o.sku_code==="apparel-inspection-1");

  // 1. Register an inbound parcel first without an order, then link it to a newly created order via POST /me/parcels/{id}/link-order
  const waybillNo="SF"+randomUUID().slice(0,10).toUpperCase();
  const advice=await c.fetch("/me/parcels",{
    address_id:registration.warehouse_address.id,
    tracking_no:waybillNo,
    carrier_code:"sf",
    order_ids:[],
  },"POST",201);

  const {draft:order}=await createAndPay(c,[{
    category_id:offer.category_id,offer_id:offer.offer_id,quantity:1,options:{},
    attributes:{name:"Quick-Link Jacket"},items:[{position:1,sample_code:"QL-01",name:"Quick-Link Jacket"}],
  }],terms);

  // Cross-tenant guard: another customer cannot link our parcel or link to our order
  await otherCustomer.fetch(`/me/parcels/${advice.id}/link-order`,{order_id:order.id},"POST",404);

  const linked1=await c.fetch(`/me/parcels/${advice.id}/link-order`,{order_id:order.id},"POST",200);
  assert.equal(linked1.linked,true);
  // Idempotent repeat call
  const linked2=await c.fetch(`/me/parcels/${advice.id}/link-order`,{order_id:order.id},"POST",200);
  assert.equal(linked2.linked,true);

  const ordAfterLink=await c.fetch(`/orders/${order.id}`);
  assert.equal(ordAfterLink.parcels.length,1);
  assert.equal(ordAfterLink.parcels[0].tracking_norm,waybillNo);
  assert.equal(ordAfterLink.parcels[0].carrier_code,"sf");

  // 2. Super-admin & finance media upload + check-in & unpack + /staff/object-summary RBAC
  const adminLabelPhoto=await admin.photo("label_photo");
  assert.ok(adminLabelPhoto);
  const adminPayoutProof=await admin.photo("attachment");
  assert.ok(adminPayoutProof);

  const pkg=await receiving.fetch("/staff/intake/check-in",{
    tracking_no:waybillNo,advice_id:advice.id,carrier_code:"sf",outer_media_ids:[await receiving.photo("intake_outer")],
  },"POST",201);
  const {locations}=await receiving.fetch("/staff/desk");
  const loc=locations.find((l:{code:string})=>l.code==="R-01")??locations[0];
  const sampleOne=newSampleCode();
  const sampleTwo=newSampleCode();
  const unpacked=await receiving.fetch(`/staff/packages/${pkg.id}/items`,{
    revision:pkg.revision,
    items:[{code:sampleOne,location_id:loc.id},{code:sampleTwo,location_id:loc.id}],
  },"POST",201);
  const pkgDetail=await receiving.fetch(`/staff/packages/${pkg.id}`);
  const pkgCode=pkgDetail.parcel.code;

  // Customer and unauthorized inspector RBAC checks on /staff/object-summary
  await c.fetch(`/staff/object-summary?kind=item&ref=${encodeURIComponent(sampleOne)}`,undefined,"GET",403);
  await inspector.fetch(`/staff/object-summary?kind=package&ref=${encodeURIComponent(pkgCode)}`,undefined,"GET",403);
  await inspector.fetch(`/staff/object-summary?kind=item&ref=${encodeURIComponent(sampleOne)}`,undefined,"GET",403);

  const sumTracking=await receiving.fetch(`/staff/object-summary?kind=tracking&ref=${encodeURIComponent(waybillNo)}`);
  assert.equal(sumTracking.kind,"tracking");
  assert.equal(sumTracking.tracker.package_code,pkgCode);
  assert.ok(Array.isArray(sumTracking.tracker.media_ids) && sumTracking.tracker.media_ids.length>=1);

  const sumPackage=await receiving.fetch(`/staff/object-summary?kind=package&ref=${encodeURIComponent(pkgCode)}`);
  assert.equal(sumPackage.kind,"package");
  assert.equal(sumPackage.parcel.code,pkgCode);
  assert.equal(sumPackage.items.length,2);

  const sumItem=await receiving.fetch(`/staff/object-summary?kind=item&ref=${encodeURIComponent(sampleOne)}`);
  assert.equal(sumItem.kind,"item");
  assert.equal(sumItem.item.code,sampleOne);

  // 3. Create incident by human-readable item_code (S-...) instead of raw UUID, and resolve compensation with attachment proof
  const incQueue=await receiving.fetch("/staff/incidents");
  assert.ok(Array.isArray(incQueue.eligible_items));
  assert.ok(incQueue.eligible_items.some((it:{code:string})=>it.code===sampleOne));

  const createdInc=await receiving.fetch("/staff/incidents",{
    item_code:sampleOne,
    kind:"damage",
    summary_en:"Corner scuff discovered during shelf transfer",
    evidence_ids:[await receiving.photo("defect")],
  },"POST",201);
  assert.equal(createdInc.state,"open");
  const custInc=await c.fetch(`/me/incidents/${createdInc.id}`);
  assert.equal(custInc.item_id,unpacked.item_ids[0]);
  assert.equal(custInc.item_code,sampleOne);

  await receiving.fetch(`/staff/incidents/${createdInc.id}/propose`,{
    compensation_cents:1500,
    summary_en:"Offering $15.00 compensation for shelf scuff",
  });
  await admin.fetch(`/staff/incidents/${createdInc.id}/approve`,{
    reason:"Approved $15.00 incident compensation",
  });
  await c.fetch(`/me/incidents/${createdInc.id}/response`,{
    decision:"accept",
    note:"Accepted compensation",
  });
  const settledInc=await admin.fetch(`/staff/incidents/${createdInc.id}/resolve`,{
    payout_reference:"BANK-TX-99881",
    payout_method:"manual_bank_transfer",
    paid_amount_cents:1500,
    proof_media_ids:[adminPayoutProof],
    note:"Transferred $15.00",
  });
  assert.equal(settledInc.state,"resolved");
  assert.equal(settledInc.paid,true);
  // Support can read the payout proof attachment linked to incident_cases
  const proofUrls=await supportOnly.fetch(`/media/${adminPayoutProof}/url`);
  assert.ok(proofUrls.url);

  // 4. Enriched customerDesk (active_batches + recent_destinations) & adminDesk (customerUsers with email masking for non-super_admin)
  const dispTwo=await c.fetch(`/me/items/${unpacked.item_ids[1]}/dispositions`,{
    action:"to_forwarder",
    destination:{recipient:"Shenzhen Forwarder Hub",phone:"13900139000",address:"Warehouse 9, Baoan, Shenzhen",member_code:"FWD-7788"},
    terms_version_id:termsId,
  },"POST",201);
  const plannedBatch=await c.fetch("/dispatch-batches",{disposition_ids:[dispTwo.id]},"POST",201);
  await c.fetch(`/dispatch-batches/${plannedBatch.batch_id}/confirm`,{revision:plannedBatch.revision});

  const sumBatch=await receiving.fetch(`/staff/object-summary?kind=batch&ref=${plannedBatch.batch_id}`);
  assert.equal(sumBatch.kind,"batch");
  assert.equal(sumBatch.batch.id,plannedBatch.batch_id);

  const custDesk=await c.fetch("/me/desk");
  assert.ok(Array.isArray(custDesk.active_batches) && custDesk.active_batches.some((b:{id:string})=>b.id===plannedBatch.batch_id));
  assert.ok(Array.isArray(custDesk.recent_destinations) && custDesk.recent_destinations.some((d:{member_code?:string})=>d.member_code==="FWD-7788"));

  const superAdminDesk=await admin.fetch("/staff/admin/desk");
  const fullRow=superAdminDesk.customerUsers.find((u:{receiving_code:string})=>u.receiving_code===registration.receiving_code);
  assert.ok(fullRow && !String(fullRow.email).includes("***"));

  const supportDesk=await supportOnly.fetch("/staff/admin/desk");
  const maskedRow=supportDesk.customerUsers.find((u:{receiving_code:string})=>u.receiving_code===registration.receiving_code);
  assert.ok(maskedRow && String(maskedRow.email).includes("***"));
});

test("warehouse expert audit remediations (AUD-001 to AUD-015) and 12 warehouse regression scenarios",async()=>{
  const receiving=await staffLogin("receiving");
  const inspector=await staffLogin("inspector");
  const reviewer=await staffLogin("reviewer");
  const {c:cust1,registration:reg1,terms}=await signCustomer();
  const {c:cust2,registration:reg2}=await signCustomer();
  const {c:cust3,registration:reg3}=await signCustomer();
  const termsId=terms.find((t:{kind:string})=>t.kind==="terms").id;

  const {locations}=await receiving.fetch("/staff/desk");
  const locR01=locations.find((l:{code:string})=>l.code==="R-01")!;
  const locU01=locations.find((l:{code:string})=>l.code==="U-01")!;
  const locS01=locations.find((l:{code:string})=>l.code==="S-01")!;
  const locA01=locations.find((l:{code:string})=>l.code==="A-04-02-01")!;
  assert.ok(locR01 && locU01 && locS01 && locA01);

  // --- AUD-003, AUD-012, AUD-014: Real QR & Code-128 barcode generation, PNG preview, pixel decode, location labels, and batch verify ---
  const locLabelPrint=await receiving.fetch("/staff/labels/print",{
    location_ids:[locR01.id],
    label_size:"shelf_100x60",
  });
  assert.equal(locLabelPrint.label_size,"shelf_100x60");
  assert.ok(locLabelPrint.preview_png_url);
  const {image:pngBytes}=await receiving.fetch(`/staff/labels/${locLabelPrint.print_id}/preview.png`);
  assert.equal(pngBytes.subarray(0,4).toString("hex"),"89504e47");

  const decodedLoc=await receiving.fetch("/staff/scan/decode-image",{
    image_base64:pngBytes.toString("base64"),
  });
  assert.equal(decodedLoc.decoded,true);
  assert.equal(decodedLoc.code,"R-01");
  assert.equal(decodedLoc.scan_result.kind,"location");
  assert.equal(decodedLoc.scan_result.code,"R-01");

  // --- Scenario 2 & AUD-004 & AUD-001: 10 distinct items in a single parcel + outer carton condition + unambiguous sample codes + batch verify ---
  const catalog=(await cust1.fetch("/catalog")).offers;
  const topsOffer=catalog.find((o:{sku_code:string})=>o.sku_code==="apparel-sub-tops-inspection-1")
    ??catalog.find((o:{sku_code:string})=>o.sku_code==="apparel-inspection-1");
  assert.ok(topsOffer);

  const tenItemsDecl=Array.from({length:10},(_,idx)=>({
    sample_code:`TOP-${idx+1}`,
    color_declared:idx%2===0?"Black":"White",
    size_label:["S","M","L","XL","XXL"][idx%5],
    supplier_alias:idx<5?"SupplierAlpha":"SupplierBeta",
    garment_type:"tops",
  }));
  const {draft:orderTen}=await createAndPay(cust1,[{
    category_id:topsOffer.category_id,
    offer_id:topsOffer.offer_id,
    quantity:10,
    items:tenItemsDecl,
  }],terms);

  const wbTen="SF"+randomUUID().replace(/-/g,"").slice(0,10).toUpperCase();
  const advTen=await cust1.fetch("/me/parcels",{
    address_id:reg1.warehouse_address.id,
    tracking_no:wbTen,
    carrier_code:"sf",
    order_ids:[orderTen.id],
  },"POST",201);

  const pkgTen=await receiving.fetch("/staff/intake/check-in",{
    tracking_no:wbTen,location_id:await reviewedExitBin(),
    advice_id:advTen.id,
    carrier_code:"sf",
    weight_g:3200,
    outer_condition:"crushed",
    condition_note:"Outer box corner slightly crushed, inner polybags intact",
    outer_media_ids:[await receiving.photo("intake_outer")],
  },"POST",201);
  const pkgTenView0=await receiving.fetch(`/staff/packages/${pkgTen.id}`);
  assert.equal(pkgTenView0.parcel.outer_condition,"crushed");
  assert.equal(pkgTenView0.intake_context.total_declared_qty,10);

  const makeSampleCode=(seed:number)=>`S${10000+((seed*2654435761>>>0)%90000)}`;
  const tenCodes=Array.from({length:10},(_,i)=>makeSampleCode(i+101));
  const unpackedTen=await receiving.fetch(`/staff/packages/${pkgTen.id}/items`,{
    revision:pkgTen.revision,
    items:tenCodes.map(c=>({code:c,location_id:locR01.id})),
  },"POST",201);
  assert.equal(unpackedTen.item_ids.length,10);

  // AUD-004: Reject duplicate sample code reuse
  const dupCodeErr=await receiving.fetch(`/staff/packages/${pkgTen.id}/items`,{
    revision:unpackedTen.revision,
    items:[{code:tenCodes[0],location_id:locR01.id}],
  },"POST",409);
  assert.equal(dupCodeErr.error.code,"SAMPLE_CODE_ALREADY_EXISTS");

  // AUD-014: Batch continuous barcode readback verification for all 10 items
  const batchVer=await receiving.fetch("/staff/labels/verify",{
    expected_codes:tenCodes,
    scanned_codes:[...tenCodes].reverse(),
  });
  assert.equal(batchVer.verified,true);
  assert.equal(batchVer.verified_count,10);

  // AUD-005: Verify candidate positions return full multi-attribute details (sample_code, color, size, supplier_alias, garment_type)
  const firstTenLookup=await receiving.fetch("/staff/items/by-code?"+new URLSearchParams({code:tenCodes[0]!}));
  const candTen=firstTenLookup.positions.filter((p:{public_no:string})=>p.public_no===orderTen.public_no);
  assert.equal(candTen.length,10);
  assert.equal(candTen[0].sample_code,"TOP-1");
  assert.equal(candTen[0].color,"Black");
  assert.equal(candTen[0].size,"S");
  assert.equal(candTen[0].supplier_alias,"SupplierAlpha");
  assert.equal(candTen[0].garment_type,"tops");

  // --- Scenario 3 & Scenario 6 & AUD-002: 1 order across 3 parcels arriving in batches + quantity discrepancy ---
  const {draft:orderMultiParcel}=await createAndPay(cust1,[{
    category_id:topsOffer.category_id,
    offer_id:topsOffer.offer_id,
    quantity:3,
  }],terms);
  const wbP1="YT"+randomUUID().replace(/-/g,"").slice(0,10).toUpperCase();
  const wbP2="YT"+randomUUID().replace(/-/g,"").slice(0,10).toUpperCase();
  const wbP3="YT"+randomUUID().replace(/-/g,"").slice(0,10).toUpperCase();
  const advP1=await cust1.fetch("/me/parcels",{address_id:reg1.warehouse_address.id,tracking_no:wbP1,carrier_code:"yto",order_ids:[orderMultiParcel.id]},"POST",201);
  await cust1.fetch("/me/parcels",{address_id:reg1.warehouse_address.id,tracking_no:wbP2,carrier_code:"yto",order_ids:[orderMultiParcel.id]},"POST",201);
  await cust1.fetch("/me/parcels",{address_id:reg1.warehouse_address.id,tracking_no:wbP3,carrier_code:"yto",order_ids:[orderMultiParcel.id]},"POST",201);

  const pkgP1=await receiving.fetch("/staff/intake/check-in",{
    tracking_no:wbP1,advice_id:advP1.id,carrier_code:"yto",outer_condition:"intact",outer_media_ids:[await receiving.photo("intake_outer")],
  },"POST",201);
  const unpP1=await receiving.fetch(`/staff/packages/${pkgP1.id}/items`,{
    revision:pkgP1.revision,items:[{code:makeSampleCode(301),location_id:locR01.id}],
  },"POST",201);
  const ctxP1=await receiving.fetch("/staff/intake/context?"+new URLSearchParams({package_id:pkgP1.id}));
  assert.equal(ctxP1.total_declared_qty,3);
  assert.equal(ctxP1.cumulative_received_qty,1);
  assert.equal(ctxP1.in_transit_advices_count,2);

  // Record partial shipment in transit (keeps order in awaiting_samples)
  const partialRes=await receiving.fetch(`/staff/packages/${pkgP1.id}/discrepancy`,{
    revision:unpP1.revision,
    order_id:orderMultiParcel.id,
    discrepancy_type:"partial_shipment_in_transit",
    expected_qty:3,
    actual_qty:1,
    note:"Parcel 1 of 3 arrived with 1 item; 2 parcels still in transit",
  });
  assert.equal(partialRes.order_held,false);

  // Now record an actual shortage discrepancy (Scenario 6: holds order and opens QTY- ticket)
  const shortageRes=await receiving.fetch(`/staff/packages/${pkgP1.id}/discrepancy`,{
    revision:partialRes.revision,
    order_id:orderMultiParcel.id,
    discrepancy_type:"shortage",
    expected_qty:3,
    actual_qty:1,
    note:"Seller confirmed remaining 2 items were out of stock",
  });
  assert.equal(shortageRes.order_held,true);
  assert.ok(String(shortageRes.ticket_no).startsWith("QTY-"));

  // --- Scenario 4 & Scenario 5 & AUD-006: 3 customers arriving simultaneously + unmatched zone guard + double-scan move ---
  const wbUnmGuard="ZTO"+randomUUID().replace(/-/g,"").slice(0,10).toUpperCase();
  // Unmatched parcel rejected if staff tries to place it in post_inspection zone A-04-02-01
  const zoneErr=await receiving.fetch("/staff/intake/check-in",{
    tracking_no:wbUnmGuard,
    carrier_code:"zto",
    condition_note:"No matching intake advice.",
    location_id:locA01.id,
    outer_media_ids:[await receiving.photo("intake_outer")],
  },"POST",409);
  assert.equal(zoneErr.error.code,"ZONE_PURPOSE_MISMATCH");

  // Unmatched parcel succeeds when placed in unmatched zone U-01
  const pkgUnmOk=await receiving.fetch("/staff/intake/check-in",{
    tracking_no:wbUnmGuard,
    carrier_code:"zto",
    condition_note:"No matching intake advice.",
    location_id:locU01.id,
    outer_media_ids:[await receiving.photo("intake_outer")],
  },"POST",201);
  assert.equal(pkgUnmOk.state,"unmatched");

  // 3 customers simultaneous arrival without cross-contamination
  for(const [idx,[cust,reg]] of [[cust1,reg1],[cust2,reg2],[cust3,reg3]].entries() as any) {
    const wb="SF"+randomUUID().replace(/-/g,"").slice(0,10).toUpperCase();
    const adv=await cust.fetch("/me/parcels",{address_id:reg.warehouse_address.id,tracking_no:wb,carrier_code:"sf",order_ids:[]},"POST",201);
    const p=await receiving.fetch("/staff/intake/check-in",{tracking_no:wb,advice_id:adv.id,carrier_code:"sf",outer_media_ids:[await receiving.photo("intake_outer")]},"POST",201);
    const pv=await receiving.fetch(`/staff/packages/${p.id}`);
    assert.equal(pv.parcel.receiving_code,reg.receiving_code,`Customer ${idx+1} receiving code isolated`);
  }

  // AUD-006: Move item enforces scanned_item_code and scanned_location_code when provided
  const moveScanErr=await receiving.fetch("/staff/storage/move",{
    item_id:unpackedTen.item_ids[0],
    revision:1,
    location_id:locA01.id,
    scanned_item_code:"S-WRONGCODE",
    scanned_location_code:locA01.code,
  },"POST",409);
  assert.equal(moveScanErr.error.code,"SCAN_CONFIRMATION_MISMATCH");

  const moveScanOk=await receiving.fetch("/staff/storage/move",{
    item_id:unpackedTen.item_ids[0],
    revision:1,
    location_id:locA01.id,
    scanned_item_code:tenCodes[0],
    scanned_location_code:locA01.code,
  });
  assert.equal(moveScanOk.to_location_code,locA01.code);

  // --- Scenario 1, 7, 8 & AUD-007, AUD-008, AUD-009, AUD-013, AUD-015: Subcategory inspection, 3rd measurement retry, defect annotation, Chinese translation gate, and report/PDF snapshot ---
  const bottomsOffer=catalog.find((o:{sku_code:string})=>o.sku_code==="apparel-sub-bottoms-inspection-1")!;
  assert.ok(bottomsOffer);
  const {draft:orderBottoms}=await createAndPay(cust2,[{
    category_id:bottomsOffer.category_id,
    offer_id:bottomsOffer.offer_id,
    quantity:1,
    items:[{sample_code:"PANT-01",color_declared:"Charcoal",size_label:"L",supplier_alias:"PantsFactory",garment_type:"bottoms"}],
  }],terms);
  const wbBot="JD"+randomUUID().replace(/-/g,"").slice(0,10).toUpperCase();
  const advBot=await cust2.fetch("/me/parcels",{address_id:reg2.warehouse_address.id,tracking_no:wbBot,carrier_code:"jd",order_ids:[orderBottoms.id]},"POST",201);
  const pkgBot=await receiving.fetch("/staff/intake/check-in",{tracking_no:wbBot,advice_id:advBot.id,carrier_code:"jd",outer_media_ids:[await receiving.photo("intake_outer")]},"POST",201);
  const botCode=makeSampleCode(501);
  const unpBot=await receiving.fetch(`/staff/packages/${pkgBot.id}/items`,{revision:pkgBot.revision,items:[{code:botCode,location_id:locR01.id}]},"POST",201);
  await completeRecordedParcel(receiving,pkgBot.id,unpBot,1);
  const botItemId=unpBot.item_ids[0];
  const botLookup=await receiving.fetch("/staff/items/by-code?"+new URLSearchParams({code:botCode}));
  const botPos=botLookup.positions.find((p:{public_no:string})=>p.public_no===orderBottoms.public_no)!;
  await receiving.fetch(`/staff/items/${botItemId}/assign`,{
    revision:1,order_line_id:botPos.order_line_id,expected_item_id:botPos.id,evidence_ids:[await receiving.photo("label_photo")],
  });

  const botTasks=(await inspector.fetch("/staff/desk")).tasks.filter((t:{order_id:string})=>t.order_id===orderBottoms.id);
  assert.equal(botTasks.length,1);
  const botTask=botTasks[0];
  const startedBot=await inspector.fetch(`/staff/inspection-tasks/${botTask.id}/start`,{revision:botTask.revision});

  // AUD-007: Item shows inspection_stage === "in_inspection" while task is IN_PROGRESS
  const botDuringInsp=await receiving.fetch("/staff/items/by-code?"+new URLSearchParams({code:botCode}));
  assert.equal(botDuringInsp.item.inspection_stage,"in_inspection");

  // AUD-008: Verify bottoms template has diagram /diagrams/bottoms.svg and pants-specific checks (waist_flat_cm, inseam_cm) and NOT chest_flat_cm
  const botDetail=await inspector.fetch(`/staff/inspection-tasks/${botTask.id}`);
  assert.equal(botDetail.content.diagram,"/diagrams/bottoms.svg");
  const checkKeys=botDetail.content.checks.map((c:{key:string})=>c.key);
  assert.ok(checkKeys.includes("waist_flat_cm") && checkKeys.includes("inseam_cm"));
  assert.ok(!checkKeys.includes("chest_flat_cm"));

  // Scenario 7: 2 measurements differing by > 0.5cm trigger retry_required, 3rd measurement resolves
  const waistCheck=botDetail.content.checks.find((c:{key:string})=>c.key==="waist_flat_cm")!;
  let rev=startedBot.revision;
  const r1=await inspector.fetch(`/staff/inspection-tasks/${botTask.id}/results`,{
    revision:rev,
    results:[
      {item_key:"waist_flat_cm",component:"main",attempt:1,status:"RECORDED",typed_value:40.0,unit:"cm",is_final:false,method:waistCheck.method},
      {item_key:"waist_flat_cm",component:"main",attempt:2,status:"RECORDED",typed_value:41.2,unit:"cm",is_final:true,method:waistCheck.method},
    ],
  },"PUT");
  rev=r1.revision;
  const afterTwo=await inspector.fetch(`/staff/inspection-tasks/${botTask.id}`);
  const waistAttempt2=afterTwo.results.find((r:{item_key:string;attempt:number})=>r.item_key==="waist_flat_cm"&&r.attempt===2);
  assert.equal(waistAttempt2.details.retry_required,true);

  // Record 3rd attempt and remaining checks + Scenario 8 & AUD-015 non-destructive defect annotation + Chinese reason
  const defectPhotoId=await inspector.photo("shot");
  const otherResults=botDetail.content.checks.flatMap((c:{key:string;type:string;unit?:string;method:string})=>{
    if(c.key==="waist_flat_cm") {
      return [{item_key:"waist_flat_cm",component:"main",attempt:3,status:"RECORDED",typed_value:40.2,unit:"cm",is_final:true,method:c.method}];
    }
    if(c.key==="crotch_flatlock_check") {
      return [{
        item_key:c.key,
        component:"main",
        attempt:1,
        status:"OBSERVED_ISSUE",
        is_final:true,
        method:c.method,
        reason:"裤脚内侧缝线跳针 1.5cm",
        details:{
          severity:"material_issue",
          part_code:"leg_opening",
          annotations:[{x:42.5,y:68.0,w:16,h:16,label:"Skipped stitch at cuff hem"}],
        },
        evidence_ids:[defectPhotoId],
      }];
    }
    if(c.type==="number") {
      return [
        {item_key:c.key,component:"main",attempt:1,status:"RECORDED",typed_value:50,unit:c.unit??"cm",is_final:false,method:c.method},
        {item_key:c.key,component:"main",attempt:2,status:"RECORDED",typed_value:50,unit:c.unit??"cm",is_final:true,method:c.method},
      ];
    }
    return [{
      item_key:c.key,
      component:"main",
      attempt:1,
      status:"NOT_OBSERVED",
      is_final:true,
      method:c.method,
    }];
  });
  const r2=await inspector.fetch(`/staff/inspection-tasks/${botTask.id}/results`,{revision:rev,results:otherResults},"PUT");
  rev=r2.revision;

  // Upload all required component shots
  const shotPhotoIds:string[]=[];
  for(const s of botDetail.content.shots) {
    const sid=await inspector.photo("shot");
    shotPhotoIds.push(sid);
    const sr=await inspector.fetch(`/staff/inspection-tasks/${botTask.id}/shots`,{
      revision:rev,component:"main",shot_code:s.code,media_id:sid,
    });
    rev=sr.revision;
  }
  await inspector.fetch(`/staff/inspection-tasks/${botTask.id}/submit`,{revision:rev});

  // AUD-007: Item now shows inspection_stage === "inspected"
  const botAfterInsp=await receiving.fetch("/staff/items/by-code?"+new URLSearchParams({code:botCode}));
  assert.equal(botAfterInsp.item.inspection_stage,"inspected");

  const botTaskFresh=await inspector.fetch(`/staff/inspection-tasks/${botTask.id}`);
  const subRep=await inspector.fetch(`/staff/orders/${orderBottoms.id}/report/submit`,{
    revision:botTaskFresh.order_revision,
    task_ids:[botTask.id],
  });

  // AUD-013: Reviewer approval blocked while untranslated Chinese remains in reason
  const zhBlockErr=await reviewer.fetch(`/staff/reports/${subRep.id}/approve`,{
    revision:1,
    checklist:["reviewed_en","evidence_checked"],
  },"POST",422);
  assert.equal(zhBlockErr.error.code,"ENGLISH_TRANSLATION_REQUIRED");

  // Reviewer translates Chinese note to English via PATCH /staff/reports/:id/candidate
  const repView0=await reviewer.fetch(`/staff/reports/${subRep.id}`);
  const sec0=repView0.snapshot.sections[0];
  const seamIdx=sec0.results.findIndex((r:{item_key:string})=>r.item_key==="crotch_flatlock_check");
  assert.ok(seamIdx>=0);
  assert.equal(sec0.results[seamIdx].reason_zh,"裤脚内侧缝线跳针 1.5cm");
  const trRes=await reviewer.fetch(`/staff/reports/${subRep.id}/candidate`,{
    revision:repView0.revision,
    translations:[{section:0,result:seamIdx,reason_en:"1.5cm skipped stitch observed along inner cuff hem"}],
  },"PATCH");

  // Approve and publish report
  await reviewCandidate(reviewer,`/staff/reports/${subRep.id}`,trRes.revision);
  for(let i=0;i<50;i++){if(!await workOnce())break;}

  // AUD-009 & AUD-015: Customer online report and PDF contain shots, annotations, reason_en, and media auth works for owner & blocks cross-tenant
  const custRep=await cust2.fetch(`/orders/${orderBottoms.id}/report`);
  const custSec=custRep.snapshot.sections[0];
  assert.ok(Array.isArray(custSec.shots) && custSec.shots.length===botDetail.content.shots.length);
  const custSeam=custSec.results.find((r:{item_key:string})=>r.item_key==="crotch_flatlock_check");
  assert.equal(custSeam.reason,"1.5cm skipped stitch observed along inner cuff hem");
  assert.equal(custSeam.annotations.length,1);
  assert.equal(custSeam.annotations[0].label,"Skipped stitch at cuff hem");

  // Customer 2 can read their mandatory camera angle shot; Customer 1 gets 404
  const ownerShotUrl=await cust2.fetch(`/media/${shotPhotoIds[0]}`);
  assert.ok(ownerShotUrl.image.length>0);
  await cust1.fetch(`/media/${shotPhotoIds[0]}`,undefined,"GET",404);

  // --- Scenario 11 & Scenario 12 & AUD-010: Same-customer same-seller return consolidation vs cross-seller / cross-customer rejection ---
  // Assign 3 items from orderTen: item 0 & item 1 (both SupplierAlpha), item 5 (SupplierBeta)
  const item0Id=unpackedTen.item_ids[0];
  const item1Id=unpackedTen.item_ids[1];
  const item5Id=unpackedTen.item_ids[5];

  const pos0=candTen.find((p:{position:number})=>p.position===1)!;
  const pos1=candTen.find((p:{position:number})=>p.position===2)!;
  const pos5=candTen.find((p:{position:number})=>p.position===6)!;

  const revItem0=(await receiving.fetch("/staff/items/by-code?"+new URLSearchParams({code:tenCodes[0]!}))).item.revision;
  await receiving.fetch(`/staff/items/${item0Id}/assign`,{revision:revItem0,order_line_id:pos0.order_line_id,expected_item_id:pos0.id,evidence_ids:[await receiving.photo("label_photo")]});
  await receiving.fetch(`/staff/items/${item1Id}/assign`,{revision:1,order_line_id:pos1.order_line_id,expected_item_id:pos1.id,evidence_ids:[await receiving.photo("label_photo")]});
  await receiving.fetch(`/staff/items/${item5Id}/assign`,{revision:1,order_line_id:pos5.order_line_id,expected_item_id:pos5.id,evidence_ids:[await receiving.photo("label_photo")]});

  // Cancel and verify each affected physical unit before seller consolidation.
  const orderTenDetail=await cust1.fetch(`/orders/${orderTen.id}`);
  await cust1.fetch(`/orders/${orderTen.id}/cancel`,{revision:orderTenDetail.revision});

  const sameReturnDest={recipient:"SupplierAlpha Returns",phone:"13811112222",address:"Room 301, Apparel Park, Hangzhou"};
  for(const item of [item0Id,item1Id,item5Id])await reviewCancelledItem(cust1,orderTen.id,item,sameReturnDest);
  const d0=await cust1.fetch(`/orders/${orderTen.id}/dispositions`,{
    item_id:item0Id,action:"return_to_seller",destination:sameReturnDest,
    return_info:{requested_from_seller:true,customer_pays_shipping:true},terms_version_id:termsId,
  },"POST",201);
  const d1=await cust1.fetch(`/orders/${orderTen.id}/dispositions`,{
    item_id:item1Id,action:"return_to_seller",destination:sameReturnDest,
    return_info:{requested_from_seller:true,customer_pays_shipping:true},terms_version_id:termsId,
  },"POST",201);
  const d5=await cust1.fetch(`/orders/${orderTen.id}/dispositions`,{
    item_id:item5Id,action:"return_to_seller",destination:sameReturnDest,
    return_info:{requested_from_seller:true,customer_pays_shipping:true},terms_version_id:termsId,
  },"POST",201);

  // Different seller (SupplierAlpha vs SupplierBeta) cannot be consolidated even if return address is identical
  const diffSellerErr=await cust1.fetch("/dispatch-batches",{
    disposition_ids:[d0.id,d5.id],
  },"POST",409);
  assert.equal(diffSellerErr.error.code,"BATCH_MISMATCH");

  // Same customer, same seller (SupplierAlpha), same return destination -> consolidates into 1 return batch!
  const consolidatedReturnBatch=await cust1.fetch("/dispatch-batches",{
    disposition_ids:[d0.id,d1.id],
  },"POST",201);
  assert.ok(consolidatedReturnBatch.batch_id);
});

test("independent review remediation (NEW-001 to NEW-011) and 4-step Golden Sample conversion workflow",async()=>{
  const {createHash}=await import("node:crypto");
  const {renderLabelPng,decodeLabelImage}=await import("../packages/core/labels");

  const receiving=await staffLogin("receiving");
  const inspector=await staffLogin("inspector");
  const reviewer=await staffLogin("reviewer");
  const {c:cust,registration:reg,terms}=await signCustomer();
  const termsId=terms.find((t:{kind:string})=>t.kind==="terms")!.id;
  const {locations}=await receiving.fetch("/staff/desk");
  const locR01=locations.find((l:{code:string})=>l.code==="R-01")!;
  const locRef=locations.find((l:{zone:string})=>l.zone==="reference"||l.code==="A-04-02-03")!;
  assert.ok(locR01 && locRef);

  // =========================================================================
  // 1. NEW-001, NEW-002, NEW-003: Barcode quiet zones, XML escaping, QR V1-V4, perturbations & negative guards
  // =========================================================================
  const xmlSpecialCode=`S-A&B<C>"D'1`;
  const xmlPng=await renderLabelPng(xmlSpecialCode,"item","standard_80x50");
  const xmlDecoded=await decodeLabelImage(xmlPng);
  assert.equal(xmlDecoded.decoded,true);
  assert.equal(xmlDecoded.code,xmlSpecialCode);

  const long46Code="P-LONG-BARCODE-PAYLOAD-VERSION-03-TEST-9999999";
  assert.equal(long46Code.length,46);
  const longPng=await renderLabelPng(long46Code,"package","compact_50x30");
  const longMeta=await sharp(longPng).metadata();
  // Auto-scaled width preserves full 10X Code-128 quiet zone even on compact_50x30
  assert.ok((longMeta.width??0)>420,"Canvas auto-expands so long Code-128 never clips quiet zone");
  const longDecoded=await decodeLabelImage(longPng);
  assert.equal(longDecoded.decoded,true);
  assert.equal(longDecoded.code,long46Code);

  // Verify PDF physical aspect ratios across all 3 sizes via /staff/labels/print
  const {PDFDocument}=await import("pdf-lib");
  for(const [sz,expW,expH] of [["compact_50x30",142,85],["standard_80x50",227,142],["shelf_100x60",283,170]] as const) {
    const pr=await receiving.fetch("/staff/labels/print",{
      location_ids:[locRef.id],
      label_size:sz,
      reprint_reason:"Verify physical aspect ratio "+sz,
    });
    const pdfFile=await receiving.fetch(`/staff/labels/${pr.print_id}/file`);
    const pDoc=await PDFDocument.load(pdfFile.pdf);
    const pageSize=pDoc.getPage(0).getSize();
    assert.equal(pageSize.width,expW,`PDF width matches physical ratio for ${sz}`);
    assert.equal(pageSize.height,expH,`PDF height matches physical ratio for ${sz}`);
  }

  // Perturbation decoding: rotation, tilt, low-contrast, damaged 1D (QR fallback), low-res, dark border
  const baseLabel=await renderLabelPng("S39204","item","standard_80x50");
  const baseM=await sharp(baseLabel).metadata();
  const damaged1dSvg=Buffer.from(`<svg width="${baseM.width}" height="${baseM.height}" xmlns="http://www.w3.org/2000/svg"><rect x="10" y="${(baseM.height??262)-85}" width="${(baseM.width??420)-20}" height="55" fill="#ffffff"/></svg>`);
  const perturbations:[string,Buffer][]= [
    ["rot90",await sharp(baseLabel).rotate(90).png().toBuffer()],
    ["rot180",await sharp(baseLabel).rotate(180).png().toBuffer()],
    ["tilt12",await sharp(baseLabel).rotate(12,{background:"#ffffff"}).png().toBuffer()],
    ["low_contrast",await sharp(baseLabel).linear(0.55,70).png().toBuffer()],
    ["damaged_1d_qr_fallback",await sharp(baseLabel).composite([{input:damaged1dSvg,top:0,left:0}]).png().toBuffer()],
    ["low_res",await sharp(baseLabel).resize(195).png().toBuffer()],
    ["dark_desk_border",await sharp(baseLabel).extend({top:30,bottom:30,left:30,right:30,background:"#1e293b"}).png().toBuffer()],
  ];
  for(const [pName,pBuf] of perturbations) {
    const res=await decodeLabelImage(pBuf);
    assert.equal(res.decoded,true,`Perturbation ${pName} must decode`);
    assert.equal(res.code,"S39204",`Perturbation ${pName} payload exact match`);
  }

  // Negative barcode bounds: empty, >48 chars, and control characters
  await assert.rejects(()=>renderLabelPng("","item"),(e:any)=>e?.code==="LABEL_CODE_INVALID");
  await assert.rejects(()=>renderLabelPng("S-"+"X".repeat(48),"item"),(e:any)=>e?.code==="LABEL_CODE_INVALID");
  await assert.rejects(()=>renderLabelPng("S-BAD\nCHAR","item"),/printable ASCII/);

  // =========================================================================
  // 2. NEW-005 & NEW-006: Intake context DTO, discrepancy auto-order freeze, and cross-waybill silent binding guard
  // =========================================================================
  const catalog=(await cust.fetch("/catalog")).offers;
  const bottomsOffer=catalog.find((o:{sku_code:string})=>o.sku_code==="apparel-sub-bottoms-inspection-1")!;
  const topsCompareOffer=catalog.find((o:{sku_code:string})=>o.sku_code==="apparel-sub-tops-compare-2")!;
  assert.ok(bottomsOffer && topsCompareOffer,"Formal migration 008 subcategory offers present");

  const wbDeclared="SF"+randomUUID().replace(/-/g,"").slice(0,10).toUpperCase();
  const wbDifferent="YT"+randomUUID().replace(/-/g,"").slice(0,10).toUpperCase();
  const {draft:orderTrackGuard}=await createAndPay(cust,[{
    category_id:bottomsOffer.category_id,
    offer_id:bottomsOffer.offer_id,
    quantity:2,
    items:[
      {sample_code:"LEG-01",color_declared:"Black",size_label:"M",supplier_alias:"LeggingMaker",tracking_no:wbDeclared,garment_type:"bottoms"},
      {sample_code:"LEG-02",color_declared:"Navy",size_label:"L",supplier_alias:"LeggingMaker",tracking_no:wbDeclared,garment_type:"bottoms"},
    ],
  }],terms);

  const advDeclared=await cust.fetch("/me/parcels",{address_id:reg.warehouse_address.id,tracking_no:wbDeclared,carrier_code:"sf",order_ids:[orderTrackGuard.id]},"POST",201);
  const advDifferent=await cust.fetch("/me/parcels",{address_id:reg.warehouse_address.id,tracking_no:wbDifferent,carrier_code:"yto",order_ids:[]},"POST",201);

  const pkgDecl=await receiving.fetch("/staff/intake/check-in",{
    tracking_no:wbDeclared,advice_id:advDeclared.id,carrier_code:"sf",outer_media_ids:[await receiving.photo("intake_outer")],
  },"POST",201);
  const pkgDiff=await receiving.fetch("/staff/intake/check-in",{
    tracking_no:wbDifferent,advice_id:advDifferent.id,carrier_code:"yto",outer_media_ids:[await receiving.photo("intake_outer")],
  },"POST",201);

  const codeDecl="S-TG"+randomUUID().replace(/-/g,"").slice(0,4).toUpperCase();
  const codeDiff="S-DF"+randomUUID().replace(/-/g,"").slice(0,4).toUpperCase();
  const unpDecl=await receiving.fetch(`/staff/packages/${pkgDecl.id}/items`,{revision:pkgDecl.revision,items:[{code:codeDecl,location_id:locR01.id}]},"POST",201);
  const unpDiff=await receiving.fetch(`/staff/packages/${pkgDiff.id}/items`,{revision:pkgDiff.revision,items:[{code:codeDiff,location_id:locR01.id}]},"POST",201);

  // Verify NEW-005 flattened & nested intake_context fields
  const pkgDeclDetail=await receiving.fetch(`/staff/packages/${pkgDecl.id}`);
  assert.equal(pkgDeclDetail.intake_context.total_declared_qty,2);
  assert.equal(pkgDeclDetail.intake_context.cumulative_received_qty,1);
  assert.equal(pkgDeclDetail.intake_context.remaining_unreceived_qty,1);
  assert.equal(pkgDeclDetail.intake_context.orders[0].id,orderTrackGuard.id);
  assert.equal(pkgDeclDetail.intake_context.orders[0].order_id,orderTrackGuard.id);
  assert.equal(pkgDeclDetail.intake_context.declared_items.length,2);
  assert.equal(pkgDeclDetail.intake_context.declared_items[0].order_public_no,orderTrackGuard.public_no);
  assert.equal(pkgDeclDetail.intake_context.declared_items[0].declared_tracking_no,wbDeclared);

  // Verify NEW-006: Silent binding of item from wbDifferent to position declaring wbDeclared is REJECTED (409)
  const diffLookup=await receiving.fetch("/staff/items/by-code?"+new URLSearchParams({code:codeDiff}));
  const targetPos=diffLookup.positions.find((p:{public_no:string;position:number})=>p.public_no===orderTrackGuard.public_no && p.position===2)!;
  assert.ok(targetPos);

  const silentMismatchErr=await receiving.fetch(`/staff/items/${unpDiff.item_ids[0]}/assign`,{
    revision:1,
    order_line_id:targetPos.order_line_id,
    expected_item_id:targetPos.id,
    evidence_ids:[await receiving.photo("label_photo")],
  },"POST",409);
  assert.equal(silentMismatchErr.error.code,"TRACKING_MISMATCH_CONFIRMATION_REQUIRED");

  // Direct identifyItem link path also rejects silent cross-waybill bypass
  const identifyBypassErr=await receiving.fetch(`/staff/items/${unpDiff.item_ids[0]}/identify`,{
    revision:1,
    matches_advice:true,
    order_line_id:targetPos.order_line_id,
    expected_item_id:targetPos.id,
    evidence_ids:[await receiving.photo("label_photo")],
  },"POST",409);
  assert.equal(identifyBypassErr.error.code,"TRACKING_MISMATCH_CONFIRMATION_REQUIRED");

  // Override without sufficient reason (<4 chars) still rejected
  const shortReasonErr=await receiving.fetch(`/staff/items/${unpDiff.item_ids[0]}/assign`,{
    revision:1,
    order_line_id:targetPos.order_line_id,
    expected_item_id:targetPos.id,
    evidence_ids:[await receiving.photo("label_photo")],
    force_tracking_mismatch:true,
    override_reason:"ok",
  },"POST",409);
  assert.equal(shortReasonErr.error.code,"TRACKING_MISMATCH_CONFIRMATION_REQUIRED");

  // Controlled override with force_tracking_mismatch + >=4 char reason + photo succeeds and writes audit trail
  const controlledAssign=await receiving.fetch(`/staff/items/${unpDiff.item_ids[0]}/assign`,{
    revision:1,
    order_line_id:targetPos.order_line_id,
    expected_item_id:targetPos.id,
    evidence_ids:[await receiving.photo("label_photo")],
    force_tracking_mismatch:true,
    override_reason:"Seller split 2nd legging into YTO parcel; verified packing slip photo",
  });
  assert.ok(controlledAssign.assignment_id);
  const {rows:overrideAudits}=await pool.query(
    "select after from audit_events where entity_type='warehouse_items' and entity_id=$1 and action='assign_item' order by id desc limit 1",
    [unpDiff.item_ids[0]]
  );
  assert.equal(overrideAudits[0]?.after?.tracking_mismatch_override,true);
  assert.equal(overrideAudits[0]?.after?.declared_tracking_no,wbDeclared);
  assert.equal(overrideAudits[0]?.after?.actual_tracking_no,wbDifferent);

  // Verify NEW-005: Discrepancy reported WITHOUT explicit order_id auto-resolves linked order and freezes it (on_hold)
  const autoFreezeRes=await receiving.fetch(`/staff/packages/${pkgDecl.id}/discrepancy`,{
    revision:unpDecl.revision,
    discrepancy_type:"shortage",
    expected_qty:2,
    actual_qty:1,
    note:"Parcel SF arrived with 1 piece instead of 2; holding order pending confirmation",
  });
  assert.equal(autoFreezeRes.order_held,true);
  assert.ok(String(autoFreezeRes.ticket_no).startsWith("QTY-"));
  assert.equal((await cust.fetch(`/orders/${orderTrackGuard.id}`)).state,"on_hold");

  // =========================================================================
  // 3. NEW-004: Seller-aware return consolidation fail-closed vs verified multi-parcel same-seller return
  // =========================================================================
  // Case A: Blank supplier_alias across 2 parcels -> MUST FAIL CLOSED (409 BATCH_MISMATCH)
  const {draft:orderBlankSeller}=await createAndPay(cust,[{
    category_id:bottomsOffer.category_id,
    offer_id:bottomsOffer.offer_id,
    quantity:2,
    items:[
      {sample_code:"BLK-1",size_label:"M",color_declared:"Black"},
      {sample_code:"BLK-2",size_label:"L",color_declared:"Black"},
    ],
  }],terms);
  const wbBlank1="ZT"+randomUUID().replace(/-/g,"").slice(0,10).toUpperCase();
  const wbBlank2="ZT"+randomUUID().replace(/-/g,"").slice(0,10).toUpperCase();
  const advB1=await cust.fetch("/me/parcels",{address_id:reg.warehouse_address.id,tracking_no:wbBlank1,carrier_code:"zto",order_ids:[orderBlankSeller.id]},"POST",201);
  const advB2=await cust.fetch("/me/parcels",{address_id:reg.warehouse_address.id,tracking_no:wbBlank2,carrier_code:"zto",order_ids:[orderBlankSeller.id]},"POST",201);
  const sellerBin=await reviewedExitBin();
  const pkgB1=await receiving.fetch("/staff/intake/check-in",{location_id:sellerBin,tracking_no:wbBlank1,advice_id:advB1.id,carrier_code:"zto",outer_media_ids:[await receiving.photo("intake_outer")]},"POST",201);
  const pkgB2=await receiving.fetch("/staff/intake/check-in",{location_id:sellerBin,tracking_no:wbBlank2,advice_id:advB2.id,carrier_code:"zto",outer_media_ids:[await receiving.photo("intake_outer")]},"POST",201);
  const cB1="S-BL"+randomUUID().replace(/-/g,"").slice(0,4).toUpperCase();
  const cB2="S-BL"+randomUUID().replace(/-/g,"").slice(0,4).toUpperCase();
  const uB1=await receiving.fetch(`/staff/packages/${pkgB1.id}/items`,{revision:pkgB1.revision,items:[{code:cB1,location_id:locR01.id}]},"POST",201);
  const uB2=await receiving.fetch(`/staff/packages/${pkgB2.id}/items`,{revision:pkgB2.revision,items:[{code:cB2,location_id:locR01.id}]},"POST",201);
  const posBList=(await receiving.fetch("/staff/items/by-code?"+new URLSearchParams({code:cB1}))).positions.filter((p:{public_no:string})=>p.public_no===orderBlankSeller.public_no);
  await receiving.fetch(`/staff/items/${uB1.item_ids[0]}/assign`,{revision:1,order_line_id:posBList[0].order_line_id,expected_item_id:posBList[0].id,evidence_ids:[await receiving.photo("label_photo")]});
  await receiving.fetch(`/staff/items/${uB2.item_ids[0]}/assign`,{revision:1,order_line_id:posBList[1].order_line_id,expected_item_id:posBList[1].id,evidence_ids:[await receiving.photo("label_photo")]});
  const ordBlankCur=await cust.fetch(`/orders/${orderBlankSeller.id}`);
  await cust.fetch(`/orders/${orderBlankSeller.id}/cancel`,{revision:ordBlankCur.revision});

  const retAddr={recipient:"Return Warehouse",phone:"13900001111",address:"No. 99 Textile Ave, Keqiao"};
  for(const item of [uB1.item_ids[0],uB2.item_ids[0]])await reviewCancelledItem(cust,orderBlankSeller.id,item,retAddr);
  const dispB1=await cust.fetch(`/orders/${orderBlankSeller.id}/dispositions`,{
    item_id:uB1.item_ids[0],action:"return_to_seller",destination:retAddr,
    return_info:{requested_from_seller:true,customer_pays_shipping:true},terms_version_id:termsId,
  },"POST",201);
  const dispB2=await cust.fetch(`/orders/${orderBlankSeller.id}/dispositions`,{
    item_id:uB2.item_ids[0],action:"return_to_seller",destination:retAddr,
    return_info:{requested_from_seller:true,customer_pays_shipping:true},terms_version_id:termsId,
  },"POST",201);
  const blankBypassErr=await cust.fetch("/dispatch-batches",{disposition_ids:[dispB1.id,dispB2.id]},"POST",409);
  assert.equal(blankBypassErr.error.code,"BATCH_MISMATCH","Blank supplier_alias across parcels must fail closed");

  // Case B: Verified same-seller across 2 parcels WITH matching supplier_alias + seller_id -> allowed; conflicting seller_id -> rejected!
  const {draft:orderVerifiedSeller}=await createAndPay(cust,[{
    category_id:bottomsOffer.category_id,
    offer_id:bottomsOffer.offer_id,
    quantity:3,
    items:[
      {sample_code:"VER-1",size_label:"S",color_declared:"Grey",supplier_alias:"KeqiaoOfficialMill"},
      {sample_code:"VER-2",size_label:"M",color_declared:"Grey",supplier_alias:"KeqiaoOfficialMill"},
      {sample_code:"VER-3",size_label:"L",color_declared:"Grey",supplier_alias:"KeqiaoOfficialMill"},
    ],
  }],terms);
  const wbV1="SF"+randomUUID().replace(/-/g,"").slice(0,10).toUpperCase();
  const wbV2="SF"+randomUUID().replace(/-/g,"").slice(0,10).toUpperCase();
  const advV1=await cust.fetch("/me/parcels",{address_id:reg.warehouse_address.id,tracking_no:wbV1,carrier_code:"sf",order_ids:[orderVerifiedSeller.id]},"POST",201);
  const advV2=await cust.fetch("/me/parcels",{address_id:reg.warehouse_address.id,tracking_no:wbV2,carrier_code:"sf",order_ids:[orderVerifiedSeller.id]},"POST",201);
  const pkgV1=await receiving.fetch("/staff/intake/check-in",{location_id:sellerBin,tracking_no:wbV1,advice_id:advV1.id,carrier_code:"sf",outer_media_ids:[await receiving.photo("intake_outer")]},"POST",201);
  const pkgV2=await receiving.fetch("/staff/intake/check-in",{location_id:sellerBin,tracking_no:wbV2,advice_id:advV2.id,carrier_code:"sf",outer_media_ids:[await receiving.photo("intake_outer")]},"POST",201);
  const cV1="S-VR"+randomUUID().replace(/-/g,"").slice(0,4).toUpperCase();
  const cV2="S-VR"+randomUUID().replace(/-/g,"").slice(0,4).toUpperCase();
  const cV3="S-VR"+randomUUID().replace(/-/g,"").slice(0,4).toUpperCase();
  const uV1=await receiving.fetch(`/staff/packages/${pkgV1.id}/items`,{revision:pkgV1.revision,items:[{code:cV1,location_id:locR01.id}]},"POST",201);
  const uV2=await receiving.fetch(`/staff/packages/${pkgV2.id}/items`,{revision:pkgV2.revision,items:[{code:cV2,location_id:locR01.id},{code:cV3,location_id:locR01.id}]},"POST",201);
  const posVList=(await receiving.fetch("/staff/items/by-code?"+new URLSearchParams({code:cV1}))).positions.filter((p:{public_no:string})=>p.public_no===orderVerifiedSeller.public_no);
  await receiving.fetch(`/staff/items/${uV1.item_ids[0]}/assign`,{revision:1,order_line_id:posVList[0].order_line_id,expected_item_id:posVList[0].id,evidence_ids:[await receiving.photo("label_photo")]});
  await receiving.fetch(`/staff/items/${uV2.item_ids[0]}/assign`,{revision:1,order_line_id:posVList[1].order_line_id,expected_item_id:posVList[1].id,evidence_ids:[await receiving.photo("label_photo")]});
  await receiving.fetch(`/staff/items/${uV2.item_ids[1]}/assign`,{revision:1,order_line_id:posVList[2].order_line_id,expected_item_id:posVList[2].id,evidence_ids:[await receiving.photo("label_photo")]});
  const ordVerCur=await cust.fetch(`/orders/${orderVerifiedSeller.id}`);
  await cust.fetch(`/orders/${orderVerifiedSeller.id}/cancel`,{revision:ordVerCur.revision});

  for(const item of [uV1.item_ids[0],uV2.item_ids[0]])await reviewCancelledItem(cust,orderVerifiedSeller.id,item,retAddr,
    {seller_id:"SHOP-KQ-01",seller_name:"Keqiao Official Mill"});
  await reviewCancelledItem(cust,orderVerifiedSeller.id,uV2.item_ids[1],retAddr,
    {seller_id:"SHOP-DIFFERENT-99",seller_name:"Other Shop"});
  const wrongSeller=await cust.fetch(`/orders/${orderVerifiedSeller.id}/dispositions`,{
    item_id:uV1.item_ids[0],action:"return_to_seller",destination:retAddr,
    return_info:{requested_from_seller:true,customer_pays_shipping:true,seller_id:"OTHER",seller_name:"Other Shop"},terms_version_id:termsId,
  },"POST",409);
  assert.equal(wrongSeller.error.code,"PRE_REPORT_EXIT_INVALID");
  const dispV1=await cust.fetch(`/orders/${orderVerifiedSeller.id}/dispositions`,{
    item_id:uV1.item_ids[0],action:"return_to_seller",destination:retAddr,
    return_info:{requested_from_seller:true,customer_pays_shipping:true,seller_id:"SHOP-KQ-01",seller_name:"Keqiao Official Mill"},terms_version_id:termsId,
  },"POST",201);
  const dispV2=await cust.fetch(`/orders/${orderVerifiedSeller.id}/dispositions`,{
    item_id:uV2.item_ids[0],action:"return_to_seller",destination:retAddr,
    return_info:{requested_from_seller:true,customer_pays_shipping:true,seller_id:"SHOP-KQ-01",seller_name:"Keqiao Official Mill"},terms_version_id:termsId,
  },"POST",201);
  const dispV3Conflict=await cust.fetch(`/orders/${orderVerifiedSeller.id}/dispositions`,{
    item_id:uV2.item_ids[1],action:"return_to_seller",destination:retAddr,
    return_info:{requested_from_seller:true,customer_pays_shipping:true,seller_id:"SHOP-DIFFERENT-99",seller_name:"Other Shop"},terms_version_id:termsId,
  },"POST",201);

  const conflictSellerIdErr=await cust.fetch("/dispatch-batches",{disposition_ids:[dispV1.id,dispV3Conflict.id]},"POST",409);
  assert.equal(conflictSellerIdErr.error.code,"BATCH_MISMATCH");

  const okMultiParcelSameSeller=await cust.fetch("/dispatch-batches",{disposition_ids:[dispV1.id,dispV2.id]},"POST",201);
  assert.ok(okMultiParcelSameSeller.batch_id);

  // =========================================================================
  // 4. NEW-007, NEW-008, NEW-010, NEW-011 & Section 四 Golden Sample 4-Step Conversion
  // =========================================================================
  const {draft:orderCmp}=await createAndPay(cust,[{
    category_id:topsCompareOffer.category_id,
    offer_id:topsCompareOffer.offer_id,
    quantity:2,
    // Only a line rule carrying a real point code drives the frozen verdict;
    // member-level dimension_mm metadata must not leak onto other checks.
    options:{size_mismatch_confirmed:true,customer_tolerance:[{point_code:"chest_flat_cm",target:52.5,min:52,max:53,unit:"cm"}]},
    items:[
      {sample_code:"CMP-TOP-A",size_label:"M",color_declared:"Ivory",supplier_alias:"TopAtelier",garment_type:"tops",tolerances:{dimension_mm:5}},
      {sample_code:"CMP-TOP-B",size_label:"M",color_declared:"Ivory",supplier_alias:"TopAtelier",garment_type:"tops",tolerances:{dimension_mm:5}},
    ],
  }],terms);
  const wbCmp="JD"+randomUUID().replace(/-/g,"").slice(0,10).toUpperCase();
  const advCmp=await cust.fetch("/me/parcels",{address_id:reg.warehouse_address.id,tracking_no:wbCmp,carrier_code:"jd",order_ids:[orderCmp.id]},"POST",201);
  const pkgCmp=await receiving.fetch("/staff/intake/check-in",{tracking_no:wbCmp,advice_id:advCmp.id,carrier_code:"jd",outer_media_ids:[await receiving.photo("intake_outer")]},"POST",201);
  const cmpCodeA="S-CA"+randomUUID().replace(/-/g,"").slice(0,4).toUpperCase();
  const cmpCodeB="S-CB"+randomUUID().replace(/-/g,"").slice(0,4).toUpperCase();
  const unpCmp=await receiving.fetch(`/staff/packages/${pkgCmp.id}/items`,{
    revision:pkgCmp.revision,
    items:[{code:cmpCodeA,location_id:locR01.id},{code:cmpCodeB,location_id:locR01.id}],
  },"POST",201);
  await completeRecordedParcel(receiving,pkgCmp.id,unpCmp,2);
  const [cmpItemA,cmpItemB]=unpCmp.item_ids;
  const cmpPosList=(await receiving.fetch("/staff/items/by-code?"+new URLSearchParams({code:cmpCodeA}))).positions.filter((p:{public_no:string})=>p.public_no===orderCmp.public_no);
  await receiving.fetch(`/staff/items/${cmpItemA}/assign`,{revision:1,order_line_id:cmpPosList[0].order_line_id,expected_item_id:cmpPosList[0].id,evidence_ids:[await receiving.photo("label_photo")]});
  await receiving.fetch(`/staff/items/${cmpItemB}/assign`,{revision:1,order_line_id:cmpPosList[1].order_line_id,expected_item_id:cmpPosList[1].id,evidence_ids:[await receiving.photo("label_photo")]});

  const cmpTask=(await inspector.fetch("/staff/desk")).tasks.find((t:{order_id:string})=>t.order_id===orderCmp.id)!;
  assert.ok(cmpTask);
  let cmpRev=(await inspector.fetch(`/staff/inspection-tasks/${cmpTask.id}/start`,{revision:cmpTask.revision})).revision;
  const cmpDetail=await inspector.fetch(`/staff/inspection-tasks/${cmpTask.id}`);
  assert.equal(cmpDetail.components.length,2);

  // Upload a clean light-cyan JPEG as defect photo so we can verify red bounding-box overlay on PDF vs untouched original in private_files
  const cleanBlueJpg=await sharp({
    create:{width:400,height:300,channels:3,background:{r:220,g:235,b:250}},
  }).jpeg({quality:95}).toBuffer();
  const cleanBlueSha=createHash("sha256").update(cleanBlueJpg).digest("hex");
  const defectTicket=await inspector.fetch("/media/upload-url",{
    kind:"shot",mime:"image/jpeg",size_bytes:cleanBlueJpg.length,sha256:cleanBlueSha,
  },"POST",201);
  const defectPutPath=new URL(defectTicket.upload_url).pathname.replace(/^\/api\/v1/,"")+new URL(defectTicket.upload_url).search;
  await inspector.fetch(defectPutPath,cleanBlueJpg,"PUT",200);
  await inspector.fetch(`/media/${defectTicket.media_id}/complete`,{});
  const defectMediaId=defectTicket.media_id;
  const {rows:[origFileBefore]}=await pool.query<{data:Buffer}>("select data from private_files where key=$1",["media/"+defectMediaId]);
  const origShaBefore=createHash("sha256").update(origFileBefore.data).digest("hex");

  // Record results for both members in the comparison group, including:
  // - 2-attempt numeric measurements (52.0 cm & 52.4 cm)
  // - Chinese typed_value on care_label_check ("领口洗水标中文说明待译")
  // - Chinese reason + Chinese annotation label on collar_rib_stitch_check
  const cmpResults:Record<string,unknown>[]=[];
  for(const [mIdx,member] of cmpDetail.components.entries()) {
    for(const ck of cmpDetail.content.checks) {
      if(ck.type==="number") {
        const baseVal=ck.key==="chest_flat_cm"?(mIdx===0?52.0:53.0):65.0;
        const secondVal=ck.key==="chest_flat_cm"?(mIdx===0?52.4:53.2):65.0;
        cmpResults.push(
          {item_key:ck.key,component:member.id,attempt:1,status:"RECORDED",typed_value:baseVal,unit:ck.unit??"cm",is_final:false,method:ck.method},
          {item_key:ck.key,component:member.id,attempt:2,status:"RECORDED",typed_value:secondVal,unit:ck.unit??"cm",is_final:true,method:ck.method},
        );
      } else if(mIdx===0 && ck.key==="label_marking_check") {
        cmpResults.push({
          item_key:ck.key,
          component:member.id,
          attempt:1,
          status:"RECORDED",
          typed_value:"主唛车缝左偏约 2mm",
          is_final:true,
          method:ck.method,
        });
      } else if(mIdx===0 && ck.key==="workmanship_seams") {
        cmpResults.push({
          item_key:ck.key,
          component:member.id,
          attempt:1,
          status:"OBSERVED_ISSUE",
          is_final:true,
          method:ck.method,
          reason:"左肩领口罗纹浮线 0.8cm",
          details:{
            severity:"material_issue",
            part_code:"collar",
            annotations:[{x:25,y:30,w:30,h:30,label:"领口浮线瑕疵"}],
          },
          evidence_ids:[defectMediaId],
        });
      } else {
        cmpResults.push({
          item_key:ck.key,
          component:member.id,
          attempt:1,
          status:"NOT_OBSERVED",
          is_final:true,
          method:ck.method,
        });
      }
    }
  }
  cmpRev=(await inspector.fetch(`/staff/inspection-tasks/${cmpTask.id}/results`,{revision:cmpRev,results:cmpResults},"PUT")).revision;

  // Upload required per-member shots + group comparison order_shots
  for(const member of cmpDetail.components) {
    for(const sh of cmpDetail.content.shots) {
      const sid=await inspector.photo("shot");
      cmpRev=(await inspector.fetch(`/staff/inspection-tasks/${cmpTask.id}/shots`,{
        revision:cmpRev,component:member.id,shot_code:sh.code,media_id:sid,
      })).revision;
    }
  }
  for(const oCode of cmpDetail.content.order_shots) {
    const gid=await inspector.photo("shot");
    cmpRev=(await inspector.fetch(`/staff/inspection-tasks/${cmpTask.id}/shots`,{
      revision:cmpRev,component:"group",shot_code:oCode,media_id:gid,
    })).revision;
  }

  await inspector.fetch(`/staff/inspection-tasks/${cmpTask.id}/submit`,{revision:cmpRev});
  const cmpFresh=await inspector.fetch(`/staff/inspection-tasks/${cmpTask.id}`);
  const cmpRepSub=await inspector.fetch(`/staff/orders/${orderCmp.id}/report/submit`,{
    revision:cmpFresh.order_revision,
    task_ids:[cmpTask.id],
  });

  // Verify NEW-011: group order_shots are NOT duplicated into section.shots
  const repBeforeTr=await reviewer.fetch(`/staff/reports/${cmpRepSub.id}`);
  const secCmp=repBeforeTr.snapshot.sections[0];
  assert.equal(secCmp.comparison.order_shots.length,cmpDetail.content.order_shots.length);
  assert.equal(secCmp.shots.length,cmpDetail.components.length*cmpDetail.content.shots.length,"section.shots must contain only member shots, zero duplicated group shots");
  assert.ok(!secCmp.shots.some((s:{component?:string})=>s.component==="group"));

  // Verify NEW-010: snapshot records measure_conditions, attempts[], recorded_by, recorded_at
  assert.ok(String(secCmp.measure_conditions).includes("Garment laid flat"));
  const chestRes0=secCmp.results.find((r:{item_key:string;item:string})=>r.item_key==="chest_flat_cm" && r.item===cmpCodeA);
  assert.equal(chestRes0.attempts.length,2);
  assert.equal(chestRes0.attempts[0].typed_value,52.0);
  assert.equal(chestRes0.attempts[1].typed_value,52.4);
  assert.deepEqual([chestRes0.target,chestRes0.tolerance_min,chestRes0.tolerance_max,chestRes0.unit],[52.5,52,53,"cm"]);
  assert.equal(chestRes0.within_tolerance,true);
  assert.ok(secCmp.results.every((r:{item_key:string;within_tolerance?:boolean})=>r.item_key==="chest_flat_cm" || r.within_tolerance===undefined));
  assert.ok(chestRes0.recorded_by && chestRes0.recorded_at);

  // Verify NEW-007: Approval blocked if typed_value or annotations[0].label still has Chinese even after reason_en is translated
  const careIdx=secCmp.results.findIndex((r:{item_key:string;item:string})=>r.item_key==="label_marking_check" && r.item===cmpCodeA);
  const collarIdx=secCmp.results.findIndex((r:{item_key:string;item:string})=>r.item_key==="workmanship_seams" && r.item===cmpCodeA);
  assert.ok(careIdx>=0 && collarIdx>=0);

  const partialTr=await reviewer.fetch(`/staff/reports/${cmpRepSub.id}/candidate`,{
    revision:repBeforeTr.revision,
    translations:[{section:0,result:collarIdx,reason_en:"0.8 cm loose rib thread observed at left collar seam"}],
  },"PATCH");
  // Still blocked because care_label_check.typed_value and collar annotations[0].label still contain Chinese!
  const stillBlockedErr=await reviewer.fetch(`/staff/reports/${cmpRepSub.id}/approve`,{
    revision:partialTr.revision,
    checklist:["reviewed_en","evidence_checked"],
  },"POST",422);
  assert.equal(stillBlockedErr.error.code,"ENGLISH_TRANSLATION_REQUIRED");

  // Batch translate typed_value_en, reason_en, and annotations_en while preserving *_zh
  const fullTr=await reviewer.fetch(`/staff/reports/${cmpRepSub.id}/candidate`,{
    revision:partialTr.revision,
    translations:[
      {section:0,result:careIdx,typed_value_en:"Main neck label stitched ~2mm left of center"},
      {
        section:0,
        result:collarIdx,
        reason_en:"0.8 cm loose rib thread observed at left collar seam",
        annotations_en:["Loose collar seam thread"],
      },
    ],
  },"PATCH");

  const repAfterTr=await reviewer.fetch(`/staff/reports/${cmpRepSub.id}`);
  const afterSec=repAfterTr.snapshot.sections[0];
  assert.equal(afterSec.results[careIdx].typed_value,"Main neck label stitched ~2mm left of center");
  assert.equal(afterSec.results[careIdx].typed_value_zh,"主唛车缝左偏约 2mm");
  assert.equal(afterSec.results[collarIdx].reason,"0.8 cm loose rib thread observed at left collar seam");
  assert.equal(afterSec.results[collarIdx].reason_zh,"左肩领口罗纹浮线 0.8cm");
  assert.equal(afterSec.results[collarIdx].annotations[0].label,"Loose collar seam thread");
  assert.equal(afterSec.results[collarIdx].annotations[0].label_zh,"领口浮线瑕疵");

  await reviewCandidate(reviewer,`/staff/reports/${cmpRepSub.id}`,fullTr.revision);
  for(let i=0;i<50;i++){if(!await workOnce())break;}

  // Verify NEW-008: Online report & PDF content, special chars (·, ±), measurement traceability, and red defect bounding-box overlay
  const pubReport=await cust.fetch(`/orders/${orderCmp.id}/report`);
  const pdfTicket=await cust.fetch(`/orders/${orderCmp.id}/report/versions/${pubReport.version}/pdf`);
  const pdfUrl=new URL(pdfTicket.url);
  const pdfDownload=await cust.fetch(pdfUrl.pathname.slice("/api/v1".length)+pdfUrl.search);
  const rawPdf:Buffer=pdfDownload.pdf;
  assert.equal(rawPdf.subarray(0,5).toString(),"%PDF-");

  if (process.env.QCW_CAPTURE_REPORT_FIXTURES==="1") {
    const { mkdirSync, writeFileSync } = await import("node:fs");
    mkdirSync(".next/qc-report-review",{recursive:true});
    writeFileSync(".next/qc-report-review/legacy-comparison.pdf",rawPdf);
  }
  // Inspect visible text through each embedded font's Unicode map. Decoding
  // raw WinAnsi bytes can falsely match unrelated compressed image streams.
  const allPdfText = (await extractPdfText(rawPdf)).replace(/\s+/gu," ");

  // 1) Special characters: middle dot \xb7 (·) and plus-minus \xb1 (±) preserved in PDF!
  assert.ok(allPdfText.includes("\xb7"),"PDF preserves middle dot (· / 0xB7)");
  assert.ok(allPdfText.includes("\xb15mm") || allPdfText.includes("\xb1"),"PDF preserves plus-minus (± / 0xB1) tolerance symbol");
  assert.equal(allPdfText.match(/Target 52\.5 ±0\.5 cm \| Range 52-53 cm/gu)?.length,2,"Only the two bound chest results show the agreed tolerance");
  // 2) Measurement traceability: conditions, method, attempts #1/#2, inspector, and English annotation label
  assert.ok(allPdfText.includes("Garment laid flat"),"PDF includes measurement conditions");
  assert.ok(allPdfText.includes("Method:"),"PDF includes measurement method");
  assert.ok(allPdfText.includes("Attempt #1: 52 cm") && allPdfText.includes("Attempt #2: 52.4 cm"),"PDF includes full measurement attempt history");
  assert.ok(allPdfText.includes("Inspector:"),"PDF includes measurement operator & timestamp");
  assert.ok(allPdfText.includes("Loose collar seam thread"),"PDF includes translated defect annotation label");
  // 3) PDF vector rectangle / composited JPEG red bounding box + untouched original file in private_files
  const {rows:[origFileAfter]}=await pool.query<{data:Buffer}>("select data from private_files where key=$1",["media/"+defectMediaId]);
  assert.equal(createHash("sha256").update(origFileAfter.data).digest("hex"),origShaBefore,"Original media asset in private_files remains bit-for-bit untouched");

  // Extract embedded JPEG streams (FFD8FF ... FFD9) from PDF and verify at least one embedded image contains red bounding-box pixels!
  let foundRedBoxInEmbeddedJpeg=false;
  let jpegScan=0;
  while(jpegScan<rawPdf.length-4) {
    const soi=rawPdf.indexOf(Buffer.from([0xff,0xd8,0xff]),jpegScan);
    if(soi===-1) break;
    const eoi=rawPdf.indexOf(Buffer.from([0xff,0xd9]),soi+3);
    if(eoi===-1) break;
    const jpgSlice=rawPdf.subarray(soi,eoi+2);
    jpegScan=eoi+2;
    try {
      const {data:rawRgb,info}=await sharp(jpgSlice).raw().toBuffer({resolveWithObject:true});
      if(info.channels>=3) {
        let redCount=0;
        for(let p=0;p<rawRgb.length;p+=info.channels) {
          if(rawRgb[p]!>190 && rawRgb[p+1]!<80 && rawRgb[p+2]!<80) redCount++;
        }
        if(redCount>=50) {
          foundRedBoxInEmbeddedJpeg=true;
          break;
        }
      }
    } catch {}
  }
  assert.equal(foundRedBoxInEmbeddedJpeg,true,"Embedded defect photo in PDF contains visible red bounding-box pixels");

  // =========================================================================
  // 5. Section 四: 4-Step Golden Sample Conversion Workflow (Customer Request -> Pending Task -> Scan/Seal/REF_SAFE -> Active & Notified)
  // =========================================================================
  // cmpItemA is currently in R-01 (receiving zone, NOT reference zone).
  // Step 1: Customer requests converting cmpItemA to a Golden Sample without waiting for warehouse staff first!
  const gsReq=await cust.fetch(`/orders/${orderCmp.id}/dispositions`,{
    item_id:cmpItemA,
    action:"reserve_reference",
    condition_note:"Keep Ivory M top as Golden Sample for bulk production",
    terms_version_id:termsId,
  },"POST",201);
  // Step 2: System creates pending task; item is NOT yet an active reference sample
  assert.equal(gsReq.state,"requested");
  const deskPendingGs=await cust.fetch("/me/desk");
  const pendingRefRow=deskPendingGs.references.find((r:{item_id:string})=>r.item_id===cmpItemA);
  assert.ok(pendingRefRow);
  assert.equal(pendingRefRow.state,"pending_safe_storage");
  assert.ok(String(pendingRefRow.seal_code).startsWith("GS-"));

  // Negative check: Before warehouse seals & moves into REF_SAFE, reference_match order using pendingRefRow.reference_id is blocked!
  const refMatchOffer=catalog.find((o:{sku_code:string})=>o.sku_code==="apparel-reference_match-1")!;
  const prematureRefErr=await cust.replayHistoricalOrder("/orders",{
    lines:[{
      category_id:refMatchOffer.category_id,
      offer_id:refMatchOffer.offer_id,
      quantity:1,
      options:{reference_id:pendingRefRow.reference_id},
    }],
  },"POST",409);
  assert.equal(prematureRefErr.error.code,"REFERENCE_UNAVAILABLE");

  // Negative check: Moving into REF_SAFE with wrong seal_code is blocked!
  const stDesk=await receiving.fetch("/staff/storage");
  const wfTask=stDesk.pending_reference_tasks.find((t:{item_id:string})=>t.item_id===cmpItemA);
  assert.ok(wfTask,"Warehouse storage desk lists pending Golden Sample sealing task");
  const unsealedMove=await receiving.fetch("/staff/storage/move",{
    item_id:cmpItemA,revision:wfTask.item_revision,location_id:locRef.id,
    scanned_item_code:cmpCodeA,scanned_location_code:locRef.code,
  },"POST",409);
  assert.equal(unsealedMove.error.code,"SEAL_REQUIRED");
  const wrongSealErr=await receiving.fetch("/staff/storage/move",{
    item_id:cmpItemA,
    revision:wfTask.item_revision,
    location_id:locRef.id,
    scanned_item_code:cmpCodeA,
    scanned_location_code:locRef.code,
    seal_code:"GS-WRONG-SEAL",
  },"POST",409);
  assert.equal(wrongSealErr.error.code,"SEAL_CODE_MISMATCH");

  // Step 3: Warehouse scans item + applies/confirms seal_code + moves into REF_SAFE (A-04-02-03)
  const sealedMove=await receiving.fetch("/staff/storage/move",{
    item_id:cmpItemA,
    revision:wfTask.item_revision,
    location_id:locRef.id,
    scanned_item_code:cmpCodeA,
    scanned_location_code:locRef.code,
    seal_code:wfTask.seal_code,
  });
  assert.equal(sealedMove.reference_activated,true);
  assert.equal(sealedMove.seal_code,wfTask.seal_code);

  // Step 4: System confirms conversion complete (state='active', disposition='completed') and notifies customer!
  const activeRefs=(await cust.fetch("/me/reference-samples")).items;
  const activatedGs=activeRefs.find((r:{item_id:string})=>r.item_id===cmpItemA);
  assert.ok(activatedGs);
  assert.equal(activatedGs.state,"active");
  assert.equal(activatedGs.safe_location_code,locRef.code);
  assert.equal(activatedGs.seal_code,wfTask.seal_code);

  const notices=(await cust.fetch("/me/notifications")).rows;
  assert.ok(notices.some((n:{template:string})=>n.template==="reference.sealed"),"Customer receives reference.sealed notification");
  await cust.fetch("/me/reference-samples/"+activatedGs.reference_id+"/release",{terms_version_id:termsId});
  const nextRequest=await cust.fetch(`/orders/${orderCmp.id}/dispositions`,{
    item_id:cmpItemA,action:"reserve_reference",terms_version_id:termsId,
  },"POST",201);
  assert.equal(nextRequest.state,"requested","A prior seal in the same location is insufficient for a new authorization");
  const cancelledTask=(await receiving.fetch("/staff/storage")).pending_reference_tasks.find((t:{item_id:string})=>t.item_id===cmpItemA);
  assert.ok(cancelledTask);
  await cust.fetch("/me/dispositions/"+nextRequest.id+"/cancel",{revision:nextRequest.revision,reason:"Cancel new safe-storage request"});
  assert.ok(!(await receiving.fetch("/staff/storage")).pending_reference_tasks.some((t:{item_id:string})=>t.item_id===cmpItemA));
  await receiving.fetch("/staff/storage/move",{
    item_id:cmpItemA,revision:cancelledTask.item_revision,location_id:locRef.id,
    scanned_item_code:cmpCodeA,scanned_location_code:locRef.code,seal_code:cancelledTask.seal_code,
  },"POST",409);
  const renewed=await cust.fetch(`/orders/${orderCmp.id}/dispositions`,{
    item_id:cmpItemA,action:"reserve_reference",terms_version_id:termsId,
  },"POST",201);
  const nextTask=(await receiving.fetch("/staff/storage")).pending_reference_tasks.find((t:{item_id:string})=>t.item_id===cmpItemA);
  const movesBefore=await pool.query("select count(*)::int n from storage_events where item_id=$1 and action='move'",[cmpItemA]);
  const resealed=await receiving.fetch("/staff/storage/move",{
    item_id:cmpItemA,revision:nextTask.item_revision,location_id:locRef.id,
    scanned_item_code:cmpCodeA,scanned_location_code:locRef.code,seal_code:nextTask.seal_code,
  });
  assert.equal(resealed.reference_activated,true);
  assert.equal((await pool.query("select state from disposition_requests where id=$1",[renewed.id])).rows[0].state,"completed");
  assert.deepEqual((await pool.query("select count(*)::int n from storage_events where item_id=$1 and action='move'",[cmpItemA])).rows,movesBefore.rows);
});

test("order instructions and operation notes reach the authorized staff without changing committed scope",async()=>{
  const {c,terms}=await signCustomer(),other=(await signCustomer()).c;
  const admin=await staffLogin("admin"),receiver=await staffLogin("receiving"),inspector=await staffLogin("inspector");
  const {offers}=await c.fetch("/catalog");
  const offer=offers.find((row:{sku_code:string})=>row.sku_code==="apparel-inspection-1");
  const sku={id:"EL-test",quantity:1,sku_code:"H-01",product_name:"Test jacket",size_label:"M",
    color_declared:"Black",inspection_note:"Check stitching near the zipper."};
  const line={category_id:offer.category_id,offer_id:offer.offer_id,quantity:1,attributes:{expected_lines:[sku]}};
  const tooLong=await c.replayHistoricalOrder("/orders",{lines:[{...line,attributes:{expected_lines:[{...sku,inspection_note:"缝".repeat(301)}]}}]},"POST",422);
  assert.equal(tooLong.error.code,"SKU_NOTE_TOO_LONG");
  const {draft,quote}=await createAndPay(c,[line],terms);
  const path=`/orders/${draft.id}`;
  const order=await c.fetch(path);
  assert.equal(order.items[0].declared_fields.notes,sku.inspection_note);

  const operationPath=`/staff/orders/${draft.id}/operation-notes`;
  const adminPath=`/staff/orders/by-number/${draft.public_no}`;
  const handoff={body:"Private handoff: matched seller evidence."};
  await admin.fetch(operationPath,{body:"  "},"POST",422);
  await c.fetch(operationPath,handoff,"POST",403);
  const handoffKey=randomUUID();
  await Promise.all([admin.fetch(operationPath,handoff,"POST",201,handoffKey),admin.fetch(operationPath,handoff,"POST",201,handoffKey)]);
  const operations=await admin.fetch(adminPath);
  assert.equal(operations.operation_notes.filter((note:{body:string})=>note.body===handoff.body).length,1);
  assert.ok(operations.operation_notes[0].at);
  assert.ok(operations.operation_notes[0].display_name);
  assert.equal((await c.fetch(path)).operation_notes,undefined);

  const supplementPath=path+"/inspection-instructions";
  await other.fetch(supplementPath,{body:"Unauthorized instructions."},"POST",404);
  await c.fetch(supplementPath,{body:"  "},"POST",422);
  const first=await c.fetch(supplementPath,{body:"Could you also check the zipper pull?"},"POST",201);
  const late=await c.fetch(supplementPath,{body:"Could you check the cuff?"},"POST",201);
  const firstStaff=`/staff/tickets/${first.id}`;
  const initial=await admin.fetch(firstStaff);
  assert.equal(initial.order_instruction.can_confirm,true);
  const verdict={kind:"decide_order_instruction",revision:initial.revision,decision:"confirmed",body:"Check the zipper pull during the visual check."};
  await admin.fetch(firstStaff+"/events",verdict);
  const reply=await c.fetch(`/cases/${first.id}`);
  assert.deepEqual(reply.order_instruction,{decision:"confirmed"});
  assert.ok(reply.events.some((event:{body:string})=>event.body===verdict.body));
  await other.fetch(`/cases/${first.id}`,undefined,"GET",404);

  const address=(await c.fetch("/me/receiving-address")).warehouse_address.id;
  const tracking="ZT"+randomUUID().slice(0,8).toUpperCase();
  const advice=await c.fetch("/me/parcels",{address_id:address,carrier_code:"zto",tracking_no:tracking,order_ids:[draft.id]},"POST",201);
  const parcel=await receiver.fetch("/staff/intake/check-in",{tracking_no:tracking,advice_id:advice.id,carrier_code:"zto",
    outer_media_ids:[await receiver.photo("intake_outer")]},"POST",201);
  const loc=(await pool.query<{id:string}>("select id from storage_locations where code='R-01'")).rows[0].id;
  const unpacked=await receiver.fetch(`/staff/packages/${parcel.id}/items`,{revision:parcel.revision,items:[{code:newSampleCode(),location_id:loc}]},"POST",201);
  await completeRecordedParcel(receiver,parcel.id,unpacked,1);
  await receiver.fetch(`/staff/items/${unpacked.item_ids[0]}/assign`,{revision:1,order_line_id:order.items[0].order_line_id,
    expected_item_id:order.items[0].id,evidence_ids:[await receiver.photo("label_photo")]});
  const task=(await admin.fetch(adminPath)).tasks[0];
  const taskPath=`/staff/inspection-tasks/${task.id}`;
  const taskHandoff={body:"Private task note: item staged at the measuring table."};
  await inspector.fetch(taskPath+"/operation-notes",taskHandoff,"POST",403);
  await inspector.fetch(taskPath+"/start",{revision:task.revision});
  await inspector.fetch(taskPath+"/operation-notes",taskHandoff,"POST",201);
  const view=await inspector.fetch(taskPath);
  assert.equal(view.declared_fields.notes,sku.inspection_note);
  for(const body of [handoff.body,verdict.body,taskHandoff.body]){
    assert.ok(view.operation_notes.some((note:{body:string})=>note.body===body));
  }
  await pool.query(`insert into audit_events(at,actor_type,action,entity_type,entity_id,after)
    select now()+interval '1 second','staff','order_handoff_note','orders',$1,jsonb_build_object('body','Fixture note '||n)
    from generate_series(1,51) n`,[draft.id]);
  const manyNotes=await inspector.fetch(taskPath);
  assert.equal(manyNotes.operation_notes.length,51);
  assert.equal(manyNotes.operation_notes[0].body,verdict.body);
  const lateStaff=`/staff/tickets/${late.id}`;
  const pending=await admin.fetch(lateStaff);
  assert.equal(pending.order_instruction.can_confirm,false);
  const blocked=await admin.fetch(lateStaff+"/events",{...verdict,revision:pending.revision},"POST",409);
  assert.equal(blocked.error.code,"ORDER_INSTRUCTION_TOO_LATE");
  await admin.fetch(lateStaff+"/events",{...verdict,revision:pending.revision,decision:"declined",body:"Inspection is underway."});
  assert.deepEqual((await c.fetch(`/cases/${late.id}`)).order_instruction,{decision:"declined"});
  const final=await admin.fetch(adminPath);
  assert.equal(final.order.state,"inspecting");
  assert.equal(final.quotes[0].amount_cents,quote.amount_cents);
  assert.equal((await c.fetch(path)).customer_notes,null);
});

test("customer workspace binds the reviewed checklist, preserves notes and paginates owned orders",async()=>{
  const {c,terms}=await signCustomer();
  const {c:other}=await signCustomer();
  const {offers}=await historicalTemplateRates(await c.fetch("/catalog"));
  const offer=offers.find((row:{sku_code:string})=>row.sku_code==="apparel-sub-bottoms-inspection-1");
  assert.equal(offer.category_slug,"apparel");
  const line={category_id:offer.category_id,offer_id:offer.offer_id,template_version_id:offer.template_version_id,
    quantity:30,attributes:{garment_type:"bottoms",name:"Test leggings"},items:[
      {sample_code:"P-01",garment_type:"bottoms",supplier_alias:"Supplier A",tracking_no:"SF12345678"},
      {sample_code:"P-02",garment_type:"bottoms",supplier_alias:"Supplier B",tracking_no:"ZTO1234567"},
    ]};
  const wrongVersion=await c.replayHistoricalOrder("/orders",{lines:[{...line,template_version_id:randomUUID()}]},"POST",409);
  assert.equal(wrongVersion.error.code,"TEMPLATE_CHANGED");
  const wrongGarment=await c.replayHistoricalOrder("/orders",{lines:[{...line,attributes:{garment_type:"tops"}}]},"POST",422);
  assert.equal(wrongGarment.error.code,"INCOMPATIBLE_SAMPLES");

  const maxNote="缝".repeat(500);
  const longNote=maxNote+"边";
  const invalidCreate=await c.fetch("/orders",{lines:[line],customer_notes:longNote},"POST",422);
  assert.equal(invalidCreate.error.code,"INVALID_REQUEST");
  assert.match(invalidCreate.error.message,/customer_notes.*500/);
  const created=await c.replayHistoricalOrder("/orders",{lines:[line],customer_notes:maxNote},"POST",201);
  const path="/orders/"+created.id;
  const invalidEdit=await c.fetch(path,{revision:created.revision,lines:[line],customer_notes:longNote},"PATCH",422);
  assert.equal(invalidEdit.error.code,"INVALID_REQUEST");
  assert.match(invalidEdit.error.message,/customer_notes.*500/);
  const unchanged=await c.fetch(path);
  assert.equal(unchanged.customer_notes,maxNote);
  assert.equal(unchanged.revision,created.revision);
  await other.replayHistoricalOrder(path,{revision:created.revision,lines:[line],customer_notes:"Other customer"},"PATCH",404);
  const written=await c.replayHistoricalOrder(path,{revision:created.revision,lines:[line],customer_notes:"Check the waist seam."},"PATCH");
  assert.equal((await c.fetch(path)).customer_notes,"Check the waist seam.");
  const cleared=await c.replayHistoricalOrder(path,{revision:written.revision,lines:[line],customer_notes:""},"PATCH");
  assert.equal((await c.fetch(path)).customer_notes,"");
  const quote=await c.replayHistoricalOrder(path+"/quotes",{revision:cleared.revision},"POST",201);
  assert.equal(quote.order_id,created.id);
  assert.equal(quote.line_snapshot[0].template_version_id,line.template_version_id);
  assert.equal(quote.line_snapshot[0].price_version,offer.price_version);
  assert.equal(quote.amount_cents,30*offer.rules.unit_cents);
  assert(Date.parse(quote.expires_at)>Date.now());
  await other.replayHistoricalOrder(path+"/quotes",{revision:cleared.revision},"POST",404);

  const submit=await c.replayHistoricalOrder(path+"/submit",{revision:cleared.revision,quote_id:quote.id,terms_version_ids:terms.map(t=>t.id),
    acknowledgements:{scope_notice:true,samples_not_batch:true,seller_refund_is_mine:true,no_certification:true,restricted_items:true}});
  const checkout=await c.fetch("/charges/"+submit.charge.charge_item_id+"/checkout",{quote_revision:quote.revision});
  const paid=await c.fetch("/checkout/demo/"+checkout.attempt_id,{});
  assert.equal(paid.order_number,created.public_no);
  const order=await c.fetch(path);
  assert.equal(order.state,"awaiting_samples");
  const submittedEdit=await c.replayHistoricalOrder(path,{revision:order.revision,lines:[line],customer_notes:"Late change"},"PATCH",409);
  assert.equal(submittedEdit.error.code,"ORDER_NOT_EDITABLE");
  assert.equal(order.items.length,30);
  assert.equal(new Set(order.items.map((item:{id:string})=>item.id)).size,30);
  assert.equal(order.items[1].declared_fields.tracking_no,"ZTO1234567");

  for(let i=0;i<21;i++) {
    await c.replayHistoricalOrder("/orders",{lines:[{category_id:line.category_id,offer_id:line.offer_id,quantity:1}]},"POST",201);
  }
  const first=await c.fetch("/me/orders?state=draft");
  const second=await c.fetch("/me/orders?state=draft&page=2");
  assert.equal(first.rows.length,20);
  assert.equal(first.has_more,true);
  assert.equal(second.rows.length,1);
  assert.equal(second.has_more,false);
  assert(!first.rows.some((row:{id:string})=>row.id===second.rows[0].id));
  assert.equal((await c.fetch("/me/orders?q="+created.public_no.toLowerCase())).rows[0].payment_state,"paid");
  assert.deepEqual((await other.fetch("/me/orders?q="+created.public_no)).rows,[]);
});

test("a ten-item shortage stays frozen until the case is resolved and all ten items are identified",async()=>{
  const {c,terms,registration}=await signCustomer();
  const {c:other}=await signCustomer();
  const receiver=await staffLogin("receiving");
  const support=await staffLogin("admin");
  const {offers}=await c.fetch("/catalog");
  const offer=offers.find((row:{sku_code:string})=>row.sku_code==="apparel-inspection-1");
  const {draft}=await createAndPay(c,[{category_id:offer.category_id,offer_id:offer.offer_id,quantity:10}],terms);
  const path="/orders/"+draft.id;
  const declared=(await c.fetch(path)).items;
  const {locations}=await receiver.fetch("/staff/desk");
  const receiving=locations.find((row:{code:string})=>row.code==="R-01");

  async function advise() {
    const tracking_no="SF"+randomUUID().replaceAll("-","").slice(0,10).toUpperCase();
    const advice=await c.fetch("/me/parcels",{address_id:registration.warehouse_address.id,tracking_no,carrier_code:"sf",order_ids:[draft.id]},"POST",201);
    return {tracking_no,id:advice.id};
  }
  async function receive(advice:Awaited<ReturnType<typeof advise>>,positions:{id:string;order_line_id:string}[]) {
    const pkg=await receiver.fetch("/staff/intake/check-in",{tracking_no:advice.tracking_no,advice_id:advice.id,
      carrier_code:"sf",outer_media_ids:[await receiver.photo("intake_outer")]},"POST",201);
    const intake=await receiver.fetch("/staff/packages/"+pkg.id+"/items",{revision:pkg.revision,
      items:positions.map(()=>({code:newSampleCode(),location_id:receiving.id}))},"POST",201);
    for(const [index,position] of positions.entries()) {
      const itemPath="/staff/items/"+intake.item_ids[index];
      const evidence=await receiver.photo("label_photo");
      await receiver.fetch(itemPath+"/assign",{revision:1,order_line_id:position.order_line_id,
        expected_item_id:position.id,evidence_ids:[evidence]});
    }
    const revision=await completeRecordedParcel(receiver,pkg.id,intake,positions.length);
    return {id:pkg.id,revision};
  }

  const first=await advise(),later=await advise();
  const pkg=await receive(first,declared.slice(0,8));
  const splitOrder=(await c.fetch("/me/orders")).rows.find((row:{id:string})=>row.id===draft.id);
  assert.equal(splitOrder.has_intake_discrepancy,false);
  assert.equal((await c.fetch(path)).expected_lines_summary.confirmed_short_units_total,0);
  const discrepancyPath="/staff/packages/"+pkg.id+"/discrepancy";
  const partial=await receiver.fetch(discrepancyPath,{revision:pkg.revision,order_id:draft.id,
    discrepancy_type:"partial_shipment_in_transit",expected_qty:10,actual_qty:8,note:"Two items are in a separate parcel."});
  assert.equal(partial.order_held,false);
  assert.equal((await c.fetch(path)).state,"awaiting_samples");
  const shortage=await receiver.fetch(discrepancyPath,{revision:partial.revision,order_id:draft.id,
    discrepancy_type:"shortage",expected_qty:10,actual_qty:8,note:"Seller reported the second shipment missing."});
  assert.equal(shortage.order_held,true);
  assert.equal((await c.fetch(path)).state,"on_hold");
  assert((await c.fetch("/actions")).rows.some((row:{id:string})=>row.id===shortage.ticket_id));
  await other.fetch("/cases/"+shortage.ticket_id,undefined,"GET",404);

  const ticket=await c.fetch("/cases/"+shortage.ticket_id);
  const reply=await c.fetch("/cases/"+shortage.ticket_id+"/messages",{revision:ticket.revision,body:"Seller will replace the two missing items."});
  await support.fetch("/staff/tickets/"+shortage.ticket_id+"/events",{kind:"resolve",revision:reply.revision,body:"Customer confirmed replacement."});
  const resume="/staff/orders/"+draft.id+"/resume",reason="Reconciled replacement against the order.";
  assert.equal((await receiver.fetch(resume,{reason},"POST",409)).error.code,"ORDER_BLOCKED");
  await receive(later,declared.slice(8));
  assert.equal((await c.fetch(path)).state,"on_hold");
  assert.equal((await receiver.fetch(resume,{reason})).state,"queued");
  assert.equal((await c.fetch(path)).items.filter((item:{item_id:string|null})=>item.item_id).length,10);
  assert.equal((await pool.query("select count(*)::int n from inspection_tasks t join order_lines l on l.id=t.order_line_id where l.order_id=$1",[draft.id])).rows[0].n,10);
  assert(!(await c.fetch("/actions")).rows.some((row:{id:string})=>row.id===shortage.ticket_id));
});

test("UX-C04: only the selected damaged parcel is answered, even for concurrent duplicate requests",async()=>{
  const {c,terms,registration}=await signCustomer();
  const {c:other}=await signCustomer();
  const receiver=await staffLogin("receiving");
  const offer=(await c.fetch("/catalog")).offers.find((row:{sku_code:string})=>row.sku_code==="apparel-inspection-1");
  const create=async()=> (await createAndPay(c,[{category_id:offer.category_id,offer_id:offer.offer_id,quantity:2}],terms)).draft;
  const active=await create(),different=await create();
  const parcels:Array<{id:string;package_id:string}>=[];
  for(const outer_condition of ["torn","wet"]) {
    const tracking_no="SF"+randomUUID().replaceAll("-","").slice(0,10).toUpperCase();
    const advice=await c.fetch("/me/parcels",{address_id:registration.warehouse_address.id,tracking_no,carrier_code:"sf",
      order_ids:[active.id]},"POST",201);
    const pkg=await receiver.fetch("/staff/intake/check-in",{tracking_no,advice_id:advice.id,carrier_code:"sf",
      outer_media_ids:[await receiver.photo("intake_outer")],outer_condition,condition_note:"Outer carton has visible damage."},"POST",201);
    parcels.push({id:advice.id,package_id:pkg.id});
  }
  const [first,second]=parcels;
  const actions=async(client:Client)=> (await client.fetch("/actions")).rows.filter(
    (r:{kind:string;order_public_no:string})=>r.kind==="parcel_discrepancy"&&r.order_public_no===active.public_no);
  const unrelated=await receiver.fetch(`/staff/receiving/packages/${first.package_id}/exceptions`,{
    exception_type:"mislabelled_item",scope_level:"parcel_level",order_id:active.id,
    note:"Label audit is separate from damage to the carton."},"POST",201);
  assert.ok(unrelated.ticket_no.startsWith("EXC-"));
  const initial=await actions(c);
  assert.deepEqual(initial.map((r:{id:string})=>r.id).sort(),[first.id,second.id].sort());
  assert(initial.every((r:{state:string;received_units:number})=>r.state==="condition_discrepancy"&&r.received_units===0));
  assert.equal((await actions(other)).length,0);
  const detail=async()=>c.fetch("/orders/"+active.id);
  const before=await detail();
  assert(before.parcels.every((p:{discrepancy_response_due:boolean})=>p.discrepancy_response_due));
  assert.equal(before.parcels.find((p:{id:string})=>p.id===first.id).discrepancy_case,null);
  await receiver.fetch(`/staff/receiving/exceptions/${unrelated.id}/resolve`,{
    note:"The label has now been checked. The carton is still damaged."});
  assert.deepEqual((await actions(c)).map((r:{id:string})=>r.id).sort(),[first.id,second.id].sort());
  const data={subject:"Review the affected carton",message:"Please review the damage and wait for my reply.",
    category:"damage_or_loss",order_id:active.id,discrepancy_resolution:"wait_remaining"};
  const body={...data,parcel_id:second.id};
  await c.fetch("/me/cases",data,"POST",422);
  await other.fetch("/me/cases",body,"POST",404);
  await c.fetch("/me/cases",{...body,order_id:different.id},"POST",409);
  assert.equal((await actions(c)).length,2);
  const key=randomUUID();
  const [created,replay]=await Promise.all([c.fetch("/me/cases",body,"POST",200,key),c.fetch("/me/cases",body,"POST",200,key)]);
  assert.deepEqual(replay,created);
  await c.fetch("/me/cases",{...body,discrepancy_resolution:"proceed_with_received"},"POST",409);
  const stored=(await pool.query("select id,details from tickets where order_id=$1 and details->>'package_id'=$2",
    [active.id,second.package_id])).rows;
  assert.equal(stored.length,1);
  assert.equal(stored[0].id,created.id);
  assert.equal(stored[0].details.parcel_advice_id,second.id);
  assert.equal(stored[0].details.discrepancy_resolution,"wait_remaining");
  assert.deepEqual((await actions(c)).map((row:{id:string})=>row.id),[first.id]);
  const updated=await detail();
  const exact=updated.parcels.find((p:{id:string})=>p.id===second.id);
  assert.equal(exact.discrepancy_response_due,false);
  assert.equal(exact.discrepancy_case.id,created.id);
  assert.equal(exact.discrepancy_case.state,"open");
  assert.equal(updated.parcels.find((p:{id:string})=>p.id===first.id).discrepancy_response_due,true);
  assert.equal(updated.expected_lines_summary.discrepancy_resolution_record,null);
  assert.equal(updated.revision,before.revision);
  assert.equal(updated.state,before.state);
  assert.equal(updated.sla_due_at,before.sla_due_at);
  assert.equal((await c.fetch("/cases/"+created.id)).parcel.id,second.id);
  await other.fetch("/cases/"+created.id,undefined,"GET",404);
  await c.fetch("/me/cases",{...data,parcel_id:first.id,discrepancy_resolution:"replace_or_dispute"});
  assert.equal((await actions(c)).length,0);
  assert.equal((await detail()).parcels.find((p:{id:string})=>p.id===second.id).discrepancy_case.id,created.id);
});

test("UX-C04: receiving cases cover only their own parcel issue in either order",async()=>{
  const {c,terms,registration}=await signCustomer();
  const receiver=await staffLogin("receiving");
  const support=await staffLogin("admin");
  const offer=(await c.fetch("/catalog")).offers.find((row:{sku_code:string})=>row.sku_code==="apparel-inspection-1");
  const receiving=(await receiver.fetch("/staff/desk")).locations.find((l:{code:string})=>l.code==="R-01");
  for(const first of ["quantity","carton","customer"]) {
    const tracking_no="SF"+randomUUID().replaceAll("-","").slice(0,10).toUpperCase();
    const items=[1,2].map(n=>({tracking_no,sample_code:"RECEIPT-"+n,supplier_alias:"Fixture",size_label:"M",color_declared:"Blue"}));
    const {draft}=await createAndPay(c,[{category_id:offer.category_id,offer_id:offer.offer_id,quantity:2,items}],terms);
    const order=()=>c.fetch("/orders/"+draft.id);
    const line=(await order()).lines[0].id;
    const advice=await c.fetch("/me/parcels",{address_id:registration.warehouse_address.id,tracking_no,
      carrier_code:"sf",order_ids:[draft.id]},"POST",201);
    const pkg=await receiver.fetch("/staff/intake/check-in",{tracking_no,advice_id:advice.id,carrier_code:"sf",
      outer_media_ids:[await receiver.photo("intake_outer")],outer_condition:"torn",condition_note:"Outer carton split."},"POST",201);
    const unpacked=await receiver.fetch("/staff/packages/"+pkg.id+"/items",{revision:pkg.revision,
      items:[{code:newSampleCode(),location_id:receiving.id}]},"POST",201);
    const position=(await order()).items[0];
    await receiver.fetch("/staff/items/"+unpacked.item_ids[0]+"/assign",{revision:1,order_line_id:line,
      expected_item_id:position.id,evidence_ids:[await receiver.photo("label_photo")]});
    const actions=async()=> (await c.fetch("/actions")).rows;
    const decisions=async()=> (await actions()).filter((r:{kind:string;id:string})=>r.kind==="parcel_discrepancy"&&r.id===advice.id);
    const decision={subject:"Review the remaining discrepancy",message:"Please wait for confirmation.",
      category:"receipt_mismatch",order_id:draft.id,parcel_id:advice.id,discrepancy_resolution:"wait_remaining"};
    const reportDamage=(revision:number)=>receiver.fetch(`/staff/receiving/packages/${pkg.id}/exceptions`,{
      revision,exception_type:"damaged_outer",scope_level:"parcel_level",order_line_id:line,note:"Outer carton torn on delivery."},"POST",201);
    const reportShortage=(revision:number)=>receiver.fetch("/staff/packages/"+pkg.id+"/discrepancy",{
      revision,order_id:draft.id,discrepancy_type:"shortage",expected_qty:2,actual_qty:1,note:"One missing unit in this parcel."});
    assert.equal((await order()).parcels[0].discrepancy_kind,"shortage");
    await c.fetch("/me/cases",decision,"POST",409);
    if(first==="customer") {
      const answered=await c.fetch("/me/cases",{...decision,discrepancy_kind:"shortage"});
      assert.equal((await order()).parcels[0].discrepancy_kind,"damaged_outer");
      assert.equal((await decisions())[0].state,"condition_discrepancy");
      await c.fetch("/me/cases",{...decision,discrepancy_kind:"shortage"},"POST",409);
      const remaining=await c.fetch("/me/cases",{...decision,discrepancy_kind:"damaged_outer"});
      assert.notEqual(remaining.id,answered.id);
      assert.deepEqual(await decisions(),[]);
      continue;
    }
    const quantityFirst=first==="quantity";
    const initial=await (quantityFirst?reportShortage:reportDamage)(unpacked.revision);
    assert.ok(initial.ticket_no.startsWith(quantityFirst?"QTY-":"EXC-"));
    assert.ok((await actions()).some((r:{id:string;kind:string})=>r.kind==="support"&&r.id===initial.ticket_id));
    const due=(await order()).parcels[0];
    assert.equal(due.discrepancy_response_due,true);
    assert.equal(due.discrepancy_case,null);
    assert.equal(due.discrepancy_kind,quantityFirst?"damaged_outer":"shortage");
    assert.deepEqual((await decisions()).map((r:{state:string})=>r.state),
      [quantityFirst?"condition_discrepancy":"quantity_discrepancy"]);
    await c.fetch("/me/cases",{...decision,discrepancy_kind:quantityFirst?"shortage":"damaged_outer"},"POST",409);
    const other=await (quantityFirst?reportDamage:reportShortage)(initial.package_revision??initial.revision);
    assert.ok(other.ticket_no.startsWith(quantityFirst?"EXC-":"QTY-"));
    const finished=(await order()).parcels[0];
    assert.equal(finished.discrepancy_response_due,false);
    assert.equal(finished.discrepancy_kind,null);
    assert.ok([initial.ticket_id,other.ticket_id].includes(finished.discrepancy_case.id));
    assert.deepEqual(await decisions(),[]);
    await c.fetch("/me/cases",{...decision,discrepancy_kind:due.discrepancy_kind},"POST",409);
    await c.fetch("/me/cases",decision,"POST",409);
    for(const incident of [initial,other]) {
      const ticket=await c.fetch("/cases/"+incident.ticket_id);
      const reply=await c.fetch("/cases/"+incident.ticket_id+"/messages",{revision:ticket.revision,
        body:"Noted this specific discrepancy. The seller will provide a replacement."});
      if(incident.ticket_no.startsWith("EXC-")) {
        await receiver.fetch("/staff/receiving/exceptions/"+incident.id+"/resolve",{note:"Customer reviewed the outer carton."});
      } else {
        await support.fetch("/staff/tickets/"+incident.ticket_id+"/events",{kind:"resolve",
          revision:reply.revision,body:"Seller will supply the missing unit."});
      }
      assert.deepEqual(await decisions(),[]);
      const refreshed=(await order()).parcels[0];
      assert.equal(refreshed.discrepancy_response_due,false);
      assert.equal(refreshed.discrepancy_kind,null);
      assert.ok([initial.ticket_id,other.ticket_id].includes(refreshed.discrepancy_case.id));
      assert.ok(!(await actions()).some((row:{id:string})=>row.id===incident.ticket_id));
      await c.fetch("/me/cases",{...decision,discrepancy_kind:due.discrepancy_kind},"POST",409);
    }
  }
});

test("a shared inbound parcel attributes scanned items only to their own inspection orders",async()=>{
  const {c,terms,registration}=await signCustomer();
  const receiver=await staffLogin("receiving");
  const offer=(await c.fetch("/catalog")).offers.find((row:{sku_code:string})=>row.sku_code==="apparel-inspection-1");
  const orderIds=[];
  for(const quantity of [1,2]) {
    const {draft}=await createAndPay(c,[{category_id:offer.category_id,offer_id:offer.offer_id,quantity}],terms);
    orderIds.push(draft.id);
  }
  const tracking_no="SF"+randomUUID().replaceAll("-","").slice(0,10).toUpperCase();
  const advice=await c.fetch("/me/parcels",{address_id:registration.warehouse_address.id,tracking_no,carrier_code:"sf",order_ids:orderIds},"POST",201);
  const pkg=await receiver.fetch("/staff/intake/check-in",{tracking_no,advice_id:advice.id,carrier_code:"sf",
    outer_media_ids:[await receiver.photo("intake_outer")]},"POST",201);
  const receiving=(await receiver.fetch("/staff/desk")).locations.find((row:{code:string})=>row.code==="R-01");
  const unpacked=await receiver.fetch("/staff/packages/"+pkg.id+"/items",{revision:pkg.revision,
    items:Array.from({length:3},()=>({code:newSampleCode(),location_id:receiving.id}))},"POST",201);
  let index=0;
  for(const id of orderIds) {
    const order=await c.fetch("/orders/"+id);
    assert.equal(order.expected_lines_summary.confirmed_short_units_total,0);
    for(const position of order.items) await receiver.fetch("/staff/items/"+unpacked.item_ids[index++]+"/assign",{
      revision:1,order_line_id:position.order_line_id,expected_item_id:position.id,evidence_ids:[await receiver.photo("label_photo")],
    });
  }
  for(const [index,id] of orderIds.entries()) {
    const order=await c.fetch("/orders/"+id);
    assert.equal(order.parcels[0].logged_item_count,index+1);
    assert.equal(order.expected_lines_summary.extra_units_total,0);
    assert.equal(order.expected_lines_summary.short_units_total,0);
  }
  assert.ok(!(await c.fetch("/actions")).rows.some((row:{kind:string;id:string})=>row.kind==="parcel_discrepancy"&&row.id===advice.id));
});

test("a standalone 30-item inspection splits a documented defect, a reference sample and forwarding",async()=>{
  const {c,terms,registration}=await signCustomer();
  const other=(await signCustomer()).c;
  const receiver=await staffLogin("receiving");
  const inspector=await staffLogin("inspector");
  const reviewer=await staffLogin("reviewer");
  const {offers}=await historicalTemplateRates(await c.fetch("/catalog"));
  const offer=offers.find((row:{sku_code:string})=>row.sku_code==="apparel-inspection-1");
  const tracking=Array.from({length:3},()=>("SF"+randomUUID().replaceAll("-","").slice(0,10).toUpperCase()));
  const items=Array.from({length:30},(_,index)=>({
    sample_code:"BATCH-"+String(index+1).padStart(2,"0"),
    supplier_alias:"Fixture supplier",
    size_label:"M",color_declared:"Navy",tracking_no:index===0?tracking[0].replace("SF","sf "):tracking[Math.floor(index/10)],
  }));
  const {draft,quote}=await createAndPay(c,[{category_id:offer.category_id,offer_id:offer.offer_id,quantity:30,items}],terms);
  assert.equal(quote.amount_cents,offer.rules.unit_cents*30);
  const path="/orders/"+draft.id;
  const positions=(await c.fetch(path)).items;
  const pendingWaybills=async (remaining:string[])=>{
    const detail=await c.fetch(path);
    assert.deepEqual(detail.unregistered_waybills,[...remaining].sort().map(tracking_no=>({tracking_no,item_count:10})));
    assert.equal(detail.parcel_registration_due,remaining.length>0);
    const list=await c.fetch("/me/orders?q="+draft.public_no);
    assert.equal(list.rows[0].parcel_registration_due,detail.parcel_registration_due);
    const actions=await c.fetch("/actions");
    assert.equal(actions.rows.some(row=>row.id===draft.id&&row.state==="awaiting_samples"),detail.parcel_registration_due);
  };
  await pendingWaybills(tracking);
  await other.fetch(path,undefined,"GET",404);
  assert(!(await other.fetch("/actions")).rows.some(row=>row.id===draft.id));
  const existingAdvice=await c.fetch("/me/parcels",{address_id:registration.warehouse_address.id,
    tracking_no:tracking[1],carrier_code:"sf",order_ids:[]},"POST",201);
  await pendingWaybills(tracking);
  const desk=await receiver.fetch("/staff/desk");
  const receiving=desk.locations.find((row:{code:string})=>row.code==="R-01");
  const referenceZone=desk.locations.find((row:{code:string})=>row.code==="A-04-02-03");
  const physical:{id:string;code:string}[]=[];
  for(const [index,tracking_no] of tracking.entries()) {
    const advice=index===1?existingAdvice:await c.fetch("/me/parcels",{address_id:registration.warehouse_address.id,tracking_no,
      carrier_code:"sf",order_ids:[draft.id]},"POST",201);
    if(index===1) await c.fetch(`/me/parcels/${advice.id}/link-order`,{order_id:draft.id});
    await pendingWaybills(tracking.slice(index+1));
    const carrier_code=index===0?"zto":"sf";
    if(index===0) {
      const correct=`/me/parcels/${advice.id}/correct`;
      const correction={revision:1,carrier_code:"sf",tracking_no:"SF"+randomUUID().slice(0,8),reason:"Seller updated the parcel label."};
      assert.equal((await c.fetch(correct,correction,"POST",422)).error.code,"TRACKING_VERIFICATION_REQUIRED");
      await other.fetch(correct,{...correction,phone:"13800000000"},"POST",404);
      const corrected=await c.fetch(correct,{...correction,phone:"13800000000"});
      const trackingRecord=(await pool.query("select source_phone_ciphertext from tracking_records where id=$1",[corrected.tracking_id])).rows[0];
      assert(trackingRecord.source_phone_ciphertext);
      assert(!String(trackingRecord.source_phone_ciphertext).includes("13800000000"));
      assert(!JSON.stringify(corrected).includes("13800000000"));
      await pendingWaybills(tracking.slice(1));
      await c.fetch(correct,{revision:corrected.revision,carrier_code,tracking_no,reason:"Seller confirmed the original number."});
    }
    const registered=(await c.fetch(path)).parcels.find(row=>row.id===advice.id);
    assert.equal(registered.warehouse_state,null);
    const catalogCarrier=(await c.fetch("/carriers")).carriers.find(row=>row.code===carrier_code);
    assert.equal(registered.carrier_name,catalogCarrier.labels.en);
    const pkg=await receiver.fetch("/staff/intake/check-in",{tracking_no,advice_id:advice.id,carrier_code,
      outer_media_ids:[await receiver.photo("intake_outer")]},"POST",201);
    const batch=Array.from({length:10},()=>({code:newSampleCode(),location_id:receiving.id}));
    const intake=await receiver.fetch("/staff/packages/"+pkg.id+"/items",{revision:pkg.revision,items:batch},"POST",201);
    for(const [offset,id] of (intake.item_ids as string[]).entries()) {
      const position=positions[index*10+offset];
      await receiver.fetch("/staff/items/"+id+"/assign",{revision:1,expected_item_id:position.id,
        order_line_id:position.order_line_id,evidence_ids:[await receiver.photo("label_photo")]});
      physical.push({id,code:batch[offset].code});
    }
    assert.equal((await c.fetch(path)).state,"awaiting_samples");
    await completeRecordedParcel(receiver,pkg.id,intake,10);
    assert.equal((await c.fetch(path)).state,index<2?"awaiting_samples":"queued");
  }
  const firstInventory=await c.fetch("/me/inventory?filter=inspection");
  const parcels=(await c.fetch("/me/desk")).advices;
  for(const number of tracking) {
    const parcel=parcels.find((row:{tracking_norm:string})=>row.tracking_norm===number);
    assert.equal(parcel.declared_item_count,10);
    assert.deepEqual(parcel.declared_suppliers,["Fixture supplier"]);
    assert.equal(parcel.received_quantity,10);
  }
  const secondInventory=await c.fetch("/me/inventory?filter=inspection&page=2");
  assert.deepEqual(firstInventory.summary,{total:30,inspection:30,handling:0,inspected:0,reference:0});
  assert.equal(firstInventory.has_more,true);
  assert.equal(secondInventory.has_more,false);
  assert.deepEqual(new Set([...firstInventory.rows,...secondInventory.rows].map(row=>row.item_id)),new Set(physical.map(item=>item.id)));
  const laterCode=secondInventory.rows[0].code;
  const exact=(await c.fetch("/me/inventory?code="+laterCode)).rows[0];
  assert.equal(exact.code,laterCode);
  assert(!("location_code" in exact));
  assert.equal((await (await signCustomer()).c.fetch("/me/inventory?code="+laterCode,undefined,"GET",404)).error.code,"NOT_FOUND");
  await receiver.fetch("/me/inventory",undefined,"GET",403);
  await c.fetch("/me/inventory?filter=nonexistent",undefined,"GET",422);
  const {rows:tasks}=await pool.query<{id:string;revision:number;item_id:string}>(`select t.id,t.revision,a.item_id from inspection_tasks t
    join order_line_item_links a on a.id=t.assignment_id join order_lines l on l.id=t.order_line_id where l.order_id=$1`,[draft.id]);
  assert.equal(tasks.length,30);
  for(const task of tasks) {
    const taskPath="/staff/inspection-tasks/"+task.id;
    if(task===tasks[1]) {
      const completed=physical.find(item=>item.id===tasks[0].item_id)!;
      const inventory=await c.fetch("/me/inventory?filter=inspected");
      assert.deepEqual(inventory.summary,{total:30,inspection:29,handling:0,inspected:1,reference:0});
      assert.deepEqual(inventory.rows.map(item=>item.item_id),[completed.id]);
      assert.equal((await receiver.fetch("/staff/items/by-code?code="+completed.code)).item.inspection_stage,"inspected");
      assert.equal((await c.fetch(path)).items.find(item=>item.item_id===completed.id).inspection_stage,"inspected");
    }
    const started=await inspector.fetch(taskPath+"/start",{revision:task.revision});
    if(task===tasks[0]) {
      const current=physical.find(item=>item.id===task.item_id)!;
      const untouched=physical.find(item=>item.id===tasks[1].item_id)!;
      assert.equal((await receiver.fetch("/staff/items/by-code?code="+current.code)).item.inspection_stage,"in_inspection");
      assert.equal((await receiver.fetch("/staff/items/by-code?code="+untouched.code)).item.inspection_stage,"pending",
        "Starting one assignment must not mark another item on the same order line as inspecting.");
      const currentCustomer=(await c.fetch("/me/inventory?code="+current.code)).rows[0];
      const untouchedCustomer=(await c.fetch("/me/inventory?code="+untouched.code)).rows[0];
      assert.equal(currentCustomer.inspection_stage,"in_inspection");assert.equal(untouchedCustomer.inspection_stage,"pending");
      const pkg=(await pool.query("select package_id from warehouse_items where id=$1",[current.id])).rows[0].package_id;
      const warehouse=(await receiver.fetch("/staff/packages/"+pkg)).items;
      assert.equal(warehouse.find(item=>item.id===current.id).inspection_stage,"in_inspection");
      const otherInPackage=warehouse.filter(item=>item.id!==current.id);
      assert.equal(otherInPackage.length,9);assert(otherInPackage.every(item=>item.inspection_stage==="pending"));
    }
    const view=await inspector.fetch(taskPath) as InspectionView;
    if(task.item_id!==physical[0].id) {
      await submitRequiredChecks(inspector,task.id,started.revision,view);
      continue;
    }
    const results=[];
    for(const check of view.content.checks.filter(check=>check.required)) {
      const common={item_key:check.key,component:view.components[0].id,attempt:1,method:check.method,
        is_final:true,evidence_ids:[await inspector.photo("shot")]};
      results.push(check.key==="appearance"?{...common,status:"OBSERVED_ISSUE",reason:"Open seam at hem.",
        details:{part_code:"hem",severity:"material_issue",annotations:[{x:25,y:55,w:25,h:15,label:"Open seam"}]}}
        :{...common,status:"RECORDED",typed_value:42,unit:check.unit});
    }
    const written=await inspector.fetch(taskPath+"/results",{revision:started.revision,results},"PUT");
    await inspector.fetch(taskPath+"/submit",{revision:written.revision});
  }
  const checkedInventory=await c.fetch("/me/inventory?filter=inspection");
  assert.deepEqual(checkedInventory.rows,[]);
  assert.deepEqual(checkedInventory.summary,{total:30,inspection:0,handling:0,inspected:30,reference:0});
  const order=await c.fetch(path);
  const submitted=await inspector.fetch("/staff/orders/"+draft.id+"/report/submit",{revision:order.revision,task_ids:tasks.map(task=>task.id)});
  await reviewCandidate(reviewer,"/staff/reports/"+submitted.id,1);
  for(let i=0;i<100;i++) {if(!await workOnce()) break;}
  const report=await c.fetch(path+"/report");
  assert.equal(report.snapshot.sections.length,30);
  const {summary:readyInventory}=await c.fetch("/me/inventory?filter=handling");
  assert.deepEqual(readyInventory,{total:30,inspection:0,handling:30,inspected:30,reference:0});
  assert.equal((await c.fetch("/me/desk?include_items=0")).summary.awaiting_instructions,readyInventory.handling);
  const defect=report.snapshot.sections.flatMap((section:{results:object[]})=>section.results)
    .find((result:{item:string;status:string})=>result.item===physical[0].code&&result.status==="OBSERVED_ISSUE");
  assert.equal(defect.annotations[0].label,"Open seam");
  assert((await c.fetch("/media/"+defect.evidence_ids[0])).image.length>0);

  const terms_version_id=terms.find((term:{kind:string})=>term.kind==="terms").id;
  await c.fetch(path+"/dispositions",{action:"retain",item_id:physical[0].id,terms_version_id,days:0},"POST",422);
  assert.equal((await pool.query("select count(*)::int n from disposition_requests where item_id=$1",[physical[0].id])).rows[0].n,0);
  const toSeller={recipient:"Fixture seller",address:"Fixture return address",phone:"00000000000"};
  const toForwarder={recipient:"Fixture forwarder",address:"Fixture forwarding address",phone:"00000000000",member_code:"TEST-BATCH"};
  const returned=await c.fetch(path+"/dispositions",{action:"return_to_seller",item_id:physical[0].id,terms_version_id,
    destination:toSeller,return_info:{requested_from_seller:true,customer_pays_shipping:true}},"POST",201);
  const forwarded=await c.fetch(path+"/dispositions",{action:"to_forwarder",item_id:physical[1].id,terms_version_id,destination:toForwarder},"POST",201);
  await c.fetch(path+"/dispositions",{action:"reserve_reference",item_id:physical[2].id,terms_version_id},"POST",201);
  const sealed=(await receiver.fetch("/staff/storage")).pending_reference_tasks.find((task:{item_id:string})=>task.item_id===physical[2].id);
  assert.equal((await receiver.fetch("/staff/storage/move",{item_id:physical[2].id,revision:sealed.item_revision,
    location_id:referenceZone.id,scanned_item_code:physical[2].code,scanned_location_code:referenceZone.code,seal_code:sealed.seal_code})).reference_activated,true);
  const activeInventory=await c.fetch("/me/inventory?filter=reference");
  assert.equal(activeInventory.summary.reference,1);
  assert.deepEqual(activeInventory.rows.map(row=>row.item_id),[physical[2].id]);
  assert(!("safe_location_code" in activeInventory.rows[0].reference_sample));

  for(const [instruction,item] of [[returned,physical[0]],[forwarded,physical[1]]]) {
    const batch=await c.fetch("/dispatch-batches",{disposition_ids:[instruction.id]},"POST",201);
    const confirmed=await c.fetch("/dispatch-batches/"+batch.batch_id+"/confirm",{revision:batch.revision});
    const batchPath="/staff/dispatch-batches/"+batch.batch_id;
    const quoteInput={revision:confirmed.revision,rate_version_id:desk.rates[0].id,parcels:[{item_ids:[item.id],weight_g:540}]};
    let quoted=await receiver.fetch(batchPath+"/quote",quoteInput);
    if(instruction.id===returned.id) {
      const old=quoted;
      await pool.query("update dispatch_quote_versions set expires_at=now()+interval '2 seconds' where id=$1",[old.quote_id]);
      const stale=await c.fetch("/quotes/"+old.quote_id+"/accept",{revision:old.revision});
      const attempt=await c.fetch("/charges/"+stale.charge_item_id+"/checkout",{quote_revision:old.revision});
      await pool.query("select pg_sleep(2)");
      const requestRenewal={...quoteInput,revision:old.revision};
      const quotePath=path+"/quotes/"+old.quote_id;
      assert.equal((await c.fetch(quotePath)).state,"expired");
      assert(!(await c.fetch("/actions")).rows.some(row=>row.id===stale.charge_item_id));
      await pool.query("update payments set state='processing' where id=$1",[attempt.attempt_id]);
      assert.equal((await c.fetch(quotePath)).state,"processing");
      assert.equal((await receiver.fetch(batchPath)).batch.renewable_quote,false);
      await receiver.fetch(batchPath+"/quote",requestRenewal,"POST",409);
      await pool.query("update payments set state='canceled' where id=$1",[attempt.attempt_id]);
      assert.equal((await receiver.fetch(batchPath)).batch.renewable_quote,true);
      const sameKey=randomUUID();
      quoted=await receiver.fetch(batchPath+"/quote",requestRenewal,"POST",200,sameKey);
      assert.deepEqual(await receiver.fetch(batchPath+"/quote",requestRenewal,"POST",200,sameKey),quoted);
      assert.equal((await c.fetch(quotePath)).state,"inactive");
      assert((await c.fetch("/actions")).rows.some(row=>row.id===quoted.quote_id));
      const oldBill=(await c.fetch("/me/billing")).charges.find(row=>row.charge_item_id===stale.charge_item_id);
      assert.equal(oldBill.state,"void");
      assert.equal(oldBill.amount_cents,old.amount_cents);
    }
    const charge=await c.fetch("/quotes/"+quoted.quote_id+"/accept",{revision:quoted.revision});
    const payment=await c.fetch("/charges/"+charge.charge_item_id+"/checkout",{quote_revision:quoted.revision});
    await c.fetch("/checkout/demo/"+payment.attempt_id,{});
    const packed=await receiver.fetch(batchPath+"/parcels",{revision:quoted.revision+1,quote_id:quoted.quote_id,item_ids:[item.id],
      weight_g:540,packed_media_ids:[await receiver.photo("dispatch")]},"POST",201);
    const tracking_no="YTO"+randomUUID().slice(0,8).toUpperCase();
    await receiver.fetch("/staff/shipments/"+packed.shipment_id+"/handover",{revision:packed.revision,item_ids:[item.id],
      carrier_code:"yto",tracking_no,handed_at:new Date().toISOString(),evidence_ids:[await receiver.photo("dispatch")]});
    assert.equal((await c.fetch("/shipments/"+packed.shipment_id+"/tracking")).tracking_no,tracking_no);
  }
  const final=await c.fetch(path);
  assert.equal(final.shipments.length,2);
  assert.equal(final.items.filter((item:{custody_state:string})=>item.custody_state==="outbound").length,2);
  assert((await c.fetch("/me/reference-samples")).items.some((item:{item_id:string;state:string})=>item.item_id===physical[2].id&&item.state==="active"));
  const charges=(await c.fetch("/me/billing")).charges.filter((charge:{order_ids:string[]})=>charge.order_ids.includes(draft.id));
  assert.equal(charges.filter((charge:{purpose:string;state:string})=>charge.purpose==="dispatch"&&charge.state==="paid").length,2);
});

test("customer display preferences are validated and stay with the authenticated account",async()=>{
  const {c,registration}=await signCustomer();
  const {c:other}=await signCustomer();
  const unchanged=(await other.fetch("/me")).profile;
  assert.equal((await c.fetch("/me",{timezone:"Not/AZone"},"PATCH",422)).error.code,"INVALID_TIMEZONE");
  await c.fetch("/me",{display_name:"   "},"PATCH",422);
  await c.fetch("/me",{user_id:randomUUID(),display_name:"Not allowed"},"PATCH",422);
  await (await staffLogin("reviewer")).fetch("/me",{timezone:"UTC"},"PATCH",403);
  const profile=await c.fetch("/me",{display_name:"  Fixture workshop  ",timezone:"Pacific/Honolulu"},"PATCH");
  assert.deepEqual(profile,{display_name:"Fixture workshop",timezone:"Pacific/Honolulu"});
  assert.deepEqual((await c.fetch("/me")).profile,profile);
  assert.deepEqual((await other.fetch("/me")).profile,unchanged);
  assert.equal((await c.fetch("/me/receiving-address")).receiving_code,registration.receiving_code);
  assert.deepEqual(await c.fetch("/me",{timezone:null},"PATCH"),{...profile,timezone:null});
});

test("billing uses business dates and resolves a historical charge within the owning account",async()=>{
  const {c}=await signCustomer(),other=(await signCustomer()).c;
  const {actor}=await c.fetch("/me");
  const offer=(await c.fetch("/catalog")).offers.find((row:{sku_code:string})=>row.sku_code==="apparel-inspection-1");
  const draft=await c.replayHistoricalOrder("/orders",{lines:[{category_id:offer.category_id,offer_id:offer.offer_id,quantity:1}]},"POST",201);
  const quote=await c.replayHistoricalOrder("/orders/"+draft.id+"/quotes",{revision:draft.revision},"POST",201);
  await pool.query(`with quoted as (
    insert into inspection_quotes(order_id,revision,line_snapshot,terms_snapshot,amount_cents,currency,accepted_at,expires_at)
    select q.order_id,1000-i,q.line_snapshot,q.terms_snapshot,q.amount_cents,q.currency,now()-i*interval '1 day',now()-i*interval '1 day'+interval '30 minutes'
    from inspection_quotes q cross join generate_series(1,405) i where q.id=$1 returning *
  )
  insert into charge_items(org_id,purpose,inspection_quote_id,amount_cents,currency,snapshot,voided_at)
    select $2,'inspection',id,amount_cents,currency,jsonb_build_object('order_id',order_id,'quote_revision',revision),expires_at
    from quoted`,[quote.id,actor.org]);
  const regular=(await c.fetch("/me/billing")).charges as {charge_item_id:string;posted_at:string;order_ids:string[]}[];
  assert.equal(regular.length,200);
  assert(regular.every((row,index)=>index===0||Date.parse(regular[index-1].posted_at)>Date.parse(row.posted_at)));
  assert(regular.every(row=>row.order_ids.length===1&&row.order_ids[0]===draft.id));
  const historical=(await pool.query(`select c.id from charge_items c join inspection_quotes q on q.id=c.inspection_quote_id
    where q.order_id=$1 order by q.accepted_at asc limit 1`,[draft.id])).rows[0].id;
  assert(!regular.some(row=>row.charge_item_id===historical));
  const focus="/me/desk?include_items=0&charge="+historical;
  const selected=(await c.fetch(focus)).bills;
  assert.equal(selected[0].charge_item_id,historical);
  assert.deepEqual(selected[0].order_numbers,[draft.public_no]);
  assert.equal(selected[0].state,"void");
  assert.deepEqual((await other.fetch(focus)).bills,[]);
  const finance=await staffLogin("admin");
  const cashPath="/staff/admin/reconciliation?purpose=inspection&q="+encodeURIComponent(draft.public_no);
  const beforeCash=await finance.fetch(cashPath+"&page=1");
  assert.equal(beforeCash.rows.length,50);
  assert.equal(beforeCash.has_more,true);
  assert(!beforeCash.rows.some((r:{charge_item_id:string})=>r.charge_item_id===historical));

  const paymentId=randomUUID();
  await pool.query(`insert into payments(id,charge_item_id,provider,amount_cents,state,idempotency_key)
    values($1::uuid,$2,'stripe',$3,'partially_refunded',$1::uuid::text)`,[paymentId,historical,quote.amount_cents]);
  await pool.query(`insert into refunds(id,payment_id,source,amount_cents,reason,state,created_at)
    select gen_random_uuid(),$1,'provider_dashboard',1,'Fixture refund','succeeded',now()-i*interval '1 day'
    from generate_series(1,21) i`,[paymentId]);
  const history="/me/desk?include_items=0&include_activity=0";
  const firstPage=await c.fetch(history+"&charge_page=1&refund_page=1");
  assert.equal(firstPage.has_more_charges,true);
  assert.equal(firstPage.has_more_refunds,true);
  assert.equal(firstPage.bills.length,20);
  assert.equal(firstPage.refunds.length,20);
  assert.deepEqual(firstPage.bills.map(row=>row.charge_item_id),regular.slice(0,20).map(row=>row.charge_item_id));
  const finalPage=await c.fetch(history+"&charge_page=21&refund_page=2");
  assert.equal(finalPage.has_more_charges,false);
  assert.equal(finalPage.has_more_refunds,false);
  assert.equal(finalPage.bills.length,5);
  assert.equal(finalPage.bills.at(-1).charge_item_id,historical);
  assert.equal(finalPage.bills.at(-1).refunded_cents,21);
  assert.equal(finalPage.refunds.length,1);
  assert(!firstPage.refunds.some(row=>row.id===finalPage.refunds[0].id));
  assert.deepEqual(finalPage.refunds[0].order_numbers,[draft.public_no]);
  const focusedPage=await c.fetch(focus+"&charge_page=1&refund_page=2");
  assert.equal(focusedPage.bills[0].charge_item_id,historical);
  assert.equal(focusedPage.refunds[0].id,finalPage.refunds[0].id);
  const foreignPage=await other.fetch(focus+"&charge_page=1&refund_page=2");
  assert.deepEqual(foreignPage.bills,[]);
  assert.deepEqual(foreignPage.refunds,[]);
  const currentCash=await finance.fetch(cashPath+"&page=1");
  const historicalCash=await finance.fetch(cashPath+"&page=9");
  assert.equal(currentCash.summary.paid_cents-beforeCash.summary.paid_cents,quote.amount_cents);
  assert.equal(currentCash.summary.refunded_cents-beforeCash.summary.refunded_cents,21);
  assert.deepEqual(currentCash.summary,historicalCash.summary);
  assert.equal(historicalCash.has_more,false);
  assert.equal(historicalCash.rows.length,5);
  assert.equal(historicalCash.rows.at(-1).charge_item_id,historical);
  assert.equal(historicalCash.rows.at(-1).net_cents,quote.amount_cents-21);
  await c.fetch(history+"&charge_page=0",undefined,"GET",422);
});

test("customer action pages reach every owned task beyond the legacy batch",async()=>{
  const {c}=await signCustomer(),other=(await signCustomer()).c;
  const {actor}=await c.fetch("/me");
  const offer=(await c.fetch("/catalog")).offers.find(row=>row.sku_code==="apparel-inspection-1");
  const order=await c.replayHistoricalOrder("/orders",{lines:[{category_id:offer.category_id,offer_id:offer.offer_id,quantity:1}]},"POST",201);
  await pool.query(`with created as (
    insert into orders(id,public_no,org_id,created_by,state,is_test)
    select gen_random_uuid(),'QW-'||upper(substr(replace(gen_random_uuid()::text,'-',''),1,12)),$1,$2,'draft',true
    from generate_series(1,205) returning id,org_id
  ) insert into order_lines(order_id,org_id,offer_id,category_id,template_version_id,quantity,options,attributes,draft_items)
    select c.id,c.org_id,l.offer_id,l.category_id,l.template_version_id,l.quantity,l.options,l.attributes,l.draft_items
    from created c cross join order_lines l where l.order_id=$3`,[actor.org,actor.id,order.id]);
  const expected=(await pool.query("select id from orders where org_id=$1 order by public_no,id",[actor.org])).rows.map(row=>row.id);
  assert.equal(expected.length,206);
  assert.equal((await c.fetch("/actions")).rows.length,200);
  const actual:string[]=[];
  for(let page=1;page<=11;page++) {
    const batch=await c.fetch("/actions?page="+page);
    assert.equal(batch.rows.length,page===11?6:20);
    assert.equal(batch.has_more,page<11);
    actual.push(...batch.rows.map(row=>row.id));
  }
  assert.deepEqual(actual,expected);
  assert.equal(new Set(actual).size,206);
  assert.deepEqual(await other.fetch("/actions?page=11"),{rows:[],has_more:false});
  await c.fetch("/actions?page=0",undefined,"GET",422);
  await c.fetch("/actions?page=10001",undefined,"GET",422);
  const staff=await staffLogin("receiving");
  await staff.fetch("/actions?page=1",undefined,"GET",403);
});

test("Quote validity settings require admin MFA, preserve historical quotes and govern each new quote type",async()=>{
  const admin=await staffLogin("admin"),receiver=await staffLogin("receiving");
  const {c,terms}=await signCustomer();
  const endpoint="/staff/admin/quote-policy",initial=await admin.fetch(endpoint);
  await c.fetch(endpoint,undefined,"GET",403);await receiver.fetch(endpoint,undefined,"GET",403);
  const offer=(await c.fetch("/catalog")).offers.find(row=>row.sku_code==="apparel-inspection-1");
  const draft=await c.replayHistoricalOrder("/orders",{lines:[{category_id:offer.category_id,offer_id:offer.offer_id,quantity:1}]},"POST",201);
  const oldQuote=await c.replayHistoricalOrder(`/orders/${draft.id}/quotes`,{revision:draft.revision},"POST",201);
  const body={inspection_minutes:1440,dispatch_minutes:2880,storage_minutes:10080,expected_updated_at:initial.updated_at};
  const mfa=(await pool.query("select mfa_at from sessions where token_hash=$1",[admin.sessionHash()])).rows[0].mfa_at;
  await pool.query("update sessions set mfa_at=null where token_hash=$1",[admin.sessionHash()]);
  try {assert.equal((await admin.fetch(endpoint,body,"POST",403)).error.code,"STAFF_REAUTH_REQUIRED");}
  finally {await pool.query("update sessions set mfa_at=$2 where token_hash=$1",[admin.sessionHash(),mfa]);}
  await admin.fetch(endpoint,{...body,inspection_minutes:1},"POST",422);
  let current=await admin.fetch(endpoint,body);
  try {
    await admin.fetch(endpoint,body,"POST",409);
    const responses=await Promise.allSettled([1440,2880].map(inspection_minutes=>admin.fetch(endpoint,
      {...body,inspection_minutes,expected_updated_at:current.updated_at})));
    assert.equal(responses.filter(result=>result.status==="fulfilled").length,1);
    const rejected=responses.find(result=>result.status==="rejected") as PromiseRejectedResult;
    assert.equal(rejected.reason.actual,409);assert.match(rejected.reason.message,/VERSION_CONFLICT/);
    current=await admin.fetch(endpoint);
    const quote=await c.replayHistoricalOrder(`/orders/${draft.id}/quotes`,{revision:draft.revision},"POST",201);
    assert(Math.abs(Date.parse(quote.expires_at)-Date.now()-current.inspection_minutes*60000)<2000);
    assert.equal((await pool.query("select expires_at from inspection_quotes where id=$1",[oldQuote.id])).rows[0].expires_at.toISOString(),oldQuote.expires_at);
    const receiving=await c.fetch("/me/receiving-address");
    const tracking="SF"+randomUUID().replaceAll("-","").slice(0,12).toUpperCase();
    const advice=await c.fetch("/me/parcels",{address_id:receiving.warehouse_address.id,tracking_no:tracking,carrier_code:"sf"},"POST",201);
    const photo=new FormData();photo.set("kind","intake_outer");photo.set("photo",new File([new Uint8Array(await sharp({create:{width:40,height:40,channels:3,background:"#16736d"}}).png().toBuffer())],"fixture.png",{type:"image/png"}));
    const media=await receiver.fetch("/staff/media",photo,"POST",201);
    const parcel=await receiver.fetch("/staff/intake/check-in",{tracking_no:tracking,carrier_code:"sf",advice_id:advice.id,outer_media_ids:[media.id]},"POST",201);
    const desk=await receiver.fetch("/staff/desk"),location=desk.locations.find(row=>row.code==="R-01");
    const unpacked=await receiver.fetch(`/staff/packages/${parcel.id}/items`,{revision:parcel.revision,items:[1,2].map(()=>({code:newSampleCode(),location_id:location.id}))},"POST",201);
    const termsId=terms.find(row=>row.kind==="terms")!.id;
    const retained=await c.fetch(`/me/items/${unpacked.item_ids[0]}/dispositions`,{action:"retain",days:30,terms_version_id:termsId},"POST",201);
    const storage=await admin.fetch(`/staff/dispositions/${retained.id}/storage-quote`,{});
    const stored=(await pool.query("select expires_at,snapshot from storage_quotes where id=$1",[storage.quote_id])).rows[0];
    assert(Math.abs(stored.expires_at.valueOf()-Date.now()-current.storage_minutes*60000)<2000);
    assert.equal(stored.snapshot.quote_validity.minutes,current.storage_minutes);
    const forward=await c.fetch(`/me/items/${unpacked.item_ids[1]}/dispositions`,{action:"to_forwarder",terms_version_id:termsId,destination:{recipient:"Fixture forwarder",phone:"13800000000",address:"Isolated destination",member_code:"FIXTURE-MEMBER"}},"POST",201);
    const batch=await c.fetch("/dispatch-batches",{disposition_ids:[forward.id]},"POST",201);
    const confirmed=await c.fetch(`/dispatch-batches/${batch.batch_id}/confirm`,{revision:batch.revision});
    const shipping=await receiver.fetch(`/staff/dispatch-batches/${batch.batch_id}/quote`,{revision:confirmed.revision,rate_version_id:desk.rates[0].id,parcels:[{item_ids:[unpacked.item_ids[1]],weight_g:540}]});
    const shipped=(await pool.query("select expires_at,snapshot from dispatch_quote_versions where id=$1",[shipping.quote_id])).rows[0];
    assert(Math.abs(shipped.expires_at.valueOf()-Date.now()-current.dispatch_minutes*60000)<2000);
    assert.equal(shipped.snapshot.quote_validity.minutes,current.dispatch_minutes);
  } finally {
    const latest=await admin.fetch(endpoint);
    await admin.fetch(endpoint,{inspection_minutes:initial.inspection_minutes,dispatch_minutes:initial.dispatch_minutes,storage_minutes:initial.storage_minutes,expected_updated_at:latest.updated_at});
  }
});

test("Checkout deadlines persist across response loss, expire remotely with recovery and distinguish late payments from late callbacks",async t=>{
  const {c,terms}=await signCustomer(),admin=await staffLogin("admin");
  const {actor}=await c.fetch("/me"),offer=(await c.fetch("/catalog")).offers.find(row=>row.sku_code==="apparel-inspection-1");
  const cases=[];
  for(let index=0;index<4;index++) {
    const draft=await c.replayHistoricalOrder("/orders",{lines:[{category_id:offer.category_id,offer_id:offer.offer_id,quantity:1}]},"POST",201);
    const quote=await c.replayHistoricalOrder(`/orders/${draft.id}/quotes`,{revision:draft.revision},"POST",201);
    await pool.query("update inspection_quotes set expires_at=date_trunc('second',clock_timestamp())+interval '4 seconds' where id=$1",[quote.id]);
    const submitted=await c.replayHistoricalOrder(`/orders/${draft.id}/submit`,{revision:draft.revision,quote_id:quote.id,terms_version_ids:terms.map(term=>term.id),
      acknowledgements:{scope_notice:true,samples_not_batch:true,seller_refund_is_mine:true,no_certification:true,restricted_items:true}});
    await pool.query("update orders set is_test=false where id=$1",[draft.id]);
    cases.push({draft,quote,charge:submitted.charge.charge_item_id,key:randomUUID()});
  }
  setFixtureEnv(t,{QCW_DEMO:"0",STRIPE_SECRET_KEY:"sk_test_fixture",STRIPE_WEBHOOK_SECRET:"whsec_deadline_fixture"});
  const CommonJsStripe:typeof Stripe=createRequire(import.meta.url)("stripe");
  const prototypes=new Set([Stripe,CommonJsStripe].map(Client=>Object.getPrototypeOf(new Client("sk_test_fixture").checkout.sessions)));
  const sessions=new Map<string,any>(),paramsByKey=new Map<string,Stripe.Checkout.SessionCreateParams>();let loseCreate=true,loseExpiry=true;
  for(const prototype of prototypes) {
    t.mock.method(prototype,"create",async(params:Stripe.Checkout.SessionCreateParams,options:{idempotencyKey:string})=>{
      const previous=paramsByKey.get(options.idempotencyKey);
      if(previous)assert.deepEqual(params,previous,"A retry must retain the exact native expiry and creation parameters.");
      else {
        paramsByKey.set(options.idempotencyKey,structuredClone(params));
        assert(params.expires_at!>=Math.floor(Date.now()/1000)+1800&&params.expires_at!<=Math.floor(Date.now()/1000)+86400);
        sessions.set(options.idempotencyKey,{id:"cs_test_"+randomUUID(),status:"open",url:"https://checkout.stripe.com/fixture",
          metadata:params.metadata,amount_total:Number(params.line_items?.[0].price_data?.unit_amount),currency:"usd",livemode:false});
      }
      if(loseCreate){loseCreate=false;throw new Error("Fixture lost session-create response");}
      return sessions.get(options.idempotencyKey);
    });
    t.mock.method(prototype,"retrieve",async(id:string)=>{
      const session=[...sessions.values()].find(row=>row.id===id);assert(session,"Only isolated fixture sessions may be read");return session;
    });
    t.mock.method(prototype,"list",async(filters:Stripe.Checkout.SessionListParams)=>{
      assert(filters.created);
      return {data:[...sessions.values()],has_more:false};
    });
    t.mock.method(prototype,"expire",async(id:string,_body:unknown,options:{idempotencyKey:string})=>{
      const session=[...sessions.values()].find(row=>row.id===id);assert(session);assert.equal(options.idempotencyKey,"checkout-expire:"+session.metadata.payment_id);
      session.status="expired";session.url=null;
      if(loseExpiry){loseExpiry=false;throw new Error("Fixture lost expiration response");}
      return session;
    });
  }
  const path=(entry:typeof cases[number])=>`/charges/${entry.charge}/checkout`,body=(entry:typeof cases[number])=>({quote_revision:entry.quote.revision});
  await c.fetch(path(cases[0]),body(cases[0]),"POST",500,cases[0].key);
  async function replaceOrderQuote(entry:typeof cases[number],expected:number) {
    process.env.QCW_DEMO="1";
    try {
      const current=await c.fetch("/orders/"+entry.draft.id);
      const quote=await c.replayHistoricalOrder(`/orders/${entry.draft.id}/quotes`,{revision:current.revision},"POST",201);
      return await c.replayHistoricalOrder(`/orders/${entry.draft.id}/submit`,{
        revision:current.revision,quote_id:quote.id,terms_version_ids:terms.map(term=>term.id),
        acknowledgements:{scope_notice:true,samples_not_batch:true,seller_refund_is_mine:true,no_certification:true,restricted_items:true},
      },"POST",expected);
    } finally {process.env.QCW_DEMO="0";}
  }
  assert.equal((await replaceOrderQuote(cases[0],409)).error.code,"PAYMENT_PROCESSING");
  const recovered=await Promise.all([c.fetch(path(cases[0]),body(cases[0]),"POST",200,cases[0].key),c.fetch(path(cases[0]),body(cases[0]))]);
  const first=recovered[0];assert.deepEqual(recovered[1],first);
  const second=await c.fetch(path(cases[1]),body(cases[1])),third=await c.fetch(path(cases[2]),body(cases[2]));
  loseCreate=true;
  await c.fetch(path(cases[3]),body(cases[3]),"POST",500,cases[3].key);
  const abandoned=(await pool.query("select id,provider_ref from payments where charge_item_id=$1",[cases[3].charge])).rows[0];
  assert.equal(abandoned.provider_ref,null);
  assert.equal(sessions.size,4);
  process.env.QCW_DEMO="1";
  try {
    assert.equal((await c.fetch(`/checkout/demo/${first.attempt_id}`,{},"POST",409)).error.code,"PAYMENT_MODE_MISMATCH");
    assert.equal((await c.fetch(path(cases[0]),body(cases[0]),"POST",409)).error.code,"PAYMENT_MODE_MISMATCH");
  } finally {process.env.QCW_DEMO="0";}
  assert.equal((await pool.query("select count(*)::int n from payments where charge_item_id=$1",[cases[0].charge])).rows[0].n,1);
  assert.equal((await pool.query("select count(*)::int n from outbox_events where type='payment.checkout_expire' and payload->>'payment_id'=$1",[first.attempt_id])).rows[0].n,1);
  const paidBeforeDeadline=Math.floor(Date.now()/1000);
  sessions.get(first.attempt_id).status="complete";
  await pool.query("select pg_sleep(greatest(0,extract(epoch from max(expires_at)-clock_timestamp()))+.02) from inspection_quotes where id=any($1::uuid[])",[cases.map(entry=>entry.quote.id)]);
  sessions.get(third.attempt_id).status="complete";
  const lateEvent={id:"evt_reconciled_late_"+randomUUID(),object:"event",type:"checkout.session.completed",livemode:false,
    created:Math.floor(Date.now()/1000),data:{object:{...sessions.get(third.attempt_id),created:paidBeforeDeadline,
      payment_status:"paid",payment_intent:"pi_fixture_"+third.attempt_id}}};
  for(const prototype of new Set([Stripe,CommonJsStripe].map(Client=>Object.getPrototypeOf(new Client("sk_test_fixture").events)))) {
    t.mock.method(prototype,"list",async()=>({data:[lateEvent],has_more:false}));
  }
  const {rows:[provider]}=await pool.query("select enabled,environment from integration_providers where provider_key='stripe'");
  await pool.query("update integration_providers set enabled=false,environment='live' where provider_key='stripe'");
  try {
  const reconcile=await admin.fetch("/staff/finance/stripe/reconcile",{});
  assert.equal(reconcile.reconciled,1);
  assert.equal((await c.fetch(`/orders/${cases[2].draft.id}`)).state,"awaiting_payment");
  assert.equal((await pool.query("select state from payments where id=$1",[first.attempt_id])).rows[0].state,"requires_payment");
  let failed=false;
  for(let attempt=0;attempt<20&&!failed;attempt++)try{await workOnce();}catch{failed=true;}
  assert(failed);assert.equal(sessions.get(second.attempt_id).status,"expired");
  const job=(await pool.query("select id,attempts from outbox_events where type='payment.checkout_expire' and payload->>'payment_id'=$1",[second.attempt_id])).rows[0];
  assert.equal(job.attempts,1);
  assert.equal((await pool.query("select state from payments where id=$1",[second.attempt_id])).rows[0].state,"requires_payment");
  await admin.fetch(`/staff/admin/jobs/${job.id}/retry`,{attempts:job.attempts,reason:"Verify provider expiration after the isolated response loss."});
  for(let attempt=0;attempt<20;attempt++) {
    if((await pool.query("select 1 from outbox_events where id=$1 and processed_at is not null",[job.id])).rowCount)break;
    await workOnce();
  }
  assert.equal((await pool.query("select state from payments where id=$1",[second.attempt_id])).rows[0].state,"canceled");
  assert.equal(await scheduleCheckoutExpirations(),true);
  assert.equal((await pool.query("select count(*)::int n from outbox_events where type='payment.checkout_expire' and payload->>'payment_id'=$1",[abandoned.id])).rows[0].n,1);
  for(let attempt=0;attempt<20;attempt++) {
    if(sessions.get(abandoned.id).status==="expired")break;
    await workOnce();
  }
  const recoveredAbandoned=(await pool.query("select state,provider_ref from payments where id=$1",[abandoned.id])).rows[0];
  assert.deepEqual(recoveredAbandoned,{state:"canceled",provider_ref:sessions.get(abandoned.id).id});
  async function paid(entry:typeof cases[number],paymentId:string,created:number) {
    const session=sessions.get(paymentId),event={id:"evt_deadline_"+randomUUID(),object:"event",type:"checkout.session.completed",livemode:false,created,
      data:{object:{...session,payment_status:"paid",payment_intent:"pi_fixture_"+paymentId}}};
    const payload=JSON.stringify(event),signature=Stripe.webhooks.generateTestHeaderString({payload,secret:"whsec_deadline_fixture"});
    const request=()=>handle(new Request(origin+"/api/v1/webhooks/stripe",{method:"POST",headers:{"stripe-signature":signature},body:payload}),"/webhooks/stripe");
    assert.equal((await request()).status,200);assert.equal((await request()).status,200);
  }
  await paid(cases[0],first.attempt_id,paidBeforeDeadline);
  assert.equal((await c.fetch(`/orders/${cases[0].draft.id}`)).state,"awaiting_samples");
  await paid(cases[2],third.attempt_id,Math.floor(Date.now()/1000));
  assert.equal((await c.fetch(`/orders/${cases[2].draft.id}`)).state,"awaiting_payment");
  assert.equal((await pool.query("select applied_payment_id from charge_items where id=$1",[cases[2].charge])).rows[0].applied_payment_id,null);
  assert.equal((await pool.query("select count(*)::int n from tickets where details->>'payment_id'=$1",[third.attempt_id])).rows[0].n,1);
  const payment=await c.fetch(`/orders/${cases[2].draft.id}/payment`);assert.equal(payment.state,"processing");assert.equal(payment.reconciliation_required,true);
  assert.equal((await replaceOrderQuote(cases[2],409)).error.code,"PAYMENT_PROCESSING");
  const bill=(await c.fetch(`/me/desk?include_items=0&include_activity=0&charge=${cases[2].charge}`)).bills[0];assert.equal(bill.state,"processing");
  await c.fetch(path(cases[1]),body(cases[1]),"POST",409);
  assert.equal((await pool.query("select count(*)::int n from expected_items e join order_lines l on l.id=e.order_line_id where l.order_id=$1",[cases[2].draft.id])).rows[0].n,0);
  } finally {
    await pool.query("update integration_providers set enabled=$1,environment=$2 where provider_key='stripe'",[provider.enabled,provider.environment]);
  }
});

test("expected product lines batch (50 units / 6 SKUs), unconfirmed evidence guard, media isolation, and 50 vs 47 parcel discrepancy",async()=>{
  const {c,terms,registration}=await signCustomer();
  const {c:other}=await signCustomer();
  const receiver=await staffLogin("receiving");
  const {offers}=await historicalTemplateRates(await c.fetch("/catalog"));
  const offer=offers.find((row:{category_slug:string;service:string;rules:{minimum:number;maximum:number}})=>
    row.category_slug==="apparel"&&row.service==="inspection"&&row.rules.minimum<=50&&row.rules.maximum>=50);
  assert(offer,"Expected an online apparel inspection offer supporting 50 units.");

  const rawImg=await sharp({create:{width:120,height:90,channels:3,background:"#1d4ed8"}}).png().toBuffer();
  const form=new FormData();
  form.set("photo",new Blob([new Uint8Array(rawImg)],{type:"image/png"}),"po-1688.png");
  const uploaded=await c.fetch("/me/media",form,"POST",201);
  assert(uploaded.id && uploaded.sha256);

  // This fixture starts after extraction. The Round 5 suite exercises the actual OCR process.
  const {rows:[job]}=await pool.query(`insert into ocr_jobs(org_id,media_id,file_sha256,file_mime,provider_key,state)
    values($1,$2,$3,'image/png','paddle_ocr','needs_review') returning id`,[registration.org_id,uploaded.id,uploaded.sha256]);
  const {rows:[candidate]}=await pool.query(`insert into ocr_candidates(job_id,org_id,item_name)
    values($1,$2,'Extracted fixture') returning id`,[job.id,registration.org_id]);
  const confirmPath=`/me/ocr/jobs/${job.id}/confirm`;
  const confirmation={candidate_ids:[candidate.id],edits:[{candidate_id:candidate.id,patch:{item_name:"Checked fixture",quantity:2}}]};
  await other.fetch(confirmPath,confirmation,"POST",403);
  const confirmed=await c.fetch(confirmPath,confirmation);
  assert.equal(confirmed.confirmed_candidates[0].item_name,"Checked fixture");
  assert.equal(confirmed.confirmed_candidates[0].quantity,2);

  const waybill="SF"+randomUUID().replaceAll("-","").slice(0,10).toUpperCase();
  const unconfirmedDraft=await c.replayHistoricalOrder("/orders",{lines:[{
    category_id:offer.category_id,
    offer_id:offer.offer_id,
    quantity:2,
    attributes:{
      name:"Heavyweight Cotton Hoodie",
      purchase_evidences:[{
        id:"EV-1",
        media_id:uploaded.id,
        file_name:"po-1688.png",
        mime_type:"image/png",
        size_bytes:rawImg.length,
        sha256:uploaded.sha256,
        extraction_status:"needs_confirmation",
        candidates:[{id:"CAND-1",sku_code:"HD-BLK-S",product_name:"Heavyweight Cotton Hoodie",color_declared:"Black",size_label:"S",quantity:2}],
      }],
    },
  }]},"POST",201);
  const blockedQuote=await c.replayHistoricalOrder(`/orders/${unconfirmedDraft.id}/quotes`,{revision:unconfirmedDraft.revision},"POST",422);
  assert.equal(blockedQuote.error.code,"VALIDATION_FAILED");

  const specs=[
    {id:"EL-1",sku_code:"HD-BLK-S",color_declared:"Black",size_label:"S",quantity:9},
    {id:"EL-2",sku_code:"HD-BLK-M",color_declared:"Black",size_label:"M",quantity:9},
    {id:"EL-3",sku_code:"HD-BLK-L",color_declared:"Black",size_label:"L",quantity:8},
    {id:"EL-4",sku_code:"HD-GRY-S",color_declared:"Gray",size_label:"S",quantity:8},
    {id:"EL-5",sku_code:"HD-GRY-M",color_declared:"Gray",size_label:"M",quantity:8},
    {id:"EL-6",sku_code:"HD-GRY-L",color_declared:"Gray",size_label:"L",quantity:8},
  ];
  const expectedLines=specs.map(s=>({
    ...s,
    product_name:"Heavyweight Cotton Hoodie",
    supplier_alias:"Hangzhou Knitwear",
    tracking_no:waybill,
    carrier_code:"SF",
    evidence_ids:[uploaded.id],
  }));
  const items:Record<string,unknown>[]=[];
  let pos=1;
  for(const el of expectedLines) {
    for(let i=0;i<el.quantity;i++) {
      items.push({
        position:pos++,
        expected_line_id:el.id,
        sample_code:`${el.sku_code}-${String(i+1).padStart(2,"0")}`,
        sku_code:el.sku_code,
        name:el.product_name,
        color_declared:el.color_declared,
        size_label:el.size_label,
        supplier_alias:el.supplier_alias,
        tracking_no:waybill,
        declared_tracking_no:waybill,
        carrier_code:"SF",
        attachment_ids:[uploaded.id],
      });
    }
  }
  assert.equal(items.length,50);

  const patched=await c.replayHistoricalOrder(`/orders/${unconfirmedDraft.id}`,{
    revision:unconfirmedDraft.revision,
    lines:[{
      category_id:offer.category_id,
      offer_id:offer.offer_id,
      quantity:50,
      attributes:{
        name:"Heavyweight Cotton Hoodie",
        supplier_alias:"Hangzhou Knitwear",
        tracking_no:waybill,
        attachment_ids:[uploaded.id],
        expected_lines:expectedLines,
        purchase_evidences:[{
          id:"EV-1",
          media_id:uploaded.id,
          file_name:"po-1688.png",
          mime_type:"image/png",
          size_bytes:rawImg.length,
          sha256:uploaded.sha256,
          extraction_status:"confirmed",
          candidates:[],
        }],
        planned_parcels:[{id:"PKG-1",tracking_no:waybill,carrier_code:"SF",supplier_alias:"Hangzhou Knitwear",carton_count:1,contains_all_items:true,allocations:[]}],
        parcel_mode:"single",
      },
      items,
    }],
  },"PATCH");

  // Media isolation for purchase evidence attachments referenced inside order_lines
  assert((await c.fetch(`/media/${uploaded.id}`)).image.length>0);
  await other.fetch(`/media/${uploaded.id}`,undefined,"GET",404);
  assert((await receiver.fetch(`/media/${uploaded.id}`)).image.length>0);

  const quote=await c.replayHistoricalOrder(`/orders/${patched.id}/quotes`,{revision:patched.revision},"POST",201);
  assert.equal(quote.line_snapshot[0].quantity,50);
  const consent={scope_notice:true,samples_not_batch:true,seller_refund_is_mine:true,no_certification:true,restricted_items:true};
  const submitted=await c.replayHistoricalOrder(`/orders/${patched.id}/submit`,{
    revision:patched.revision,
    quote_id:quote.id,
    terms_version_ids:terms.map(t=>t.id),
    acknowledgements:consent,
  });
  const pay=await c.fetch(`/charges/${submitted.charge.charge_item_id}/checkout`,{quote_revision:quote.revision});
  await c.fetch(`/checkout/demo/${pay.attempt_id}`,{});

  const orderView=await c.fetch(`/orders/${patched.id}`);
  assert.equal(orderView.state,"awaiting_samples");
  assert.equal(orderView.expected_lines_summary.expected_lines_count,6);
  assert.equal(orderView.expected_lines_summary.expected_units_total,50);
  assert.equal(orderView.expected_lines_summary.outstanding_units_total,50);
  assert.deepEqual(orderView.unregistered_waybills,[{tracking_no:waybill,item_count:50}]);

  const preArrivalInv=await c.fetch("/me/inventory");
  const awaitingEntry=preArrivalInv.awaiting_arrival_orders.find((row:{id:string})=>row.id===patched.id);
  assert(awaitingEntry,"Paid awaiting_samples order must surface in inventory awaiting_arrival_orders.");
  assert.equal(awaitingEntry.expected_units,50);
  assert.equal(awaitingEntry.arrived_units,0);

  const advice=await c.fetch("/me/parcels",{
    address_id:registration.warehouse_address.id,
    tracking_no:waybill,
    carrier_code:"sf",
    order_ids:[patched.id],
  },"POST",201);
  const pkg=await receiver.fetch("/staff/intake/check-in",{
    tracking_no:waybill,
    advice_id:advice.id,
    carrier_code:"sf",
    outer_media_ids:[await receiver.photo("intake_outer")],
  },"POST",201);
  const unopened=await c.fetch(`/orders/${patched.id}`);
  assert.equal(unopened.expected_lines_summary.confirmed_short_units_total,0);
  assert.equal(unopened.expected_lines_summary.short_units_total,0);
  assert.ok(!(await c.fetch("/actions")).rows.some((row:{kind:string;id:string})=>row.kind==="parcel_discrepancy"&&row.id===advice.id));
  const receiving=(await receiver.fetch("/staff/desk")).locations.find((row:{code:string})=>row.code==="R-01");
  await receiver.fetch(`/staff/packages/${pkg.id}/items`,{
    revision:pkg.revision,
    items:Array.from({length:47},()=>({code:newSampleCode(),location_id:receiving.id})),
  },"POST",201);

  const receivedParcels=(await c.fetch("/me/parcels?tab=received")).rows;
  const parcelRow=receivedParcels.find((row:{id:string})=>row.id===advice.id);
  assert(parcelRow,"Checked-in parcel should appear in received parcels tab.");
  assert.equal(parcelRow.declared_item_count,50);
  assert.equal(parcelRow.logged_item_count,47);
  assert.equal(parcelRow.declared_line_breakdown.length,6);
});

test("expected_lines quantity mismatch returns 422 VALIDATION_FAILED and subcategory reference_match & 3-sample compare offers work",async()=>{
  const {c,terms}=await signCustomer();
  const {offers}=await historicalTemplateRates(await c.fetch("/catalog"));
  const inspOffer=offers.find((row:{sku_code:string})=>row.sku_code==="apparel-sub-tops-inspection-1");
  assert(inspOffer,"Tops inspection offer present");
  const expectedLinesMismatch=[
    {id:"EL-1",sku_code:"TOP-BLK-M",product_name:"Cotton Tee",color_declared:"Black",size_label:"M",quantity:2,supplier_alias:"Supplier A"},
    {id:"EL-2",sku_code:"TOP-WHT-L",product_name:"Cotton Tee",color_declared:"White",size_label:"L",quantity:2,supplier_alias:"Supplier A"},
  ];
  const createMismatch=await c.replayHistoricalOrder("/orders",{
    lines:[{
      category_id:inspOffer.category_id,
      offer_id:inspOffer.offer_id,
      template_version_id:inspOffer.template_version_id,
      quantity:3,
      attributes:{garment_type:"tops",name:"Cotton Tee",expected_lines:expectedLinesMismatch},
    }],
  },"POST",422);
  assert.equal(createMismatch.error.code,"VALIDATION_FAILED");

  const validDraft=await c.replayHistoricalOrder("/orders",{
    lines:[{
      category_id:inspOffer.category_id,
      offer_id:inspOffer.offer_id,
      template_version_id:inspOffer.template_version_id,
      quantity:4,
      attributes:{garment_type:"tops",name:"Cotton Tee",expected_lines:expectedLinesMismatch},
    }],
  },"POST",201);
  const patchMismatch=await c.replayHistoricalOrder(`/orders/${validDraft.id}`,{
    revision:validDraft.revision,
    lines:[{
      category_id:inspOffer.category_id,
      offer_id:inspOffer.offer_id,
      template_version_id:inspOffer.template_version_id,
      quantity:3,
      attributes:{garment_type:"tops",name:"Cotton Tee",expected_lines:expectedLinesMismatch},
    }],
  },"PATCH",422);
  assert.equal(patchMismatch.error.code,"VALIDATION_FAILED");

  const patchReassoc=await c.replayHistoricalOrder(`/orders/${validDraft.id}`,{
    revision:validDraft.revision,
    lines:[{
      category_id:inspOffer.category_id,
      offer_id:inspOffer.offer_id,
      template_version_id:inspOffer.template_version_id,
      quantity:3,
      attributes:{
        garment_type:"tops",
        name:"Cotton Tee",
        purchase_evidences:[{
          id:"EV-STALE-1",
          file_name:"po.png",
          mime_type:"image/png",
          size_bytes:1200,
          sha256:"a".repeat(64),
          extraction_status:"pending_reassociation",
          candidates:[],
        }],
      },
    }],
  },"PATCH",422);
  assert.equal(patchReassoc.error.code,"VALIDATION_FAILED");

  // Subcategory 3-sample compare offer ($79.00) and subcategory reference_match offers ($39.00)
  for(const sku of [
    "apparel-sub-tops-compare-3",
    "apparel-sub-bottoms-compare-3",
    "apparel-sub-sports_bra-compare-3",
    "apparel-sub-tops-reference_match-1",
    "apparel-sub-bottoms-reference_match-1",
    "apparel-sub-sports-bra-reference_match-1",
  ]) {
    const found=offers.find((row:{sku_code:string})=>row.sku_code===sku);
    assert(found,`Catalog should include published offer ${sku}`);
  }
  const cmp3=offers.find((row:{sku_code:string})=>row.sku_code==="apparel-sub-tops-compare-3")!;
  assert.equal(cmp3.rules.package_cents,7900);
  const cmpDraft=await c.replayHistoricalOrder("/orders",{
    lines:[{
      category_id:cmp3.category_id,
      offer_id:cmp3.offer_id,
      template_version_id:cmp3.template_version_id,
      quantity:3,
      attributes:{
        garment_type:"tops",
        name:"3-Supplier Fleece Hoodie Comparison",
        expected_lines:[
          {id:"EL-C1",sku_code:"CMP-A",product_name:"Fleece Hoodie",color_declared:"Black",size_label:"L",quantity:1,supplier_alias:"Supplier A"},
          {id:"EL-C2",sku_code:"CMP-B",product_name:"Fleece Hoodie",color_declared:"Black",size_label:"L",quantity:1,supplier_alias:"Supplier B"},
          {id:"EL-C3",sku_code:"CMP-C",product_name:"Fleece Hoodie",color_declared:"Black",size_label:"L",quantity:1,supplier_alias:"Supplier C"},
        ],
      },
      items:[
        {sample_code:"CMP-A",garment_type:"tops",supplier_alias:"Supplier A"},
        {sample_code:"CMP-B",garment_type:"tops",supplier_alias:"Supplier B"},
        {sample_code:"CMP-C",garment_type:"tops",supplier_alias:"Supplier C"},
      ],
    }],
  },"POST",201);
  const cmpQuote=await c.replayHistoricalOrder(`/orders/${cmpDraft.id}/quotes`,{revision:cmpDraft.revision},"POST",201);
  assert.equal(cmpQuote.amount_cents,7900);
  const refTops=offers.find((row:{sku_code:string})=>row.sku_code==="apparel-sub-tops-reference_match-1")!;
  assert.equal(refTops.rules.package_cents,3900);
  const cmpSub=await c.replayHistoricalOrder(`/orders/${cmpDraft.id}/submit`,{
    revision:cmpDraft.revision,
    quote_id:cmpQuote.id,
    terms_version_ids:terms.map(t=>t.id),
    acknowledgements:{scope_notice:true,samples_not_batch:true,seller_refund_is_mine:true,no_certification:true,restricted_items:true},
  });
  assert.equal(cmpSub.order.state,"awaiting_payment");
});

test("TASK-177: layered health check rejects exhausted outbox jobs and separates manual/test drills from real isolated restore proof",async()=>{
  const admin=await staffLogin("admin");
  const initial=await admin.fetch("/staff/admin/system-health");
  assert.equal(initial.healthy,true);
  assert.equal(initial.overall_status,"operational");
  assert.equal(initial.checks.database.status,"operational");
  assert.equal(initial.checks.migrations.status,"operational");
  assert.equal(initial.checks.immutable_triggers.status,"operational");
  assert.equal(initial.checks.outbox_queue.status,"operational");
  assert.equal(initial.checks.media_storage.status,"degraded");
  assert.equal(initial.checks.backup_restore.status,"unknown");

  const {rows:[exhausted]}=await pool.query<{id:string}>(
    `insert into outbox_events(type,payload,attempts,last_error,next_attempt_at)
     values('ticket.reply','{"ticket_id":"00000000-0000-4000-8000-000000000001"}'::jsonb,5,'PERMANENT_TEST_FAILURE',now())
     returning id`
  );
  try {
    const degraded=await admin.fetch("/staff/admin/system-health");
    assert.equal(degraded.healthy,false,"Exhausted outbox jobs must fail healthy flag even when 5 triggers exist");
    assert.equal(degraded.overall_status,"degraded");
    assert.equal(degraded.checks.outbox_queue.status,"degraded");
    assert.equal(degraded.checks.outbox_queue.exhausted_count>=1,true);
  } finally {
    await pool.query("delete from outbox_events where id=$1",[exhausted.id]);
  }

  await admin.fetch("/staff/admin/recovery-runs",{
    backup_reference:"same-db-bad",
    manifest_sha256:"a".repeat(64),
    dump_sha256:"b".repeat(64),
    environment_fingerprint:databaseName,
  },"POST",409);

  const realDrill=await admin.fetch("/staff/admin/recovery-runs",{
    environment:"isolated-pg-restore",
    backup_reference:"pgdump-task177-verified",
    rpo_seconds:0,
    rto_seconds:2,
    manifest_sha256:"c".repeat(64),
    dump_sha256:"d".repeat(64),
    environment_fingerprint:`${databaseName}-restore-isolated`,
    restore_command_ref:"npm run ops:backup-verify",
    notes:"Verified pg_dump/pg_restore manifest parity",
  },"POST",201);
  assert.equal(realDrill.reconciliation.evidence_mode,"isolated_test_drill");
  assert.equal(realDrill.reconciliation.payment_handover_reconciliation.reconciled,false);
  assert.equal(realDrill.reconciliation.production_verified,false,"Real restore proof must still withhold production_verified when payments lack provider_ref");

  const afterBlockedReal=await admin.fetch("/staff/admin/system-health");
  assert.equal(afterBlockedReal.checks.backup_restore.status,"unknown");

  const prevNodeEnv=process.env.NODE_ENV;
  const prevDemo=process.env.QCW_DEMO;
  try {
    process.env.NODE_ENV="production";
    process.env.QCW_DEMO="0";
    const manualProdDrill=await admin.fetch("/staff/admin/recovery-runs",{
      environment:"manual-prod-note",
      backup_reference:"manual-operator-entry",
      rpo_seconds:0,
      rto_seconds:5,
      suppressed_emails:["blocked-side-effect@example.com"],
    },"POST",201);
    assert.equal(manualProdDrill.reconciliation.evidence_mode,"manual_registration_unverified");
    assert.equal(manualProdDrill.reconciliation.verified,false);
    assert.equal(manualProdDrill.reconciliation.production_verified,false);
    assert.equal(manualProdDrill.reconciliation.production_side_effect_blocked,true);
  } finally {
    if(prevNodeEnv===undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV=prevNodeEnv;
    if(prevDemo===undefined) delete process.env.QCW_DEMO;
    else process.env.QCW_DEMO=prevDemo;
  }
});

test("TASK-180A live DB: last-Owner protection, Owner bootstrap lock, T42 SQL idempotency & LIF-004 denial",async()=>{
  const admin=await staffLogin("admin");
  const {rows:owners}=await pool.query<{id:string}>(
    "select u.id from staff_roles sr join users u on u.id=sr.user_id where sr.role='super_admin' and u.status='active' order by u.created_at",
  );
  assert(owners.length>=1,"Expected at least one active super_admin");
  const extraOwners=owners.slice(1).map(r=>r.id);
  try {
    if(extraOwners.length) {
      await pool.query("update users set status='disabled' where id=any($1::uuid[])",[extraOwners]);
    }
    const soleOwnerId=owners[0]!.id;
    const blockedDisable=await admin.fetch(`/staff/users/${soleOwnerId}/status`,{
      status:"disabled",
      reason:"Attempt disabling last active super_admin",
    },"POST",409);
    assert.equal(blockedDisable.error.code,"LAST_OWNER_PROTECTED");

    const blockedRestrict=await admin.fetch(`/staff/users/${soleOwnerId}/status`,{
      status:"restricted",
      reason:"Attempt restricting last active super_admin",
    },"POST",409);
    assert.equal(blockedRestrict.error.code,"LAST_OWNER_PROTECTED");

    const receiver=await staffLogin("receiving");
    await receiver.fetch(`/staff/users/${soleOwnerId}/roles`,{
      roles:["receiver"],
      reason:"Privilege escalation attempt",
    },"POST",403);
    assert.equal(canOpenStaffPage("/admin/users",resolvePortalRoute("/admin/users")!,["template_admin"]),false);

    const token="bootstrap-secret-token-at-least-24-chars";
    await assert.rejects(
      authorizeOwnerBootstrap(pool,token,token),
      (err:unknown)=>err instanceof Error && "code" in err && (err as {code:string}).code==="OWNER_BOOTSTRAP_CLOSED",
    );

    const idemKey=randomUUID();
    const first=await transaction(db=>assertIdempotencyContract(db,soleOwnerId,"POST","/orders",idemKey,{qty:2},async()=>({ok:true,seq:1})));
    const replay=await transaction(db=>assertIdempotencyContract(db,soleOwnerId,"POST","/orders",idemKey,{qty:2},async()=>({ok:true,seq:999})));
    assert.deepEqual(replay,first);
    await assert.rejects(
      transaction(db=>assertIdempotencyContract(db,soleOwnerId,"POST","/orders",idemKey,{qty:3},async()=>({ok:true}))),
      (err:unknown)=>err instanceof Error && "code" in err && (err as {code:string}).code==="IDEMPOTENCY_CONFLICT",
    );
  } finally {
    if(extraOwners.length) {
      await pool.query("update users set status='active' where id=any($1::uuid[])",[extraOwners]);
    }
  }
});

test("fresh writes to retired order endpoints are denied even when a historical draft exists", async () => {
  const {c,terms}=await signCustomer();
  const admin=await staffLogin("admin");
  const template=(await c.fetch("/catalog")).offers.find((o:{sku_code:string})=>o.sku_code==="apparel-inspection-1");
  const lines=[{offer_id:template.offer_id,category_id:template.category_id,quantity:1}];
  const draft=await c.replayHistoricalOrder("/orders",{lines},"POST",201);
  const path="/orders/"+draft.id;
  const original=await c.fetch(path);
  const revision=draft.revision,terms_version_ids=terms.map(t=>t.id);
  await c.fetch("/orders",{lines},"POST",410);
  await c.fetch(path,{revision,lines},"PATCH",410);
  await c.fetch(path+"/quotes",{revision},"POST",410);
  await c.fetch(path+"/manual-quote-request",{revision,reason:"New inquiry"},"POST",410);
  await admin.fetch("/staff"+path+"/quotes",{revision,terms_version_ids,reason:"Archived request",
    expires_at:new Date(Date.now()+60000).toISOString(),lines:[{order_line_id:original.lines[0].id,amount_cents:10,business_days:1}]},"POST",410);
  await c.fetch(path+"/submit",{revision,quote_id:randomUUID(),terms_version_ids,
    acknowledgements:{scope_notice:true,samples_not_batch:true,seller_refund_is_mine:true,no_certification:true,restricted_items:true}},"POST",410);
  assert.deepEqual(await c.fetch(path),original);
});

test("all active core operations, historical replays and retired denials have validated responses",assertCoreCoverage);
