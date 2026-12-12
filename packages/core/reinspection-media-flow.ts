// A reinspection photo is one private delivery: signed PUT reserves the exact
// original/thumbnail pair. Neither row is readable until both have been read
// back and the current inspector, assignment and completion lease are verified.
import { pool, transaction, type DB } from "../db";
import { audit, guard, hash, idempotent, lock, one, Problem, role, uuid, type Actor } from "./common";
import { assertWarehouseAccess } from "./label-templates";
import { reinspectionShot } from "./report-reinspection";
import { requireReinspectionDispatch } from "./scheduling-dispatch";
import { startWorkerLeaseHeartbeat } from "./worker-lease";
import { assertNoUnsafeLiveFallback } from "./storage-hub";
import { resolveObjectStorageProviderForRead } from "./storage-service";
import {
  processImageBytes, reinspectionTarget, repeatPurpose, storedSourceGeometry,
  verifiedImageBytes, verifyMediaUploadSignature, type ReservedImage,
} from "./media";

type Ticket = {
  id:string; org_id:string; uploaded_by:string; order_id:string; task_id:string; item_id:string;
  kind:string; point_code:string; component:string; package_id:string|null; shot_code:string|null; result_id:string|null;
  sha256:string; size_bytes:number; mime:string; status:string; width:number|null; height:number|null;
  captured_at:Date|null; exif_orientation:number|null; thumb_key:string;
  storage_object_id:string|null; thumb_storage_object_id:string|null;
};
type Target = Awaited<ReturnType<typeof reinspectionTarget>>;
type Image = ReservedImage & {id:string; status:string; verified_sha256:string|null};
type Completion = {scope:string;key:string};
const leaseSeconds = 90;
const stagedKey = (id:string) => "staging/media/"+id;
const objectKey = (target:Target,m:Ticket,kind:string) =>
  (target.instance?.key_prefix ? target.instance.key_prefix+"/" : "")+"private/"+m.org_id+"/"+repeatPurpose+"/"+m.id+"/"+kind;

export async function isReinspectionUpload(id:string) {
  return Boolean((await pool.query(`select 1 from media_assets m
    join report_reinspection_tasks rt on rt.task_id=m.task_id where m.id=$1`,[id])).rowCount);
}

function unchanged(value:unknown): asserts value {
  guard(value,"EVIDENCE_MISMATCH","The reinspection, signed image or private destination changed.",409);
}

// Never rely on the Actor captured before an external call. The dispatch
// advisory lock follows startTask and also serializes handover/lease changes.
async function lockedTicket(db:DB,actor:Actor,session:string,id:string) {
  const wi=await one<{id:string}>(db,`select wi.id from dispatch_work_items wi join media_assets m
    on m.task_id=wi.inspection_task_id where m.id=$1 and m.uploaded_by=$2`,[id,actor.id]);
  await lock(db,"work-item:"+wi.id);
  const current=(await db.query<Actor>(`select u.id,s.kind,null as org,
      array(select role from staff_roles where user_id=u.id for share) roles
    from sessions s join users u on u.id=s.user_id and u.auth_version=s.auth_version
    where u.id=$1 and s.token_hash=$2 and s.kind='staff' and u.status='active'
      and s.revoked_at is null and s.expires_at>clock_timestamp() for share of u,s`,
    [actor.id,session])).rows[0];
  guard(current,"FORBIDDEN","The original staff session is no longer active.",403);
  role(current,"inspector");
  // Serialize a concurrent staff transfer or suspension only while deciding
  // this short transaction, including a replay of a previous receipt.
  const profile=(await db.query<{active:boolean}>(`select employment_status='active' and account_security_status='active' active
    from staff_profiles where user_id=$1 for share`,[current.id])).rows[0];
  guard(!profile || profile.active,"FORBIDDEN","The staff profile is no longer active.",403);
  const m=await one<Ticket>(db,`select m.* from media_assets m
    join report_reinspection_tasks rt on rt.task_id=m.task_id and rt.warehouse_item_id=m.item_id
    join report_correction_cases c on c.id=rt.correction_case_id and c.org_id=m.org_id and c.order_id=m.order_id
    where m.id=$1 and m.uploaded_by=$2 and m.kind='shot' for update of m`,[id,current.id]);
  const task=await one<{warehouse_id:string;revision:number;generation:number;dispatch_status:string;holder:string|null}>(db,
    `select t.warehouse_id,t.revision,wi.execution_generation generation,wi.dispatch_status,wi.current_assignee_id holder
       from inspection_tasks t join dispatch_work_items wi on wi.inspection_task_id=t.id and wi.warehouse_id=t.warehouse_id
       where t.id=$1 and wi.id=$2 for update of wi,t`,[m.task_id,wi.id]);
  await assertWarehouseAccess(db,current,task.warehouse_id);
  if(m.status==="ready") return {m,execution:null};
  guard(m.status==="pending","MEDIA_REJECTED","This media upload was rejected.",422);
  unchanged(await reinspectionShot(db,current,m));
  await requireReinspectionDispatch(db,m.task_id,current);
  const lease=(await db.query<{id:string;valid:boolean}>(`select id,holder_user_id=$2 and execution_generation=$3
      and expires_at>clock_timestamp() valid from task_execution_leases
    where work_item_id=$1 and status='active' for share`,[wi.id,current.id,task.generation])).rows[0];
  // A direct queue claim is 'assigned', not an invented device lease.
  guard(task.holder===current.id && (task.dispatch_status==="assigned" || task.dispatch_status==="in_progress" && lease)
    && (!lease || lease.valid),"STALE_QUEUE_LEASE","The original inspection assignment expired.",409);
  const execution=JSON.stringify([wi.id,task.warehouse_id,task.generation,task.revision,lease?.id??null]);
  return {m,execution};
}

function validatePut(m:Ticket,expires:string,signature:string,sha:string,size:number) {
  verifyMediaUploadSignature(m.id,m.uploaded_by,m.mime,m.size_bytes,m.sha256,expires,signature);
  guard(m.status==="pending","MEDIA_ALREADY_COMPLETED","This upload is no longer pending.",409);
  guard(m.org_id && sha===m.sha256 && size===m.size_bytes && size>0 && size<=25_000_000,
    "MEDIA_CHECKSUM_MISMATCH","Upload the original image without changing its bytes.",422);
}

export async function putReinspectionStaging(actor:Actor,session:string,id:string,expires:string,signature:string,bytes:Buffer) {
  const sha=hash(bytes);
  const first=await transaction(async db=>{
    const ticket=await lockedTicket(db,actor,session,id);
    validatePut(ticket.m,expires,signature,sha,bytes.length);
    return ticket;
  });
  // No transaction, advisory lock or pool connection spans image processing.
  const {thumbData,sourceFormat}=await processImageBytes(bytes);
  const thumbSha=hash(thumbData);
  guard(sourceFormat===(first.m.mime==="image/heic"?"heif":first.m.mime.split("/")[1]),
    "FILE_INVALID","The original image format does not match its declaration.",422);
  return transaction(async db=>{
    const {m,execution}=await lockedTicket(db,actor,session,id);
    validatePut(m,expires,signature,sha,bytes.length);
    unchanged(execution===first.execution && m.mime===first.m.mime);
    await assertNoUnsafeLiveFallback(db);
    const target=await reinspectionTarget(db);
    if(!m.storage_object_id && !m.thumb_storage_object_id) {
      const ids=[uuid(),uuid()];
      for(const i of [0,1]) {
        const kind=i?"thumbnail":"original", mime=i?"image/jpeg":m.mime, size=i?thumbData.length:bytes.length;
        const {instance,provider}=target;
        guard(!instance || (Number(instance.max_file_size_bytes)>=size && instance.allowed_mimes.includes(mime)),
          "FILE_INVALID","The storage instance does not accept this image.",422);
        await db.query(`insert into storage_objects(id,storage_instance_id,storage_provider_key,bucket,object_key,
          org_id,owner_user_id,purpose,visibility,declared_mime,size_bytes,expected_sha256,status,is_immutable,variant_kind,
          parent_object_id,created_by)
          values($1,$2,$3,$4,$5,$6,$7,$8,'private',$9,$10,$11,'uploading',true,$12,$13,$7)`,
          [ids[i],instance?.id??null,provider.providerKey,provider.bucket,objectKey(target,m,kind),m.org_id,actor.id,
            repeatPurpose,mime,size,i?thumbSha:sha,kind,i?ids[0]:null]);
      }
      await db.query("update media_assets set storage_object_id=$2,thumb_storage_object_id=$3 where id=$1",[m.id,...ids]);
    } else {
      const [,thumb]=await pair(db,m,target);
      unchanged(thumb.expected_sha256===thumbSha && Number(thumb.size_bytes)===thumbData.length);
    }
    // Repeating a signed PUT never replaces staging under a running completion.
    await db.query(`insert into private_files(key,data,mime) values($1,$2,$3) on conflict(key) do nothing`,
      [stagedKey(m.id),bytes,m.mime]);
    return {media_id:m.id,staged_bytes:bytes.length};
  });
}

async function pair(db:DB,m:Ticket,target?:Target) {
  guard(m.storage_object_id && m.thumb_storage_object_id,"MEDIA_NOT_READY","Upload the original before completion.",409);
  const images:Image[]=[];
  for(const preview of [false,true]) {
    const kind=preview?"thumbnail":"original";
    const image=await one<Image>(db,`select * from storage_objects where id=$1 and org_id=$2 and purpose=$3
      and visibility='private' and is_immutable and created_by=$4 and owner_user_id=$4
      and variant_kind=$5 and parent_object_id is not distinct from $6::uuid for update`,
      [preview?m.thumb_storage_object_id:m.storage_object_id,m.org_id,repeatPurpose,m.uploaded_by,kind,
        preview?m.storage_object_id:null]);
    unchanged(image.object_key.endsWith("private/"+m.org_id+"/"+repeatPurpose+"/"+m.id+"/"+kind) &&
      image.declared_mime===(preview?"image/jpeg":m.mime) &&
      (preview || image.expected_sha256===m.sha256 && Number(image.size_bytes)===m.size_bytes));
    if(target) {
      unchanged(image.status==="uploading" && image.storage_instance_id===(target.instance?.id??null) &&
        image.storage_provider_key===target.provider.providerKey && image.bucket===target.provider.bucket &&
        image.object_key===objectKey(target,m,kind));
    } else unchanged(image.status==="ready" && image.verified_sha256===image.expected_sha256);
    images.push(image);
  }
  return images;
}

// The session is for this signed PUT, not a general-purpose object upload.
// Only its original owns a private completion token for the pair. Serializing
// claims on the media row covers even requests using different HTTP keys.
async function claim(db:DB,m:Ticket) {
  await db.query(`update storage_upload_sessions set status='expired',updated_at=now() where object_id=$1
    and status='completing' and expires_at<=clock_timestamp()`,[m.storage_object_id]);
  guard(!(await db.query(`select 1 from storage_upload_sessions where object_id=$1 and status in ('open','completing')`,
    [m.storage_object_id])).rowCount,"MEDIA_NOT_READY","This original is already being verified. Retry shortly.",409);
  const token=uuid();
  await db.query(`insert into storage_upload_sessions(id,object_id,upload_mode,status,expires_at,created_by)
    values($1,$2,'presigned_put','completing',clock_timestamp()+make_interval(secs=>$3),$4)`,
    [token,m.storage_object_id,leaseSeconds,m.uploaded_by]);
  return token;
}

async function leaseCurrent(m:Ticket,token:string,action:"check"|"renew"|"complete",db?:DB) {
  const sql=action==="renew"?"update storage_upload_sessions set expires_at=clock_timestamp()+make_interval(secs=>$4),updated_at=now()":
    action==="complete"?"update storage_upload_sessions set status='completed',updated_at=now()":"select 1 from storage_upload_sessions";
  return Boolean((await (db??pool).query(sql+` where id=$1 and object_id=$2 and created_by=$3
    and status='completing' and expires_at>clock_timestamp()`,
    [token,m.storage_object_id,m.uploaded_by,...(action==="renew"?[leaseSeconds]:[])])).rowCount);
}

function requireLease(valid:boolean) {
  guard(valid,"STALE_QUEUE_LEASE","The media completion expired or was taken over. Retry this upload.",409);
}

async function store(target:Target,m:Ticket,token:string,image:Image,bytes:Buffer) {
  unchanged(Number(image.size_bytes)===bytes.length && hash(bytes)===image.expected_sha256);
  requireLease(await leaseCurrent(m,token,"check"));
  const provider=target.provider;
  let head=await provider.headObject(image.object_key);
  let version=head.versionId;
  if(!head.exists) {
    requireLease(await leaseCurrent(m,token,"check"));
    try {
      const created=await provider.putObject(image.object_key,bytes,image.declared_mime,{ifAbsent:true});
      version=created.versionId;
    } catch(error) {
      // A slow earlier attempt can finish after a retry's HEAD. Never overwrite
      // it: only an exact readback below can adopt a conditional-write conflict.
      if(!(error instanceof Problem && error.code==="OBJECT_IMMUTABLE_NO_OVERWRITE")) throw error;
    }
    head=await provider.headObject(image.object_key);
    version??=head.versionId;
  }
  guard(head.exists && head.sizeBytes===bytes.length && (!head.contentType || head.contentType===image.declared_mime)
    && (!version || !head.versionId || version===head.versionId),
    "MEDIA_CHECKSUM_MISMATCH","The stored image size, type or version does not match.",502);
  await verifiedImageBytes(provider,{...image,object_version_id:version});
  return version;
}

function samePair(current:Image[],prepared:Image[]) {
  unchanged(current.length===prepared.length);
  for(const [i,row] of current.entries()) {
    const expected=prepared[i];
    unchanged(row.id===expected.id && row.expected_sha256===expected.expected_sha256 &&
      row.size_bytes===expected.size_bytes && row.object_key===expected.object_key &&
      row.storage_instance_id===expected.storage_instance_id && row.storage_provider_key===expected.storage_provider_key &&
      row.bucket===expected.bucket && row.declared_mime===expected.declared_mime &&
      row.object_version_id===expected.object_version_id);
  }
}

export async function completeReinspectionUpload(actor:Actor,session:string,id:string,request:Completion) {
  const prepared=await transaction(async db=>{
    const {m,execution}=await lockedTicket(db,actor,session,id);
    if(m.status==="ready") {
      // A cached response is not evidence that both stored variants are
      // still available. Historical receipts with no object binding stay local.
      const images=m.storage_object_id || m.thumb_storage_object_id ? await pair(db,m) : [];
      const readers=[];
      for(const image of images) {
        const {provider}=await resolveObjectStorageProviderForRead(db,image);
        unchanged(image.bucket===provider.bucket && image.storage_provider_key===provider.providerKey);
        readers.push({provider,image});
      }
      return {kind:"replay",m,images,readers} as const;
    }
    const target=await reinspectionTarget(db);
    const images=await pair(db,m,target);
    const token=await claim(db,m);
    return {kind:"new",m,execution,target,images,token} as const;
  });
  if(prepared.kind==="replay") {
    for(const {provider,image} of prepared.readers) await verifiedImageBytes(provider,image);
    return transaction(async db=>{
      await lock(db,request.scope+":"+request.key);
      const {m}=await lockedTicket(db,actor,session,id);
      unchanged(m.status==="ready" && m.org_id===prepared.m.org_id && m.task_id===prepared.m.task_id &&
        m.sha256===prepared.m.sha256 && m.storage_object_id===prepared.m.storage_object_id &&
        m.thumb_storage_object_id===prepared.m.thumb_storage_object_id);
      if(prepared.images.length) samePair(await pair(db,m),prepared.images);
      const geometry=await storedSourceGeometry(db,m);
      return idempotent(db,request.scope,request.key,{},async()=>({
        id:m.id,status:"ready",mime:m.mime,sha256:m.sha256,width:m.width,height:m.height,
        thumb_key:m.thumb_key,captured_at:m.captured_at,...geometry,
      }));
    });
  }
  const {m,execution,target,images,token}=prepared;
  const stop=startWorkerLeaseHeartbeat(leaseSeconds,()=>leaseCurrent(m,token,"renew"));
  try {
    const staged=await one<{data:Buffer}>(pool,"select data from private_files where key=$1 and mime=$2",[stagedKey(id),m.mime]);
    guard(staged.data.length===m.size_bytes && hash(staged.data)===m.sha256,
      "MEDIA_CHECKSUM_MISMATCH","The staged original does not match the authorized image.",422);
    const {thumbData,native,capturedAt}=await processImageBytes(staged.data);
    const versions=[await store(target,m,token,images[0],staged.data),await store(target,m,token,images[1],thumbData)];
    return await transaction(async db=>{
      await lock(db,request.scope+":"+request.key);
      const latest=await lockedTicket(db,actor,session,id);
      requireLease(await leaseCurrent(m,token,"check",db));
      unchanged(latest.m.status==="pending" && latest.execution===execution && latest.m.task_id===m.task_id &&
        latest.m.org_id===m.org_id && latest.m.item_id===m.item_id && latest.m.order_id===m.order_id &&
        latest.m.component===m.component && latest.m.point_code===m.point_code);
      const current=await pair(db,latest.m,await reinspectionTarget(db));
      samePair(current,images);
      requireLease(await leaseCurrent(m,token,"complete",db));
      return idempotent(db,request.scope,request.key,{},async()=>{
        for(const [i,row] of current.entries()) {
          await db.query(`update storage_objects set status='ready',verified_sha256=expected_sha256,
            detected_mime=declared_mime,object_version_id=$2,verified_at=now(),updated_at=now() where id=$1`,[row.id,versions[i]]);
        }
        const receipt=await one(db,`update media_assets set status='ready',width=$2,height=$3,exif_orientation=$4,
          captured_at=coalesce($5,captured_at) where id=$1 and status='pending'
          returning id,status,sha256,width,height,thumb_key,captured_at`,
          [id,native.width,native.height,native.exif_orientation,capturedAt]);
        unchanged((await db.query("delete from private_files where key=$1",[stagedKey(id)])).rowCount===1);
        await audit(db,actor,"complete_media_upload","media_assets",id,{sha256:m.sha256,...native});
        return {...receipt,...native};
      });
    });
  } catch(error) {
    // Keep both reservations and staging. On a lost acknowledgement the next
    // attempt checks the exact same keys, even if both writes already landed.
    await pool.query(`update storage_upload_sessions set status='aborted',updated_at=now()
      where id=$1 and object_id=$2 and status='completing'`,[token,m.storage_object_id]).catch(()=>{});
    throw error;
  } finally { await stop(); }
}
