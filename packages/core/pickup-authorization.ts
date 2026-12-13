import {createHmac,timingSafeEqual} from "node:crypto";
import {z} from "zod";
import type {DB} from "../db";
import {audit,guard,lock,organization,type Actor} from "./common";
import {pepper,seal,unseal} from "./crypto";
import {validCarrier} from "./intake";

export const pickupChannels=["customer_courier_pickup","forwarder_pickup","customer_self_pickup"] as const;
export function isPickup(channel:unknown):channel is typeof pickupChannels[number] {
  return pickupChannels.some(value=>value===channel);
}
export const pickupAppointment=z.object({
  person_name:z.string().trim().min(1).max(80),
  phone:z.string().trim().regex(/^\+?[0-9]{6,20}$/),
  carrier_code:z.string().trim().min(1).max(40).optional(),
  forwarder_name:z.string().trim().min(1).max(100).optional(),
  starts_at:z.iso.datetime({offset:true}),expires_at:z.iso.datetime({offset:true}),
  customer_arranged:z.literal(true),
}).strict();
type Appointment=z.infer<typeof pickupAppointment>;
type Booking={
  id:string;job_id:string;batch_id:string;warehouse_id:string;org_id:string;customer_id:string;
  channel:string;revision:number;item_ids:string[];contact_ciphertext:Buffer;carrier_code:string|null;
  starts_at:Date;expires_at:Date;policy_updated_at:Date;quote_id:string|null;batch_revision:number;batch_state:string;
};
const passChange=z.object({
  appointment_id:z.uuid(),carton_id:z.uuid(),previous_pass_id:z.uuid().nullable(),
  action:z.enum(["issue","revoke"]),
}).strict();
export const pickupChange=z.union([passChange,z.object({
  appointment_id:z.uuid(),action:z.literal("renew"),pickup_appointment:pickupAppointment,
}).strict()]);

// Recheck after the organization's transaction lock, including on a code reveal.
async function liveCustomer(db:DB,actor:Actor,sessionHash:string) {
  const org=organization(actor);
  const ok=await db.query(`SELECT 1 FROM sessions s JOIN users u ON s.user_id=u.id
    JOIN customer_receiving_profiles p ON p.user_id=u.id
    WHERE u.id=$1 AND p.org_id=$2 AND u.status='active' AND s.token_hash=$3 AND s.kind='customer'
      AND s.revoked_at IS NULL AND s.expires_at>clock_timestamp() AND s.auth_version=u.auth_version`,
    [actor.id,org,sessionHash]);
  guard(ok.rowCount,"ACCOUNT_RESTRICTED","Confirm your current customer session.",403);
}

type Scope={job_id:string;batch_id:string;warehouse_id:string;channel:string;item_ids:string[]};
export async function acceptPickup(db:DB,actor:Actor,sessionHash:string,scope:Scope,input:Appointment,prior?:Booking) {
  const org=organization(actor);
  await liveCustomer(db,actor,sessionHash);
  const {warehouse_id,channel,job_id,batch_id}=scope;
  guard(isPickup(channel) && (channel==="customer_courier_pickup")===Boolean(input.carrier_code) &&
    (channel==="forwarder_pickup")===Boolean(input.forwarder_name),"PICKUP_APPOINTMENT_INVALID",
    "Check the selected pickup method, courier or forwarding company.",422);
  const carrier=input.carrier_code ? await validCarrier(db,input.carrier_code) : null;
  // Renewal changes the recipient and time, never the scope, channel or carrier.
  guard(!prior || prior.carrier_code===carrier,"PICKUP_APPOINTMENT_INVALID","Keep the original courier.",409);
  const policy=prior || (await db.query<{policy_updated_at:Date}>(`SELECT p.updated_at AS policy_updated_at
    FROM warehouse_dispatch_channel_policies p JOIN warehouses w ON w.id=p.warehouse_id
    WHERE w.id=$1 AND w.status='active' AND w.allow_dispatch AND CASE $2::text
      WHEN 'customer_self_pickup' THEN p.customer_self_pickup
      WHEN 'forwarder_pickup' THEN p.forwarder_pickup
      WHEN 'customer_courier_pickup' THEN p.customer_courier_pickup ELSE false END FOR SHARE OF w,p`,
    [warehouse_id,channel])).rows[0];
  guard(policy,"DISPATCH_CHANNEL_DISABLED","This warehouse is not accepting new pickups.",409);
  const contact=seal(JSON.stringify({person_name:input.person_name,phone:input.phone,forwarder_name:input.forwarder_name}));
  const result=(await db.query<{id:string}>(`INSERT INTO outbound_pickup_appointments
      (job_id,batch_id,warehouse_id,org_id,customer_id,channel,item_ids,revision,carrier_code,
       starts_at,expires_at,contact_ciphertext,policy_updated_at,accepted_at)
    SELECT $1,$2,$3,$4,$5,$6,ARRAY(SELECT unnest($7::uuid[]) ORDER BY 1),$8,$9,
      $10::timestamptz,$11::timestamptz,$12,$13,at FROM (SELECT clock_timestamp() AS at) t
    WHERE GREATEST(at,$10::timestamptz)<$11::timestamptz RETURNING id`,
    [job_id,batch_id,warehouse_id,org,actor.id,channel,scope.item_ids,(prior?.revision??0)+1,
      carrier,input.starts_at,input.expires_at,contact,policy.policy_updated_at])).rows[0];
  guard(result,"PICKUP_APPOINTMENT_INVALID","Enter a pickup window ending in the future.",422);
  await audit(db,actor,prior?"renew_pickup":"authorize_pickup","outbound_pick_pack_job",job_id,
    {appointment_id:result.id,previous_id:prior?.id,channel,batch_id,warehouse_id,customer_arranged:true});
  return {appointment_id:result.id};
}

// Every revision refers to the same physical set, including previously handed
// cartons. A new revision invalidates every outstanding pass, not old receipts.
export async function currentPickup(db:DB,jobId:string) {
  return (await db.query<Booking>(`SELECT a.*,b.revision AS batch_revision,b.state AS batch_state,j.active_quote_version_id AS quote_id
    FROM outbound_pick_pack_jobs j JOIN dispatch_batches b ON b.id=j.dispatch_batch_id AND b.org_id=j.org_id
    JOIN outbound_pickup_appointments a ON a.job_id=j.id AND a.channel=j.exit_channel AND a.batch_id=b.id
      AND a.org_id=j.org_id AND a.customer_id=j.created_by AND a.warehouse_id=j.warehouse_id
    JOIN customer_receiving_profiles p ON p.user_id=a.customer_id AND p.org_id=a.org_id
    JOIN users u ON u.id=p.user_id AND u.status='active'
    WHERE j.id=$1 AND j.status NOT IN ('cancelled','superseded') AND b.state NOT IN ('cancelled','completed')
      AND j.pre_report_exit_reason IS NULL AND j.prepaid_label_info IS NULL
      AND j.destination_snapshot=b.destination_snapshot
      AND j.destination_snapshot=jsonb_build_object('pickup_channel',j.exit_channel,'warehouse_id',j.warehouse_id)
      AND a.item_ids=ARRAY(SELECT item_id FROM dispatch_batch_items WHERE batch_id=b.id ORDER BY item_id)
      AND a.revision=(SELECT max(revision) FROM outbound_pickup_appointments WHERE job_id=j.id)`,[jobId])).rows[0];
}

type Pass={id:string;appointment_id:string;quote_id:string;action:string;revision:number;item_ids:string[]};
async function latestPass(db:DB,cartonId:string) {
  return (await db.query<Pass>(`SELECT id,appointment_id,quote_id,action,revision,item_ids
    FROM outbound_pickup_passes WHERE carton_id=$1 ORDER BY revision DESC LIMIT 1`,[cartonId])).rows[0];
}

export async function pickupProjection(db:DB,jobId:string,customer?:Actor) {
  const a=await currentPickup(db,jobId);
  if(!a || (customer && (a.customer_id!==customer.id || a.org_id!==organization(customer))))return null;
  const common={appointment_id:a.id,starts_at:a.starts_at,expires_at:a.expires_at,carrier_code:a.carrier_code,channel:a.channel};
  if(!customer) return common;
  const passes=(await db.query(`SELECT DISTINCT ON(t.carton_id) t.carton_id,t.id,
       CASE WHEN t.appointment_id=$2 AND t.quote_id=$3 THEN t.action ELSE 'superseded' END AS action
     FROM outbound_pickup_passes t WHERE t.job_id=$1 AND NOT EXISTS
       (SELECT 1 FROM outbound_pickup_handoffs h WHERE h.carton_id=t.carton_id)
     ORDER BY t.carton_id,t.revision DESC`,[a.job_id,a.id,a.quote_id])).rows;
  const pending=await db.query<{item_id:string}>("SELECT item_id FROM dispatch_batch_items WHERE batch_id=$1 AND released_at IS NULL ORDER BY item_id",[a.batch_id]);
  return {...common,passes,batch_revision:a.batch_revision,batch_state:a.batch_state,item_ids:pending.rows.map(i=>i.item_id)};
}

async function customerBooking(db:DB,actor:Actor,sessionHash:string,jobId:string) {
  await lock(db,"org:"+organization(actor));
  await liveCustomer(db,actor,sessionHash);
  const a=await currentPickup(db,jobId);
  guard(a && a.customer_id===actor.id && a.org_id===actor.org,"NOT_FOUND","Active pickup not found.",404);
  return a;
}

export async function changePickup(db:DB,actor:Actor,sessionHash:string,jobId:string,input:z.infer<typeof pickupChange>) {
  const a=await customerBooking(db,actor,sessionHash,jobId);
  guard(a.id===input.appointment_id,"VERSION_CONFLICT","Refresh your pickup appointment.",409);
  if(input.action==="renew")return acceptPickup(db,actor,sessionHash,a,input.pickup_appointment,a);
  const prev=await latestPass(db,input.carton_id);
  guard((prev?.id??null)===input.previous_pass_id,"VERSION_CONFLICT","Refresh the carton authorization.",409);
  guard(input.action!=="revoke" || (prev?.action==="issue" && prev.appointment_id===a.id),
    "PICKUP_AUTHORIZATION_REQUIRED","No active authorization to revoke.",409);
  const row=(await db.query<{id:string}>(`INSERT INTO outbound_pickup_passes
      (appointment_id,job_id,carton_id,quote_id,customer_id,item_ids,revision,action)
    SELECT $1,c.job_id,c.id,q.id,$5,ARRAY(SELECT unnest(c.item_ids) ORDER BY 1),$6,$7
    FROM outbound_pick_pack_cartons c JOIN dispatch_quote_versions q ON q.id=$4 AND q.batch_id=$8
    WHERE c.id=$3 AND c.job_id=$2 AND c.status='sealed' AND c.item_ids<@$9::uuid[]
      AND q.snapshot->>'billing_mode'='authorized_pickup' AND q.snapshot->>'pickup_job_id'=c.job_id::text
      AND ($7::text='revoke' OR $10::timestamptz>clock_timestamp())
      AND NOT EXISTS(SELECT FROM outbound_carton_dispatches d WHERE d.carton_id=c.id AND d.shipment_id IS NOT NULL)
    RETURNING id`,[a.id,jobId,input.carton_id,a.quote_id,actor.id,(prev?.revision??0)+1,input.action,a.batch_id,a.item_ids,a.expires_at])).rows[0];
  guard(row,"PICKUP_NOT_READY","Check the current quote, carton and pickup window.",409);
  await audit(db,actor,"pickup_pass_"+input.action,"outbound_pick_pack_job",jobId,
    {appointment_id:a.id,carton_id:input.carton_id,pass_id:row.id});
  return {pass_id:row.id,action:input.action};
}

// The database stores only a random issuance identifier; code disclosure is a
// separate, non-cacheable owner read. Never serialize a code in a write receipt.
function credential(passId:string) {
  return createHmac("sha256",pepper()).update("qcw:pickup:v1:"+passId).digest("hex").slice(0,24).toUpperCase();
}
async function activePass(db:DB,a:Booking,passId?:string,cartonId?:string,at?:Date) {
  return (await db.query<{id:string}>(`SELECT t.id FROM outbound_pickup_passes t
    JOIN outbound_pick_pack_cartons c ON c.id=t.carton_id AND c.job_id=t.job_id AND c.status='sealed'
    JOIN outbound_pickup_appointments a ON a.id=t.appointment_id AND a.customer_id=t.customer_id
    WHERE a.id=$1 AND t.job_id=$2 AND t.action='issue' AND t.quote_id=$3 AND t.item_ids=ARRAY(SELECT unnest(c.item_ids) ORDER BY 1)
      AND ($4::uuid IS NULL OR t.id=$4) AND ($5::uuid IS NULL OR c.id=$5)
      AND t.revision=(SELECT max(revision) FROM outbound_pickup_passes WHERE carton_id=c.id)
      AND clock_timestamp()<a.expires_at AND ($6::timestamptz IS NULL OR
        ($6>=GREATEST(a.starts_at,t.issued_at) AND $6<a.expires_at AND clock_timestamp()>=a.starts_at))
      AND NOT EXISTS(SELECT FROM outbound_carton_dispatches d WHERE d.carton_id=c.id AND d.shipment_id IS NOT NULL)`,
    [a.id,a.job_id,a.quote_id,passId??null,cartonId??null,at??null])).rows[0];
}
export async function revealPickup(db:DB,actor:Actor,sessionHash:string,jobId:string,passId:string) {
  const a=await customerBooking(db,actor,sessionHash,jobId);
  const pass=await activePass(db,a,passId);
  guard(pass,"PICKUP_NOT_READY","This authorization is not current.",409);
  await audit(db,actor,"pickup_pass_view","outbound_pick_pack_job",jobId,{pass_id:pass.id});
  return {code:credential(pass.id),expires_at:a.expires_at};
}

type Verification={
  pickup_authorization_code?:string;pickup_person_name?:string;pickup_phone_last4?:string;pickup_forwarder_name?:string;
  identity_checked?:boolean;signature_confirmed?:boolean;counted_items?:number;scanned_item_codes?:string[];
  carrier_code?:string;tracking_no?:string;external_channel?:string;external_order_ref?:string;
  actual_shipping_cost_cny_cents?:number;cost_voucher_media_ids?:string[];voucher_note?:string;phone?:string;
};
export async function verifyPickup(db:DB,jobId:string,cartonId:string,count:number,at:Date,input:Verification) {
  const a=await currentPickup(db,jobId);
  if(!a || input.external_channel!=="authorized_pickup" || !input.identity_checked || !input.signature_confirmed ||
    input.counted_items!==count || input.scanned_item_codes?.length!==count ||
    !input.pickup_person_name || !input.pickup_phone_last4 || !input.pickup_authorization_code ||
    input.external_order_ref || input.actual_shipping_cost_cny_cents!==undefined || input.cost_voucher_media_ids?.length ||
    input.voucher_note || (a.carrier_code ? input.carrier_code?.toLowerCase()!==a.carrier_code || !input.tracking_no :
      input.carrier_code || input.tracking_no || input.phone))return null;
  const pass=await activePass(db,a,undefined,cartonId,at);
  if(!pass)return null;
  const supplied=Buffer.from(input.pickup_authorization_code.toUpperCase());
  const expected=Buffer.from(credential(pass.id));
  if(supplied.length!==expected.length || !timingSafeEqual(expected,supplied))return null;
  const contact=JSON.parse(unseal(a.contact_ciphertext)) as Pick<Appointment,"person_name"|"phone"|"forwarder_name">;
  if(contact.person_name!==input.pickup_person_name || contact.phone.slice(-4)!==input.pickup_phone_last4 ||
    contact.forwarder_name!==input.pickup_forwarder_name)return null;
  return {id:pass.id,appointment_id:a.id,carrier_code:a.carrier_code};
}
