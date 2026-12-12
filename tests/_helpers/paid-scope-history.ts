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

  async function historical(kind:"complete"|"partial"|"absent"|"conflict") {
    const {body:{cart}}=await customer.fetch("/me/commerce/carts",{},"POST",201);
    const {body:{service_group:group}}=await customer.fetch(`/me/commerce/carts/${cart.id}/service-groups`,{
      service_type:"inspection",catalog_product_type_id:tShirtId,preset:"custom",
      expected_inbound_qty:1,purchased_base_inspection_qty:1,
      module_coverages:[{module_code:"M02",coverage_qty:1,overlap_mode:"allow_overlap",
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
    await warehouse.fetch(`/staff/packages/${parcel.id}/identify`,{
      revision:parcel.revision,mode:"same_scope_batch",item_ids:[item],order_line_id:line.id,auto_create_print_job:false,require_label_readback:false,
    });
    const {body:{plan}}=await warehouse.fetch("/staff/sampling-plans/lock",{
      order_id:orderId,order_line_id:line.id,selection_method:"designated_samples",designated_item_ids:[item],allow_partial_batch:true,
    },"POST",201);
    const {body:compiled}=await warehouse.fetch(`/staff/sampling-plans/${plan.id}/compile`,{});
    const taskId = compiled.tasks[0].id;
    const taskPath = "/staff/inspection-tasks/"+taskId;
    const path = taskPath+"/paid-scope-recovery";
    const state = async (user:Client) => (await user.fetch(path)).body.items[0];
    const payload = (action:string,s:any) => ({action,module_code:"M02",note:"Verified against accepted quote and original allocation.",
      expected_hash:s.expected_hash,previous_id:s.previous_id});
    return {original,financial,item,line,path,taskPath,taskId,state,payload,orderId,scope};
  }

  async function assertQueueScope(id:string, blocked:boolean, claim:boolean) {
    for (const path of ["/staff/desk","/staff/queue"]) {
      const queue=(await inspector.fetch(path)).body.tasks;
      const row=queue.find((t:any)=>t.id===id);
      assert.ok(row);
      assert.equal(row.paid_scope_blocked,blocked);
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
}
