import type {DB} from "../db";
import {audit,guard,hash,lock,one,type Actor} from "./common";
import {assertWarehouseAccess} from "./label-templates";
import {requireStaffPermission} from "./rbac-admin";
import {requireLiveStaffSession} from "./staff-session-read";
import {createMediaUploadUrl,uploadUrlInputSchema} from "./media";
import {currentPickup,verifyPickup} from "./pickup-authorization";
import {evaluateOutboundJobReleaseEligibility} from "./outbound-packing";
import {z} from "zod";

const error="Check the active pickup, current carton and a new signed receipt for this handover.";
const sessionDigest=(session:string)=>hash("pickup-signature:"+session);
const media=uploadUrlInputSchema.pick({kind:true,mime:true,size_bytes:true,sha256:true}).strict();
export const pickupUpload=z.object({media,verification:z.unknown()}).strict();

async function authority(db:DB,actor:Actor,session:string,jobId:string) {
  guard(actor.kind==="staff","FORBIDDEN","Staff access required.",403);
  const job=await one<{org_id:string;warehouse_id:string}>(db,
    "SELECT org_id,warehouse_id FROM outbound_pick_pack_jobs WHERE id=$1",[jobId]);
  await lock(db,"org:"+job.org_id);
  const staff=await requireLiveStaffSession(db,actor.id,session);
  await requireStaffPermission(db,staff,"logistics.handover");
  await assertWarehouseAccess(db,staff,job.warehouse_id);
  return staff;
}

// No code, contact data, upload URL or bearer secret is retained in this
// binding. Creating an upload never takes stock or consumes the customer's pass.
export async function authorizeSignatureUpload(db:DB,actor:Actor,session:string,jobId:string,cartonId:string,
  image:z.infer<typeof media>,scan:Parameters<typeof verifyPickup>[5]&{scanned_carton_code:string}) {
  const staff=await authority(db,actor,session,jobId);
  guard(image.kind==="dispatch" && image.mime.startsWith("image/"),"EVIDENCE_INVALID",error,422);
  const a=await currentPickup(db,jobId);
  guard(a,"PICKUP_AUTHORIZATION_REQUIRED",error,422);
  const eligibility=await evaluateOutboundJobReleaseEligibility(db,jobId,{lockRows:true});
  guard(eligibility.eligible,"OUTBOUND_RELEASE_BLOCKED","Resolve all charges and custody holds before collection.",409);
  const carton=await one<{codes:string[]}>(db,`SELECT ARRAY(SELECT upper(w.code) FROM warehouse_items w
      WHERE w.id=ANY(c.item_ids) AND w.org_id=$4 ORDER BY upper(w.code)) AS codes
    FROM outbound_pick_pack_cartons c WHERE c.id=$1 AND c.job_id=$2 AND c.status='sealed'
      AND upper($3::text) IN (upper(c.carton_no),upper(c.internal_label_code)) FOR UPDATE OF c`,
    [cartonId,jobId,scan.scanned_carton_code,a.org_id]);
  const pickup=await verifyPickup(db,jobId,cartonId,carton.codes.length,new Date(),scan);
  guard(pickup && JSON.stringify(carton.codes.slice().sort())===JSON.stringify(scan.scanned_item_codes?.map(s=>s.toUpperCase()).sort()),
    "PICKUP_AUTHORIZATION_REQUIRED",error,422);
  const ticket=await createMediaUploadUrl(db,staff,image);
  await db.query("UPDATE media_assets SET org_id=$2 WHERE id=$1",[ticket.media_id,a.org_id]);
  await db.query(`INSERT INTO outbound_pickup_uploads(media_id,pass_id,carton_id,issued_by,session_digest)
     VALUES($1,$2,$3,$4,$5)`,[ticket.media_id,pickup.id,cartonId,staff.id,sessionDigest(session)]);
  await audit(db,staff,"authorize_pickup_receipt","media_assets",ticket.media_id,{job_id:jobId,carton_id:cartonId,pass_id:pickup.id});
  return ticket;
}

// Ordinary uploads never gain pickup authority. A scoped upload cannot change
// staff sessions or survive a revoked, superseded, expired or consumed pass.
export async function checkSignatureUpload(db:DB,actor:Actor|null,session:string,mediaId:string) {
  const row=(await db.query<{job_id:string;issued_by:string;session_digest:string}>(`SELECT p.job_id,x.issued_by,x.session_digest
      FROM outbound_pickup_uploads x JOIN outbound_pickup_passes p ON p.id=x.pass_id WHERE x.media_id=$1`,[mediaId])).rows[0];
  if(!row)return;
  guard(actor && actor.id===row.issued_by && row.session_digest===sessionDigest(session),"FORBIDDEN",error,403);
  await authority(db,actor,session,row.job_id);
  const a=await currentPickup(db,row.job_id);
  const valid=a && await db.query(`SELECT FROM outbound_pickup_uploads x JOIN outbound_pickup_passes t ON t.id=x.pass_id
    JOIN outbound_pick_pack_cartons c ON c.id=t.carton_id AND c.job_id=t.job_id AND c.status='sealed'
    JOIN outbound_pickup_appointments a ON a.id=t.appointment_id WHERE x.media_id=$1 AND a.id=$2 AND t.quote_id=$3
      AND t.revision=(SELECT max(revision) FROM outbound_pickup_passes WHERE carton_id=c.id)
      AND a.starts_at<=clock_timestamp() AND a.expires_at>clock_timestamp()
      AND NOT EXISTS(SELECT FROM outbound_pickup_handoffs h WHERE h.carton_id=c.id)`,[mediaId,a.id,a.quote_id]);
  guard(valid?.rowCount,"PICKUP_AUTHORIZATION_REQUIRED",error,422);
}

export async function requireSignatureProof(db:DB,actor:Actor,session:string,cartonId:string,passId:string,
  evidence:string[],handed:Date) {
  guard(session && evidence.length===1,"EVIDENCE_INVALID",error,422);
  await checkSignatureUpload(db,actor,session,evidence[0]!);
  const proof=(await db.query<{original:string;stored:string}>(`SELECT m.sha256 AS original,encode(sha256(f.data),'hex') AS stored
    FROM outbound_pickup_uploads x JOIN media_assets m ON m.id=x.media_id AND m.kind='dispatch'
      AND m.uploaded_by=x.issued_by AND m.status='ready' AND m.shipment_id IS NULL AND m.width>0 AND m.height>0
    JOIN private_files f ON f.key=m.object_key AND f.mime=m.mime AND octet_length(f.data)=m.size_bytes
    WHERE x.pass_id=$1 AND x.carton_id=$2 AND x.media_id=$3 AND x.issued_by=$4 AND x.session_digest=$5
      AND EXISTS(SELECT FROM audit_events e WHERE e.entity_id=x.media_id AND e.entity_type='media_assets'
        AND e.actor_id=x.issued_by AND e.actor_type='staff' AND e.action='complete_media_upload'
        AND e.after->>'sha256'=m.sha256 AND e.at>=x.issued_at AND e.at<=$6)
      AND NOT EXISTS(SELECT FROM outbound_pick_pack_cartons c WHERE m.id=ANY(c.seal_photo_media_ids))
      AND NOT EXISTS(SELECT FROM media_assets other WHERE other.id<>m.id AND other.sha256=m.sha256
        AND other.status='ready' AND other.created_at<x.issued_at)
    FOR UPDATE OF m FOR SHARE OF f`,[passId,cartonId,evidence[0],actor.id,sessionDigest(session),handed])).rows[0];
  guard(proof,"EVIDENCE_INVALID",error,422);
  await lock(db,"pickup-proof:"+proof.stored);
  const reused=await db.query(`SELECT 1 FROM outbound_pickup_signatures WHERE original_sha256=$1 OR stored_sha256=$2`,
    [proof.original,proof.stored]);
  guard(!reused.rowCount,"EVIDENCE_INVALID",error,422);
}
