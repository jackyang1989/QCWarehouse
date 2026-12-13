import assert from "node:assert/strict";

type Row=Record<string,any>;
type Client={fetch(path:string,body?:undefined,method?:string,expected?:number):Promise<{status:number;body:Row}>};
type Channel="customer_self_pickup"|"forwarder_pickup"|"customer_courier_pickup";

// Use immediately after the W66 self / first split-carton / courier handoff.
// All are single-item receipts, including the first carton in a two-item job.
// Read through the existing customer session; create no additional shipments.
export async function assertCustomerPickupReceipt(client:Client,id:string,orderId:string,channel:Channel,other?:Client) {
  const courier=channel==="customer_courier_pickup";
  const path="/shipments/"+id,order="/orders/"+orderId;
  const receipt=(await client.fetch(path)).body;
  assert.equal(receipt.id,id);
  assert.equal(receipt.state,"shipped");
  assert.equal(receipt.destination_snapshot,null);
  assert.equal(receipt.items.length,1);
  assert.ok(receipt.items[0].code);
  assert.equal(receipt.items[0].returned_at,null);
  assert.equal(Date.parse(receipt.pickup_receipt.signed_at),Date.parse(receipt.shipped_at));
  assert.deepEqual(receipt.pickup_receipt,{channel,signed_at:receipt.pickup_receipt.signed_at,item_count:1});
  assert.deepEqual((await client.fetch(order+path)).body,receipt);

  function checkProjection(rows:Row[]) {
    const matches=rows.filter(row=>row.id===id);
    assert.equal(matches.length,1);
    const [row]=matches;
    assert.equal(row.carrier_code,courier?"zto":null);
    assert.equal(row.tracking_norm,courier?"ZTO66PKZ001":null);
    assert.equal(row.tracking_available,courier);
    assert.deepEqual(row.pickup_receipt,receipt.pickup_receipt);
    assert.doesNotMatch(JSON.stringify(row),/"(?:pickup_pass_id|pass_id|appointment_id|contact_ciphertext|pickup_authorization_code|pickup_person_name|pickup_phone_last4|handed_by|evidence_ids|handover_evidence_media_ids|packed_media_ids)":/);
  }
  checkProjection([receipt]);
  checkProjection((await client.fetch("/me/parcels?tab=outgoing")).body.rows);
  checkProjection((await client.fetch("/dispatch-batches/"+receipt.batch_id)).body.shipments);
  // W66's synthetic ITM66 codes are not real scan-format codes. Query the
  // latest inventory without changing the validation on the code lookup.
  const inventory=(await client.fetch("/me/inventory?filter=all")).body.rows;
  checkProjection(inventory.filter((row:Row)=>row.code===receipt.items[0].code).map((row:Row)=>row.outbound_shipment));
  if(courier) assert.equal((await client.fetch(path+"/tracking?locale=en")).body.tracking_no,receipt.tracking_norm);
  const summary=(await client.fetch(order+"/closure-summary")).body;
  assert.deepEqual(summary.ongoing_obligations.active_shipments.map((row:Row)=>row.id),courier?[id]:[]);
  assert.equal(summary.dimensions.shipment.in_transit_shipment_count,courier?1:0);
  if(channel==="forwarder_pickup") assert.equal(summary.dimensions.shipment.incomplete_batch_count,1);
  const obligations=(await client.fetch("/me/privacy/obligations")).body;
  const outbound=obligations.blocking_obligations.find((item:Row)=>item.reason_code==="OUTBOUND_OR_IN_TRANSIT");
  if(courier) assert.ok(outbound?.count>0);
  // Privacy summaries cap displayed sample IDs at ten across all open batches,
  // jobs, cartons and shipments. An on-site receipt must never occur in them.
  if(!courier||outbound.count<=10) assert.equal((outbound?.sample_ids??[]).includes(id),courier);
  if(other) {
    await other.fetch(path,undefined,"GET",404);
    await other.fetch(order+path,undefined,"GET",404);
    await other.fetch("/dispatch-batches/"+receipt.batch_id,undefined,"GET",404);
    assert.ok(!(await other.fetch("/me/parcels?tab=outgoing")).body.rows.some((row:Row)=>row.id===id));
  }
}
