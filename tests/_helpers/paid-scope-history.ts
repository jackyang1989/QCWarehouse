import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { pool, transaction } from "../../packages/db";
import { assertOriginalPaidScopeValid } from "../../packages/core/paid-scope-recovery";
import { reportPhoto } from "./report-photo";

type Client = {
  fetch(path:string,body?:unknown,method?:string,expected?:number,key?:string):Promise<{body:any}>;
  loginWithMfa(email:string,fresh?:boolean): Promise<any>;
};
type Fixture = {
  newClient: () => Client;
  customerB: {email:string;orgId:string;userId:string};
  tShirtId: string;
  admin: Client; reviewer: Client;
  insertWarehouseItem(org:string,receiver:string,code:string):Promise<string>;
};

// Historical snapshots are modelled *only while the synthetic quote is unpaid*.
// Payment, allocations, identification, sampling, work, recovery and report go through real handlers.
export async function exercisePaidScopeHistory({newClient,customerB,tShirtId,admin,reviewer,insertWarehouseItem}:Fixture) {
  const customer = newClient(), warehouse = newClient(), inspector = newClient(), stale = newClient();
  await customer.loginWithMfa(customerB.email);
  await warehouse.loginWithMfa("receiving@qcw.test");
  await inspector.loginWithMfa("inspector@qcw.test");
  await stale.loginWithMfa("admin@qcw.test",false);
  const {body:catalog} = await customer.fetch("/me/commerce/catalog");
  const shirt = catalog.product_types.find((p:any) => p.id===tShirtId);
  const selection = {mode:"specified",template_version_id:shirt.measurement_template_version_id,
    point_ids:shirt.measurement_point_options.slice(-3).map((p:any)=>p.point_id)};
  const operator = (await pool.query("SELECT user_id FROM user_emails WHERE normalized_email='inspector@qcw.test'")).rows[0];

  async function historical(kind:"complete"|"partial"|"absent"|"conflict",siblings=false) {
    const quantity=siblings?2:1;
    const {body:{cart}}=await customer.fetch("/me/commerce/carts",{},"POST",201);
    const {body:{service_group:group}}=await customer.fetch(`/me/commerce/carts/${cart.id}/service-groups`,{
      service_type:"inspection",catalog_product_type_id:tShirtId,preset:"custom",
      expected_inbound_qty:quantity,purchased_base_inspection_qty:quantity,
      module_coverages:[{module_code:"M02",coverage_qty:quantity,overlap_mode:"allow_overlap",
        pricing_snapshot:{option_code:"points_3",measurement_selection:selection}}],
    },"POST",201);
    const {body:payment}=await customer.fetch(`/cart/${cart.id}/pay`,{channel:"stripe",confirm_price_change:true,
      acknowledgements:{terms_accepted:true,scope_limitations_accepted:true,storage_policy_accepted:true,no_aql_certification_accepted:true}});
    const orderId = payment.order_id;
    const scope = payment.commercial_snapshot.groups[0].measurement_execution;
    assert.deepEqual(scope.points.map((p:any)=>p.point_id),selection.point_ids);
    const line = (await pool.query(`SELECT l.id FROM order_lines l JOIN orders o ON o.id=l.order_id
      WHERE l.order_id=$1 AND o.paid_at IS NULL AND l.attributes->>'service_group_id'=$2`,[orderId,group.id])).rows[0];
    assert.ok(line);
    if (kind !== "complete") {
      assert.equal((await pool.query(`UPDATE order_lines AS l SET attributes=attributes-'measurement_execution'
        FROM orders o WHERE o.id=l.order_id AND o.paid_at IS NULL AND l.id=$1`,[line.id])).rowCount,1);
      const fragment = kind==="conflict" ? {...scope,points:[{...scope.points[0],unit:"inch"}]} :
        kind==="partial" ? {...scope,points:scope.points.slice(0,1)} : null;
      assert.equal((await pool.query(`UPDATE orders SET commercial_snapshot=jsonb_set(commercial_snapshot,
        '{groups,0,measurement_execution}',$2::jsonb) WHERE id=$1 AND paid_at IS NULL`,[orderId,JSON.stringify(fragment)])).rowCount,1);
      if (kind==="absent") await pool.query(`UPDATE commerce_carts c SET frozen_quote_snapshot=frozen_quote_snapshot #- '{groups,0,measurement_execution}'
        WHERE c.id=$1 AND EXISTS(SELECT 1 FROM orders o WHERE o.id=$2 AND o.paid_at IS NULL)`,[cart.id,orderId]);
    }
    await customer.fetch(`/checkout/demo/${payment.attempt_id}`,{});
    const financial = async () => (await pool.query(`SELECT o.paid_at,o.price_cents,o.commercial_snapshot,o.submission_snapshot,l.attributes,
       p.amount_cents,p.id payment_id,pa.id allocation_id,pa.allocated_cents,ci.snapshot,c.frozen_quote_snapshot
      FROM orders o JOIN order_lines l ON l.order_id=o.id JOIN commerce_carts c ON c.id=o.commerce_cart_id
      JOIN payment_allocations pa ON pa.order_id=o.id AND pa.service_group_id=$2
      JOIN payments p ON p.id=pa.payment_id JOIN charge_items ci ON ci.id=p.charge_item_id WHERE o.id=$1`,[orderId,group.id])).rows[0];
    const original = await financial();
    assert.ok(original.paid_at && original.payment_id && original.allocation_id);
    assert.equal(original.amount_cents,payment.commercial_snapshot.total_cents);
    const item = await insertWarehouseItem(customerB.orgId,customerB.userId,"S-"+randomUUID().slice(0,6).toUpperCase());
    const parcel = (await pool.query("SELECT p.* FROM packages p JOIN warehouse_items w ON w.package_id=p.id WHERE w.id=$1",[item])).rows[0];
    const items=[item];
    if(siblings) {
      const {rows:[wh]}=await pool.query(`INSERT INTO warehouses(warehouse_code,name_zh,name_en,status,allow_fulfillment)
        VALUES($1,'同仓补证','Review origin','active',true) RETURNING id`,["S"+randomUUID().slice(0,6).toUpperCase()]);
      await pool.query("UPDATE packages SET warehouse_id=$1,received_quantity=2 WHERE id=$2",[wh.id,parcel.id]);
      const {rows:[other]}=await pool.query(`INSERT INTO warehouse_items(id,org_id,package_id,intake_batch_id,code,
          identity_state,condition_state,custody_state,received_at)
        SELECT gen_random_uuid(),org_id,package_id,intake_batch_id,$2,'identified','good','stored',now()
        FROM warehouse_items WHERE id=$1 RETURNING id`,[item,"S-"+randomUUID().slice(0,6).toUpperCase()]);
      items.push(other.id);
    }
    await warehouse.fetch(`/staff/packages/${parcel.id}/identify`,{
      revision:parcel.revision,mode:"same_scope_batch",item_ids:items,order_line_id:line.id,auto_create_print_job:false,require_label_readback:false,
    });
    const {body:{plan}}=await warehouse.fetch("/staff/sampling-plans/lock",{
      order_id:orderId,order_line_id:line.id,selection_method:"designated_samples",designated_item_ids:items,allow_partial_batch:true,
    },"POST",201);
    const {body:compiled}=await warehouse.fetch(`/staff/sampling-plans/${plan.id}/compile`,{});
    const taskId = compiled.tasks[0].id;
    const taskPath = "/staff/inspection-tasks/"+taskId;
    const path = taskPath+"/paid-scope-recovery";
    const state = async (user:Client) => (await user.fetch(path)).body.items[0];
    const payload = (action:string,s:any) => ({action,module_code:"M02",note:"Verified against accepted quote and original allocation.",
      expected_hash:s.expected_hash,previous_id:s.previous_id});
    return {original,financial,item,line,path,taskPath,taskId,state,payload,orderId,scope,tasks:compiled.tasks};
  }

  async function assertQueueScope(id:string, blocked:boolean, claim:boolean) {
    for (const path of ["/staff/desk","/staff/queue"]) {
      const queue=(await inspector.fetch(path)).body.tasks;
      const row=queue.find((t:any)=>t.id===id);
      assert.ok(row);
      assert.equal(row.paid_scope_blocked,blocked);
      assert.ok(!("paid_video_compilation_pending" in row));
      assert.equal(row.can_claim,claim);
      if (blocked) {
        assert.equal(row.blocked,true);
        assert.equal(row.can_resume,false);
      }
      for (const key of ["evidence","evidence_hash","commercial_snapshot","line_attributes","attributes","paid_scope_proofs"]) {
        assert.ok(!(key in row),key+" is private");
      }
    }
    const detail=(await inspector.fetch("/staff/inspection-tasks/"+id)).body;
    assert.equal(detail.paid_scope_blocked,blocked);
    assert.ok(!("paid_video_compilation_pending" in detail));
    assert.equal(detail.can_claim,claim);
  }

  const valid = await historical("complete");
  await assertQueueScope(valid.taskId,false,true);
  assert.equal(await valid.state(warehouse),undefined);
  const intact = (await inspector.fetch(valid.taskPath)).body;
  await inspector.fetch(valid.taskPath+"/start",{revision:intact.revision});
  assert.deepEqual(valid.original,await valid.financial());

  const {original,financial,item,line,path,taskPath,taskId,state,payload,orderId,scope} = await historical("partial");
  await assertQueueScope(taskId,true,false);
  const before = (await inspector.fetch(taskPath)).body;
  assert.deepEqual(before.line_attributes.paid_scope_blocked,["M02"]);
  assert.equal((await inspector.fetch(taskPath+"/start",{revision:before.revision},"POST",409)).body.error.code,"PAID_SCOPE_EVIDENCE_REQUIRED");
  await customer.fetch(path,undefined,"GET",403);
  await inspector.fetch(path,undefined,"GET",403);
  const available = await state(warehouse);
  assert.equal(available.status,"recoverable");
  assert.deepEqual(available.evidence.scope,scope);
  const proposal = payload("propose",available);
  await warehouse.fetch(path,{...proposal,scope},"POST",422);
  await warehouse.fetch(path,{...proposal,module_code:"M10"},"POST",409);
  await warehouse.fetch(path,{...proposal,expected_hash:"a".repeat(64)},"POST",409);
  assert.equal((await stale.fetch(path,proposal,"POST",403)).body.error.code,"STAFF_REAUTH_REQUIRED");
  const key = randomUUID();
  const posted = await warehouse.fetch(path,proposal,"POST",201,key);
  assert.equal((await warehouse.fetch(path,proposal,"POST",201,key)).body.id,posted.body.id);
  await warehouse.fetch(path,proposal,"POST",409);
  const open = await state(warehouse);
  await assertQueueScope(taskId,true,false);
  assert.equal((await warehouse.fetch(path,payload("approve",open),"POST",409)).body.error.code,"PAID_SCOPE_REVIEW_CONFLICT");
  await warehouse.fetch(path,payload("withdraw",open),"POST",201);
  await reviewer.fetch(path,payload("approve",open),"POST",409);
  await admin.fetch(path,payload("propose",await state(admin)),"POST",201);
  const second = await state(admin);
  await admin.fetch(path,payload("approve",second),"POST",409);
  await reviewer.fetch(path,payload("reject",second),"POST",201);
  await warehouse.fetch(path,payload("propose",await state(warehouse)),"POST",201);
  const pending = await state(reviewer);
  await reviewer.fetch(path,{...payload("approve",pending),expected_hash:"b".repeat(64)},"POST",409);
  await reviewer.fetch(path,payload("approve",pending),"POST",201);
  await reviewer.fetch(path,payload("approve",pending),"POST",409);
  const approved = await state(reviewer);
  assert.equal(approved.status,"approved");
  await assertQueueScope(taskId,false,true);
  assert.deepEqual(approved.history.map((h:any)=>h.action),["approve","propose","reject","propose","withdraw","propose"]);
  await assert.rejects(pool.query("UPDATE paid_scope_recovery_events SET note='override' WHERE id=$1",[approved.previous_id]));
  await assert.rejects(pool.query("DELETE FROM paid_scope_recovery_events WHERE id=$1",[approved.previous_id]));
  const task = (await inspector.fetch(taskPath)).body;
  assert.deepEqual(task.line_attributes.measurement_execution,scope);
  assert.deepEqual(task.content.checks.filter((c:any)=>c.unit==="cm").map((c:any)=>c.key),selection.point_ids);
  const {body:start}=await inspector.fetch(taskPath+"/start",{revision:task.revision});
  const photo = async (component:string,shot?:string) => {
    const id=randomUUID(),key="scope-recovery-test/"+id+".jpg",fixture=await reportPhoto(id);
    await pool.query("INSERT INTO private_files(key,data,mime) VALUES($1,$2,'image/jpeg')",[key,fixture.bytes]);
    await pool.query(`INSERT INTO media_assets(id,org_id,order_id,item_id,task_id,kind,object_key,mime,size_bytes,sha256,status,uploaded_by,component,shot_code)
      VALUES($1,$2,$3,$4,$5,'shot',$6,'image/jpeg',$7,$8,'ready',$9,$10,$11)`,
    [id,customerB.orgId,orderId,item,taskId,key,fixture.bytes.length,fixture.digest,operator.user_id,component,shot ?? null]);
    return id;
  };
  for (const shot of task.content.shots) if (shot.required) await photo(shot.component ?? "main",shot.code);
  const results = [];
  for (const check of task.content.checks) {
    const component=check.component ?? "main",attempts=check.type==="number" ? task.content.measurement_policy?.attempts ?? 1 : 1;
    for (let attempt=1;attempt<=attempts;attempt++) results.push({
      component,attempt,item_key:check.key,status:"RECORDED",method:check.method,is_final:attempt===attempts,
      typed_value:check.type==="number"?41:check.type==="boolean"?true:"Fixture observation",
      ...(check.unit?{unit:check.unit}:{}),...(check.evidence&&attempt===1?{evidence_ids:[await photo(component)]}:{}),
    });
  }
  const {body:saved}=await inspector.fetch(taskPath+"/autosave",{revision:start.revision,client_seq:1,results});
  await inspector.fetch(taskPath+"/submit",{revision:saved.task.revision});
  const freeze = {order_line_id:line.id,report_kind:"product_inspection"};
  const {body:{fact_version:fact}}=await inspector.fetch("/staff/reports/business/freeze",freeze,"POST",201);
  assert.deepEqual(fact.facts.tasks[0].measurement_scope.point_ids,selection.point_ids);
  assert.ok(fact.fact_hash);
  const canRelease = () => transaction(db=>assertOriginalPaidScopeValid(db,orderId,{order_line_id:line.id,fact_version_id:fact.id}));
  await canRelease();
  await reviewer.fetch(path,payload("revoke",approved),"POST",201);
  await assertQueueScope(taskId,true,false);
  await assert.rejects(canRelease(),{code:"PAID_SCOPE_EVIDENCE_REQUIRED"});
  assert.deepEqual((await inspector.fetch(taskPath)).body.line_attributes.paid_scope_blocked,["M02"]);
  await inspector.fetch("/staff/reports/business/freeze",freeze,"POST",422);
  assert.equal((await pool.query("SELECT fact_hash FROM report_fact_versions WHERE id=$1",[fact.id])).rows[0].fact_hash,fact.fact_hash);
  await warehouse.fetch(path,payload("propose",await state(warehouse)),"POST",201);
  await reviewer.fetch(path,payload("approve",await state(reviewer)),"POST",201);
  await assert.rejects(canRelease(),{code:"PAID_SCOPE_EVIDENCE_REQUIRED"},"a new approval cannot revive a revoked candidate");
  const {body:{fact_version:newFact}}=await inspector.fetch("/staff/reports/business/freeze",freeze,"POST",201);
  assert.notEqual(newFact.id,fact.id);
  await transaction(db=>assertOriginalPaidScopeValid(db,orderId,{order_line_id:line.id,fact_version_id:newFact.id}));
  assert.deepEqual(original,await financial());

  for (const kind of ["absent","conflict"] as const) {
    const record = await historical(kind);
    const unverified = await record.state(warehouse);
    await assertQueueScope(record.taskId,true,false);
    assert.equal(unverified.status,"unverified");
    await reviewer.fetch(record.path,payload("approve",pending),"POST",409);
    await warehouse.fetch(record.path,record.payload("propose",unverified),"POST",409);
    await warehouse.fetch(record.path,record.payload("escalate",unverified),"POST",201);
    await warehouse.fetch(record.path,record.payload("escalate",unverified),"POST",409);
    const escalated = await record.state(reviewer);
    assert.ok(escalated.history[0].ticket_no);
    const cases = await pool.query(`SELECT e.status,t.state FROM inspection_task_exceptions e JOIN tickets t ON t.id=e.ticket_id
      WHERE e.task_id=$1 AND t.order_id=$2 AND t.org_id=$3 AND e.exception_type='uninspectable'`,[record.taskId,record.orderId,customerB.orgId]);
    assert.deepEqual(cases.rows,[{status:"escalated",state:"waiting_internal"}]);
    assert.deepEqual(record.original,await record.financial());
  }

  // Two purchased samples share a line-level approval but only its actual
  // originating task can be used to decide, revoke or withdraw that approval.
  const pair=await historical("partial",true);
  const sibling=pair.tasks.find((t:any)=>t.id!==pair.taskId);
  assert.ok(sibling && sibling.warehouse_id && sibling.compiled_modules.includes("M02"));
  const pathB=`/staff/inspection-tasks/${sibling.id}/paid-scope-recovery`;
  const {rows:[work]}=await pool.query("SELECT * FROM dispatch_work_items WHERE inspection_task_id=$1",[sibling.id]);
  assert.ok(work?.required_skill_code);
  await reviewer.fetch("/staff/inspector-skills",{
    user_id:operator.user_id,skill_code:work.required_skill_code,status:"active",
  },"PUT");
  const leasePath=`/staff/dispatch/work-items/${work.id}/leases`;
  const readWork=async()=>(await pool.query(`SELECT w.dispatch_status,w.current_assignee_id,t.assignee_id,
      (SELECT count(*)::int FROM task_execution_leases l WHERE l.work_item_id=w.id) leases
    FROM dispatch_work_items w JOIN inspection_tasks t ON t.id=w.inspection_task_id WHERE w.id=$1`,[work.id])).rows[0];
  await warehouse.fetch(pair.path,pair.payload("propose",await pair.state(warehouse)),"POST",201);
  const onSibling=(await reviewer.fetch(pathB)).body.items[0];
  assert.equal(onSibling.status,"pending");
  assert.equal(onSibling.source_task_id,pair.taskId);
  assert.equal(onSibling.allowed.approve,false);
  assert.equal((await reviewer.fetch(pathB,pair.payload("approve",onSibling),"POST",409)).body.error.code,
    "PAID_SCOPE_REVIEW_CONFLICT");
  assert.equal((await inspector.fetch(leasePath,{duration_minutes:120},"POST",409)).body.error.code,
    "PAID_SCOPE_EVIDENCE_REQUIRED");
  assert.deepEqual(await readWork(),{dispatch_status:"queued",current_assignee_id:null,assignee_id:null,leases:0});
  const source=await pair.state(reviewer);
  assert.equal(source.source_task_id,undefined);
  await reviewer.fetch(pair.path,pair.payload("approve",source),"POST",201);
  const accepted=(await reviewer.fetch(pathB)).body.items[0];
  assert.equal(accepted.source_task_id,pair.taskId);
  assert.equal(accepted.allowed.revoke,false);
  await reviewer.fetch(pathB,pair.payload("revoke",accepted),"POST",409);
  const {body:lease}=await inspector.fetch(leasePath,{duration_minutes:120},"POST",201);
  const evidence={work_item_id:work.id,lease_token:lease.lease_token,execution_generation:lease.execution_generation,
    evidence_sha256:"d".repeat(64),item_key:selection.point_ids[0],component:"main"};
  const submission="/staff/dispatch/evidence-submit";
  assert.equal((await inspector.fetch(submission,evidence)).body.accepted,true);
  await reviewer.fetch(pair.path,pair.payload("revoke",await pair.state(reviewer)),"POST",201);
  assert.equal((await inspector.fetch(submission,evidence,"POST",409)).body.error.code,"PAID_SCOPE_EVIDENCE_REQUIRED");
  assert.equal((await readWork()).leases,1);
  assert.equal((await reviewer.fetch(pathB)).body.items[0].source_task_id,undefined);
  assert.deepEqual(await pair.financial(),pair.original);
}

// Recreate a historical *unpaid* video quote in the disposable W32 database.
// The archived hash is a pure contract fixture. No camera, station, verification
// record or approver is installed. Only the existing demo handlers can settle it.
export async function exerciseArchivedVideo({newClient,customerB,tShirtId,admin,insertWarehouseItem,
  merchantInstanceId,legalEntityId}:Fixture & {merchantInstanceId:string;legalEntityId:string}) {
  const { qualifyVideoRoute, matchingVideoStation, freezeCommercialVideos }=await import("../../packages/core/commercial-video");
  const { resolveOfferTemplateForGroup }=await import("../../packages/core/commerce-checkout");
  const { orderCode }=await import("../../packages/core/common");
  const customer=newClient(), inspector=newClient(), receiver=newClient();
  await receiver.loginWithMfa("receiving@qcw.test");
  await customer.loginWithMfa(customerB.email);
  await inspector.loginWithMfa("inspector@qcw.test");
  const {orgId,userId}=customerB;
  const addressId=randomUUID();
  await pool.query(`INSERT INTO warehouse_addresses(id,address_zh,address_en,contact_name,contact_phone)
    VALUES($1,'录像原收货仓','Archive intake','Test','00000000')`,[addressId]);
  const wh=(await pool.query(`INSERT INTO warehouses
    (warehouse_code,name_zh,name_en,status,allow_fulfillment,accept_new_orders,accept_inbound_transit,legacy_warehouse_address_id)
    VALUES($1,'录像原收货仓','Archive intake','active',true,true,true,$2) RETURNING id`,["A"+randomUUID().slice(0,6).toUpperCase(),addressId])).rows[0];
  const product=(await pool.query("SELECT code,group_code FROM catalog_product_types WHERE id=$1",[tShirtId])).rows[0];
  const tpl=await transaction(db=>resolveOfferTemplateForGroup(db,tShirtId,"inspection"));
  const kinds=["archived","contradiction","unallocated","intact","uncompiled"] as const;
  for(const kind of kinds) {
    const {body:{cart}}=await customer.fetch("/me/commerce/carts",{},"POST",201);
    const {body:{service_group:g}}=await customer.fetch(`/me/commerce/carts/${cart.id}/service-groups`,{
      service_type:"inspection",catalog_product_type_id:tShirtId,preset:"basic",
      expected_inbound_qty:1,purchased_base_inspection_qty:1,module_coverages:[],
    },"POST",201);
    const book=(await pool.query(`SELECT b.id,b.effective_snapshot->'module_rates'->'M10'->'options'->'up_to_30s' tier
      FROM commerce_service_groups g JOIN pricing_book_versions b ON b.id=g.pricing_book_version_id
      WHERE g.id=$1 AND g.converted_order_id IS NULL`,[g.id])).rows[0];
    assert.equal(book.tier.unit_cents,800);
    const station={warehouse_id:wh.id,workstation_id:randomUUID(),device_id:randomUUID(),auth_generation:4,
      verification_id:randomUUID(),original_sha256:"a".repeat(64),width:1920,height:1080,duration_ms:30000,size_bytes:900000};
    const route=qualifyVideoRoute({warehouse_id:wh.id,warehouse_address_id:addressId},product.group_code,book.tier.video_spec,[station]);
    assert.ok(route);
    const notes=["Inspect the side seam from hem to sleeve","Turn the neckline to show the label"];
    const clips=freezeCommercialVideos(book.tier.video_spec,2,notes,route);
    assert.equal(matchingVideoStation(clips[0],[station],wh.id),station);
    assert.equal(matchingVideoStation(clips[0],[{...station,auth_generation:5}],wh.id),undefined);
    const coverage={module_code:"M10",coverage_qty:2,billing_unit:"per_video_duration_tier",overlap_mode:"allow_overlap",
      option_code:"up_to_30s",unit_cents:book.tier.unit_cents,subtotal_cents:2*book.tier.unit_cents};
    const pricing={option_code:coverage.option_code,book_version_id:book.id,video_requests:notes,
      commercial_video_spec:clips.map(({demonstration:_,...spec})=>spec)};
    const total=g.quoted_total_cents+coverage.subtotal_cents;
    assert.equal(total,2100);
    const quoteGroup={group_id:g.id,group_label:g.group_label,service_type:g.service_type,catalog_code:product.code,
      subtotal_cents:total,purchased_base_inspection_qty:1,expected_inbound_qty:1,commercial_videos:clips,
      line_items:[{module_code:"base_inspection",quantity:1,unit_cents:g.quoted_total_cents,amount_cents:g.quoted_total_cents},
        {module_code:"M10",quantity:2,unit_cents:coverage.unit_cents,amount_cents:coverage.subtotal_cents,
          billing_unit:coverage.billing_unit,option_code:coverage.option_code}]};
    const quote={cart_id:cart.id,book_version_id:book.id,currency:"USD",total_cents:total,groups:[quoteGroup]};
    const orderSnapshot=kind==="contradiction"?{...quote,groups:[{...quoteGroup,
      commercial_videos:[{...clips[0],demonstration:"A different request"}]}]}:quote;
    const orderId=randomUUID();
    const {lineId,chargeId}=await transaction(async db=>{
      await db.query(`INSERT INTO commerce_group_module_coverages(service_group_id,org_id,module_code,coverage_qty,
          overlap_mode,unit_cents,subtotal_cents,pricing_snapshot)
        VALUES($1,$2,'M10',2,'allow_overlap',$3,$4,$5)`,[g.id,orgId,coverage.unit_cents,coverage.subtotal_cents,pricing]);
      await db.query(`INSERT INTO orders(id,public_no,org_id,created_by,state,is_test,price_cents,currency,commerce_cart_id,
          legal_entity_id,merchant_instance_id,commercial_snapshot)
        VALUES($1,$2,$3,$4,'awaiting_payment',true,$5,'USD',$6,$7,$8,$9)`,
        [orderId,orderCode(3),orgId,userId,total,cart.id,legalEntityId,merchantInstanceId,orderSnapshot]);
      const attributes={service_group_id:g.id,expected_inbound_qty:1,purchased_base_inspection_qty:1,
        module_coverages:[coverage],...(kind==="intact"?{commercial_videos:clips}:{})};
      const lineId=(await db.query(`INSERT INTO order_lines(order_id,org_id,offer_id,category_id,template_version_id,
          quantity,options,attributes,draft_items) VALUES($1,$2,$3,$4,$5,1,$6,$7,$8) RETURNING id`,
        [orderId,orgId,tpl.offer_id,tpl.category_id,tpl.template_version_id,{service_group_id:g.id},attributes,
          JSON.stringify([{position:1,sample_code:"G1-P01",service_group_id:g.id,name:g.group_label}])])).rows[0].id;
      const lines=[{order_line_id:lineId,service_group_id:g.id,offer_id:tpl.offer_id,category_id:tpl.category_id,
        template_version_id:tpl.template_version_id,business_days:tpl.business_days,quantity:1,amount_cents:total}];
      await db.query("UPDATE commerce_service_groups SET converted_order_id=$1,quoted_total_cents=$2 WHERE id=$3",
        [orderId,total,g.id]);
      const quoteId=(await db.query(`INSERT INTO inspection_quotes(order_id,revision,line_snapshot,terms_snapshot,
          amount_cents,currency,expires_at,accepted_at) VALUES($1,1,$2,$3,$4,'USD',now()+interval '1 hour',now()) RETURNING id`,
        [orderId,JSON.stringify(lines),{commerce_cart_id:cart.id},total])).rows[0].id;
      await db.query("UPDATE orders SET submission_snapshot=$2 WHERE id=$1",[orderId,{quote_id:quoteId,lines}]);
      const snapshot={channel:"stripe",order_id:orderId,commerce_cart_id:cart.id,quote_revision:1,book_version_id:book.id,
        legal_entity_id:legalEntityId,merchant_instance_id:merchantInstanceId,
        allocation_plan:kind==="unallocated"?[]:[{allocation_key:"group:"+g.id,allocation_kind:"service_group",
          service_group_id:g.id,group_label:g.group_label,service_type:g.service_type,allocated_cents:total}]};
      const chargeId=(await db.query(`INSERT INTO charge_items(org_id,purpose,inspection_quote_id,amount_cents,
          currency,legal_entity_id,merchant_instance_id,snapshot) VALUES($1,'inspection',$2,$3,'USD',$4,$5,$6) RETURNING id`,
        [orgId,quoteId,total,legalEntityId,merchantInstanceId,snapshot])).rows[0].id;
      await db.query(`INSERT INTO commerce_quote_receivable_links(org_id,cart_id,order_id,charge_item_id,legal_entity_id,
          merchant_instance_id,report_locale_set,primary_report_locale,amount_cents,currency,frozen_snapshot,status,created_by)
        SELECT org_id,id,$2,$3,$4,$5,report_locale_set,primary_report_locale,$6,'USD',$7,'linked',$8 FROM commerce_carts WHERE id=$1`,
        [cart.id,orderId,chargeId,legalEntityId,merchantInstanceId,total,quote,userId]);
      await db.query(`UPDATE commerce_carts SET status='quoted',converted_order_id=$2,active_charge_item_id=$3,
          selected_legal_entity_id=$4,selected_merchant_instance_id=$5,frozen_quote_snapshot=$6,frozen_at=now(),
          expires_at=now()+interval '1 hour' WHERE id=$1`,[cart.id,orderId,chargeId,legalEntityId,merchantInstanceId,quote]);
      return {lineId,chargeId};
    });
    const {body:checkout}=await customer.fetch("/charges/"+chargeId+"/checkout",{quote_revision:1});
    await customer.fetch("/checkout/demo/"+checkout.attempt_id,{});
    const financial=async()=>(await pool.query(`SELECT o.commercial_snapshot,o.submission_snapshot,o.paid_at,o.price_cents,
        l.attributes,c.frozen_quote_snapshot,ci.snapshot,p.id payment_id,p.amount_cents,a.service_group_id,
        a.id allocation_id,a.allocated_cents,r.status,r.frozen_snapshot
      FROM orders o JOIN order_lines l ON l.order_id=o.id JOIN commerce_carts c ON c.id=o.commerce_cart_id
      JOIN payment_allocations a ON a.order_id=o.id JOIN payments p ON p.id=a.payment_id AND p.state='succeeded'
      JOIN charge_items ci ON ci.id=p.charge_item_id JOIN commerce_quote_receivable_links r ON r.charge_item_id=ci.id
      WHERE o.id=$1`,[orderId])).rows;
    const original=await financial();
    assert.equal(original.length,1);
    assert.ok(original[0].paid_at);
    assert.equal(original[0].status,"paid");
    assert.equal(original[0].service_group_id,kind==="unallocated"?null:g.id);
    assert.equal(original[0].amount_cents,total);
    const item=await insertWarehouseItem(orgId,userId,"S-"+randomUUID().slice(0,6).toUpperCase());
    const parcel=(await pool.query(`UPDATE packages p SET warehouse_id=$1 FROM warehouse_items w
      WHERE w.id=$2 AND p.id=w.package_id RETURNING p.*`,[wh.id,item])).rows[0];
    await receiver.fetch(`/staff/packages/${parcel.id}/identify`,{
      revision:parcel.revision,mode:"same_scope_batch",item_ids:[item],order_line_id:lineId,
      auto_create_print_job:false,require_label_readback:false,
    });
    if(kind==="uncompiled") {
      // The earlier intake path legitimately queues a full ready order without
      // compiling any modules first. A missing paid M10 must still block work.
      // /identify itself calls readyOrder. Do not synthesize an inspection task.
      const task=(await pool.query(`SELECT t.* FROM inspection_tasks t WHERE t.order_line_id=$1`,[lineId])).rows[0];
      assert.ok(task);
      assert.deepEqual(task.compiled_modules,[]);
      const path="/staff/inspection-tasks/"+task.id;
      const detail=(await inspector.fetch(path)).body;
      assert.deepEqual(detail.line_attributes.paid_scope_blocked,["M10"]);
      assert.ok(!detail.line_attributes.commercial_videos);
      assert.deepEqual(detail.commercial_video_slots,[]);
      assert.deepEqual(detail.commercial_video_evidence,[]);
      assert.ok(!("commercial_snapshot" in detail));
      assert.deepEqual(original[0].commercial_snapshot.groups[0].commercial_videos,clips);
      for(const hidden of [...notes,route.qualification_hashes[0]])
        assert.ok(!JSON.stringify(detail).includes(hidden),"Unapproved purchase material in task detail");
      assert.equal((await inspector.fetch(path+"/start",{revision:detail.revision},"POST",409)).body.error.code,
        "PAID_SCOPE_EVIDENCE_REQUIRED");
      for (const row of [detail,...await Promise.all(["/staff/queue","/staff/desk"].map(async url=>
        (await inspector.fetch(url)).body.tasks.find((t:any)=>t.id===task.id)))]) {
        assert.equal(row.paid_scope_blocked,true);
        assert.ok(!("paid_video_compilation_pending" in row));
        assert.equal(row.can_claim,false);
        assert.equal(row.can_resume,false);
      }
    }
    const {body:{plan}}=await admin.fetch("/staff/sampling-plans/lock",{
      order_id:orderId,order_line_id:lineId,selection_method:"designated_samples",designated_item_ids:[item],allow_partial_batch:true,
    },"POST",201);
    const path=`/staff/sampling-plans/${plan.id}/compile`, escalate={escalate_video_scope:true};
    const before=async()=>(await pool.query(`SELECT id,state,assignee_id,compiled_modules,revision,compiled_batch_id
      FROM inspection_tasks WHERE order_line_id=$1 ORDER BY id`,[lineId])).rows;
    const held=await before();
    if(kind==="intact") {
      // Even a complete purchase is not a station-approved assignment.
      const {body:detail}=await inspector.fetch("/staff/inspection-tasks/"+held[0].id);
      assert.equal(detail.paid_video_compilation_pending,true);
      assert.ok(!detail.line_attributes.paid_scope_blocked?.includes("M10"));
      assert.deepEqual(detail.commercial_video_slots,[]);
      assert.deepEqual(detail.commercial_video_evidence,[]);
      assert.ok(!("commercial_snapshot" in detail));
      assert.ok(!detail.line_attributes.commercial_videos);
      assert.deepEqual(original[0].attributes.commercial_videos,clips);
      for(const hidden of [...notes,route.qualification_hashes[0]]) assert.ok(!JSON.stringify(detail).includes(hidden));
    }
    const compile=(await admin.fetch(path,{},"POST",409)).body;
    assert.equal(compile.error.code,["contradiction","unallocated"].includes(kind)?
      "PAID_SCOPE_EVIDENCE_REQUIRED":"COMMERCIAL_VIDEO_STATION_REQUIRED",kind);
    if(kind==="intact") {
      // A paid and intact booking is not permission to bypass a failed
      // compilation: the only physical sample still has no assigned modules.
      assert.equal(held.length,1);
      const [task]=held;
      assert.deepEqual(task.compiled_modules,[]);
      assert.equal(task.state,"READY");
      const taskPath="/staff/inspection-tasks/"+task.id;
      const failure=await inspector.fetch(taskPath+"/start",{revision:task.revision},"POST",409);
      assert.equal(failure.body.error.code,"COMMERCIAL_VIDEO_SCOPE_INVALID");
      assert.equal((await admin.fetch("/staff/dispatch/work-items",{
        warehouse_id:wh.id,task_domain:"inspection",source_entity_id:task.id,inspection_task_id:task.id,
        required_role:"inspector",
      },"POST",409)).body.error.code,"COMMERCIAL_VIDEO_SCOPE_INVALID");
      assert.equal((await pool.query("SELECT 1 FROM dispatch_work_items WHERE inspection_task_id=$1",[task.id])).rowCount,0);
      assert.deepEqual(await before(),held);
      for(const row of [(await inspector.fetch(taskPath)).body,...await Promise.all(["/staff/queue","/staff/desk"].map(
        async url=>(await inspector.fetch(url)).body.tasks.find((t:any)=>t.id===task.id)))]) {
        assert.equal(row.paid_scope_blocked,true);
        assert.equal(row.paid_video_compilation_pending,true);
        assert.equal(row.can_claim,false);
        assert.equal(row.can_resume,false);
      }
      // Feed the real frozen order into the shared policy as plain data.
      // These are classifier controls, not persisted tasks or a hardware pass.
      const { hydratePaidTask,queuePaidScopeGaps }=await import("../../packages/core/paid-scope-recovery");
      const { queueAction }=await import("../../packages/core/inspection-queue");
      await transaction(async db=>{
        const sameLine={order_line_id:lineId,commerce_cart_id:cart.id,paid_at:original[0].paid_at,
          line_attributes:original[0].attributes,commercial_snapshot:original[0].commercial_snapshot};
        const actor={kind:"staff" as const,id:randomUUID(),org:null,roles:["inspector"]};
        const rows=[[],["base_inspection"],["base_inspection","M10"]].map(compiled_modules=>
          ({...sameLine,state:"READY",order_state:"queued",compiled_modules}));
        const gaps=await queuePaidScopeGaps(db,rows);
        assert.deepEqual(rows.map(row=>queueAction(row,actor,gaps.get(lineId)).can_claim),[false,true,true]);
        assert.deepEqual(rows.map(row=>queueAction(row,actor,gaps.get(lineId)).paid_video_compilation_pending),
          [true,undefined,undefined]);
        await hydratePaidTask(db,rows[1],true);
        await hydratePaidTask(db,{...rows[0],line_attributes:{service_group_id:g.id,module_coverages:[]},
          commercial_snapshot:{groups:[]}},true);
      });
    }
    const flag=async(user:Client)=>(await user.fetch("/staff/sampling-plans/context?package_id="+parcel.id)).body
      .lines.find((l:any)=>l.order_line_id===lineId)?.plans.find((p:any)=>p.id===plan.id)?.video_scope_pending;
    assert.equal(await flag(admin),kind==="intact"?undefined:true);
    assert.equal(await flag(inspector),undefined);
    await inspector.fetch(path,escalate,"POST",403);
    await admin.fetch(path,{...escalate,warehouse_id:wh.id},"POST",422);
    await admin.fetch(path,{...escalate,commercial_videos:clips},"POST",422);
    const tickets=async()=>(await pool.query(`SELECT id,public_no,warehouse_id,state FROM tickets
      WHERE org_id=$1 AND order_id=$2`,[orgId,orderId])).rows;
    assert.deepEqual(await tickets(),[]);
    if(kind==="unallocated" || kind==="intact") {
      assert.equal((await admin.fetch(path,escalate,"POST",409)).body.error.code,
        kind==="unallocated"?"PAID_SCOPE_EVIDENCE_REQUIRED":"PAID_SCOPE_REVIEW_CONFLICT");
      assert.deepEqual(await tickets(),[]);
    } else {
      const key=randomUUID();
      const {body:result}=await admin.fetch(path,escalate,"POST",200,key);
      assert.deepEqual((await admin.fetch(path,escalate,"POST",200,key)).body,result);
      const {ticket_no}=result.paid_scope_review;
      assert.ok(ticket_no);
      assert.deepEqual(result,{paid_scope_review:{plan_id:plan.id,module_code:"M10",ticket_no,state:"waiting_internal",
        reused:false,reason:kind==="contradiction"?"scope_unverified":"station_unavailable"}});
      assert.deepEqual((await admin.fetch(path,escalate)).body.paid_scope_review,{...result.paid_scope_review,reused:true});
      const cases=await tickets();
      assert.equal(cases.length,1);
      assert.equal(cases[0].public_no,ticket_no);
      assert.equal(cases[0].warehouse_id,wh.id);
      assert.deepEqual((await pool.query("SELECT kind,visibility FROM ticket_events WHERE ticket_id=$1",[cases[0].id])).rows,
        [{kind:"internal_note",visibility:"internal"}]);
      const {body:customerCase}=await customer.fetch("/cases/"+cases[0].id);
      assert.equal(customerCase.state,"waiting_internal");
      assert.deepEqual(customerCase.events,[]);
      const {body:exception}=await customer.fetch("/orders/"+orderId+"/exceptions/"+cases[0].id);
      assert.deepEqual(exception.exception,{id:cases[0].id,public_no:ticket_no,subject:"Review original video request",state:"waiting_internal"});
      const audits=(await pool.query(`SELECT after FROM audit_events WHERE entity_id=$1 AND entity_type='sampling_plan_versions'
        AND actor_type='staff' AND action='paid_video_scope_escalated'`,[plan.id])).rows;
      assert.deepEqual(audits,[{after:{ticket_id:cases[0].id,order_line_id:lineId,warehouse_id:wh.id,
        reason:result.paid_scope_review.reason}}]);
      for(const hidden of [plan.id,lineId,wh.id,notes[0],result.paid_scope_review.reason,"video_scope_"])
        assert.ok(!JSON.stringify([customerCase,exception]).includes(hidden));
    }
    assert.deepEqual(await before(),held);
    assert.equal((await pool.query("SELECT 1 FROM compiled_task_batches WHERE plan_version_id=$1",[plan.id])).rowCount,0);
    assert.equal((await pool.query("SELECT 1 FROM paid_scope_recovery_events WHERE order_line_id=$1",[lineId])).rowCount,0);
    assert.equal((await pool.query("SELECT 1 FROM capture_tech_verification_runs WHERE warehouse_id=$1",[wh.id])).rowCount,0);
    assert.deepEqual(await financial(),original);
  }
}
