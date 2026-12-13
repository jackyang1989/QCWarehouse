import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { Collaboration } from "../../app/support-actions";
import { LocaleContext } from "../../app/locale-context";

type Client={fetch:(path:string,body?:unknown,method?:string,expected?:number,key?:ReturnType<typeof randomUUID>)=>
  Promise<{body:Record<string,any>}>};
type Inputs={
  ticketNo:string;intent:string;otherIntent:string;support:Client;supervisor:Client;customer:Client;
  handed?:number;removed?:number;outside?:Client;
};

// Called from W66 after the REAL isolated settlement and cancellation. The
// other settled payment is still active on the first (partially handed) run.
export async function assertPickupFinanceReview({
  ticketNo,intent,otherIntent,support,supervisor,customer,handed=1,removed=1,outside,
}:Inputs) {
  const {pool}=await import("../../packages/db");
  const ticket=(await pool.query(`SELECT id,org_id,details FROM tickets
     WHERE public_no=$1 AND category='payment_refund'`,[ticketNo])).rows[0]!;
  assert(ticket);
  const root="/staff/support/tickets",path=root+"/"+ticket.id;
  const api=path+"/collaborations";
  const payments=(await pool.query(`SELECT p.id,p.amount_cents,s.statement_no
     FROM billing_payment_intents p JOIN billing_statements s ON s.id=p.statement_id AND s.org_id=p.org_id
     WHERE p.id=ANY($1::uuid[]) AND p.org_id=$2 AND p.confirmed_by_server AND p.state='succeeded'`,
    [[intent,otherIntent],ticket.org_id])).rows;
  assert.equal(payments.length,2,"Use two different settled intents for the same customer");
  const own=payments.find(row=>row.id===intent)!;
  const other=payments.find(row=>row.id===otherIntent)!;
  const before=async()=> (await pool.query(`SELECT
    (SELECT count(*) FROM billing_refunds WHERE payment_intent_id=ANY($1::uuid[])) refunds,
    (SELECT count(*) FROM billing_statements WHERE org_id=$2) bills,
    (SELECT count(*) FROM billing_payment_allocations WHERE payment_intent_id=ANY($1::uuid[])) allocations,
    (SELECT count(*) FROM billing_refund_allocations WHERE org_id=$2) refund_lines,
    (SELECT details FROM tickets WHERE id=$3) evidence`,[[intent,otherIntent],ticket.org_id,ticket.id])).rows[0];
  const snapshot=await before();
  await customer.fetch(path,undefined,"GET",403);
  if (outside) await outside.fetch(path,undefined,"GET",404);
  const narrow=(await support.fetch(path)).body;
  const finance=(await supervisor.fetch(path)).body;
  for (const data of [narrow,finance]) {
    const facts=data.pickup_cancellation_review;
    assert.equal(facts.verified,true);
    assert.equal(facts.removed_count,removed);
    assert.equal(facts.handed_count,handed);
    assert.equal(facts.handed_shipments,ticket.details.handed_shipment_ids.length);
    assert.equal(facts.reason,ticket.details.reason);
    assert.deepEqual(data.eligible_refunds,[]);
    assert.equal(data.customer_360,null);
    assert.equal(data.linked_payment_id,null);
    const output=JSON.stringify(data);
    for (const excluded of [otherIntent,other.statement_no,...ticket.details.removed_item_ids,
       ...ticket.details.handed_shipment_ids,...ticket.details.allocations.flatMap((r:Record<string,string>)=>
         [r.merchant_instance_id,r.legal_entity_id,r.allocation_id])]) assert(!output.includes(excluded));
  }
  assert(!("finance" in narrow.pickup_cancellation_review));
  assert(!JSON.stringify(narrow).includes(intent));
  assert(!JSON.stringify(narrow).includes(own.statement_no));
  const charges:Record<string,any>[]=finance.pickup_cancellation_review.finance.charges;
  const allocations:Record<string,any>[]=ticket.details.allocations;
  assert.equal(charges.length,allocations.length);
  assert.equal(charges.reduce((n,c)=>n+c.allocated_cents,0),allocations.reduce((n,a)=>n+a.allocated_cents,0));
  for (const c of charges) {
    assert.equal(c.statement_no,own.statement_no);
    assert.equal(c.payment_intent_id,intent);
    assert.equal(c.reserved_cents,0);
    assert.equal(c.refunded_cents,0);
    assert(!("available_cents" in c));
  }
  for (const locale of ["en-US","zh-CN"] as const) {
    const html=(data:Record<string,any>,roles:string[])=>renderToStaticMarkup(
      createElement(LocaleContext.Provider,{value:{locale,saving:false,switchLocale:async()=>{}}},
        createElement(Collaboration,{data,actor:{roles},canWork:true,refresh:()=>{},
          l:(cn,en)=>locale==="zh-CN"?cn:en})));
    const shown=html(finance,["super_admin"]),masked=html(narrow,["support"]);
    for (const screen of [shown,masked]) {
      assert.match(screen,/finance_check/);
      assert.doesNotMatch(screen,/refund_request|scope_supplement_quote|name="amount"|name="intent"/);
      assert.match(screen,locale==="en-US"?/Request finance check/:/提交财务核实/);
      if (handed) assert.match(screen,locale==="en-US"?/already collected/:/已交接的商品/);
    }
    assert(!masked.includes(own.statement_no)&&!masked.includes(intent));
    assert(shown.includes(own.statement_no)&&shown.includes(intent));
  }

  const refund=(id:string,amount:number)=>({collab_type:"refund_request",title:"Review pickup charge",
    instructions:"Require an independent decision on the original allocation.",payment_intent_id:id,refund_amount_cents:amount});
  for (const body of [refund(intent,1),refund(intent,own.amount_cents),refund(otherIntent,other.amount_cents),
    {collab_type:"scope_supplement_quote",title:"Rebill",instructions:"Invalid collection charge.",supplement_amount_cents:1}]) {
    assert.equal((await supervisor.fetch(api,body,"POST",409)).body.error.code,"PICKUP_FINANCE_REVIEW_REQUIRED");
  }

  // A normal case remains normal. It cannot be used to evade the review by
  // passing the protected intent directly instead of using the picker.
  const ordinary=(await supervisor.fetch(root,{org_id:ticket.org_id,category:"payment_refund",
    taxonomy_code:"billing_refund",subject:"Separate billing inquiry",body:"Check ordinary invoice history.",
    send_initial_public_reply:false},"POST",201)).body;
  const ordinaryPath=root+"/"+ordinary.id;
  const unrelated=(await supervisor.fetch(ordinaryPath)).body;
  assert(!("pickup_cancellation_review" in unrelated));
  const options=unrelated.eligible_refunds.map((p:Record<string,any>)=>p.id);
  assert(!options.includes(intent));
  if (handed) assert(options.includes(otherIntent),"Do not suppress an unrelated ordinary payment.");
  assert.equal((await supervisor.fetch(ordinaryPath+"/collaborations",refund(intent,1),"POST",409)).body.error.code,
    "PICKUP_FINANCE_REVIEW_REQUIRED");

  // A copy of the mutable ticket details is not a second cancellation audit.
  const copy=(await pool.query(`INSERT INTO tickets(id,public_no,org_id,subject,details,category)
    SELECT $2,$3,org_id,subject,details,category FROM tickets WHERE id=$1 RETURNING id`,
    [ticket.id,randomUUID(),"PAY-"+randomUUID().replaceAll("-","").slice(0,12).toUpperCase()])).rows[0];
  const unverified=(await supervisor.fetch(root+"/"+copy.id)).body;
  assert.deepEqual(unverified.pickup_cancellation_review,{verified:false});
  assert.deepEqual(unverified.eligible_refunds,[]);
  assert(!JSON.stringify(unverified).includes(intent));
  await supervisor.fetch(root+"/"+copy.id+"/collaborations",refund(otherIntent,1),"POST",409);

  const check={collab_type:"finance_check",assigned_role:"finance",due_at:new Date(Date.now()+3600000).toISOString(),
    title:"Verify cancelled pickup charges",instructions:"Check the original scope and unpacked cartons before deciding."};
  await supervisor.fetch(api,{...check,assigned_role:"support"},"POST",422);
  await supervisor.fetch(api,{...check,due_at:new Date(0).toISOString()},"POST",422);
  await supervisor.fetch(api,{...check,payment_intent_id:intent,refund_amount_cents:1},"POST",422);
  const key=randomUUID();
  const first=(await supervisor.fetch(api,check,"POST",201,key)).body;
  assert.deepEqual((await supervisor.fetch(api,check,"POST",201,key)).body,first);
  assert.equal(first.status,"open");
  assert.equal(first.assigned_role,"finance");
  assert.equal(first.linked_entity_id,null);
  assert.equal((await supervisor.fetch(api,check,"POST",409)).body.error.code,"PICKUP_FINANCE_REVIEW_PENDING");
  const reread=(await supervisor.fetch(path)).body;
  assert.equal(reread.state,"waiting_internal");
  assert.equal(reread.collaborations.filter((row:Record<string,any>)=>row.collab_type==="finance_check").length,1);
  assert.equal(reread.collaborations.filter((row:Record<string,any>)=>row.collab_type==="refund_request").length,0);
  assert.deepEqual(await before(),snapshot,"A finance check must not reserve or move money or rewrite cancellation evidence.");
}
