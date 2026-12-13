import { isDeepStrictEqual } from "node:util";
import { transaction, type DB } from "../db";
import { verifyReportDownload } from "./auth";
import { audit, guard, hash, Problem, type Actor } from "./common";
import { LEGACY_REPORT_RENDERER, readReport } from "./inspection";
import type { ObjectStorageProvider } from "./object-storage";
import { resolveObjectStorageProviderForRead } from "./storage-service";

const pdf = "application/pdf";
function verified(condition:unknown): asserts condition {
  guard(condition,"ARTIFACT_INTEGRITY_MISMATCH","The published PDF could not be verified.",502);
}

export function requirePublishedPdf(key:unknown, digest:unknown) {
  verified(typeof key==="string" && key.trim() && typeof digest==="string" && /^[a-f0-9]{64}$/.test(digest));
  return digest;
}

type Migrated = {
  storage_object_id:string; storage_instance_id:string; storage_provider_key:string;
  bucket:string; object_key:string; object_version_id:string|null; size_bytes:string; migration_job_id:string;
};
type Ticket = { orderId:string; version:number; expires:string; signature:string };

async function authorize(db:DB,actor:Actor,ticket:Ticket) {
  const report=await readReport(db,actor,ticket.orderId,ticket.version);
  verifyReportDownload(actor.id,report.id,ticket.expires,ticket.signature);
  const sha=requirePublishedPdf(report.pdf_key,report.pdf_sha256);
  // Only the pre-candidate v2 renderer may rely on the frozen publication alone.
  // v3 and v4 advance once on approval and once on publication. Never infer
  // that an unknown renderer predates QA, even if the served bytes match.
  // A retained local copy is eligible ONLY if there is no switched pointer.
  const binding=(await db.query<Migrated & {migrated:boolean}>(`
    select p.legacy_key is not null as migrated,p.storage_object_id,p.migration_job_id,
           s.storage_instance_id,s.storage_provider_key,s.bucket,s.object_key,s.object_version_id,s.size_bytes::text
    from report_versions v
    left join legacy_file_storage_pointers p on p.legacy_key=v.pdf_key
    left join storage_objects s on s.id=p.storage_object_id
    left join storage_instances si on si.id=s.storage_instance_id
    left join storage_migration_jobs j on j.id=p.migration_job_id
    left join storage_migration_items i on i.job_id=j.id and i.source_key=p.legacy_key
    where v.id=$1 and v.pdf_sha256=$2 and v.state in ('published','superseded')
      and (
        (v.renderer_version='pdf-lib-v2' and not exists (
          select 1 from legacy_report_candidates c where c.version_id=v.id))
        or (v.renderer_version in ('pdf-lib-v3-reviewed',$3) and exists (
          select 1 from legacy_report_candidates c
          join legacy_report_candidate_reads seen on seen.candidate_id=c.id and seen.reviewer_id=v.reviewed_by
          where c.version_id=v.id and c.revision=v.revision-2
            and c.renderer_version=v.renderer_version and c.pdf_sha256=v.pdf_sha256
            and encode(sha256(c.pdf_bytes),'hex')=v.pdf_sha256)))
      and (p.legacy_key is null or (
        p.verified_sha256=$2 and j.status='completed' and j.phase in ('switch','contract')
        and i.source_table='private_files' and i.status='verified' and i.source_mime='application/pdf'
        and i.source_sha256=$2 and i.verified_sha256=$2 and i.source_size_bytes=s.size_bytes
        and i.target_object_id=s.id and i.target_object_key=s.object_key
        and i.target_version_id is not distinct from s.object_version_id
        and si.id=j.target_instance_id and si.allow_reads and si.instance_key=s.storage_provider_key and si.bucket=s.bucket
        and s.status='ready' and s.is_immutable and s.visibility='private' and s.purpose='legacy_migration'
        and s.variant_kind='original' and s.original_filename=p.legacy_key and (s.org_id is null or s.org_id=$4)
        and s.declared_mime='application/pdf' and coalesce(s.detected_mime,s.declared_mime)='application/pdf'
        and s.expected_sha256=$2 and s.verified_sha256=$2))`,
    [report.id,sha,LEGACY_REPORT_RENDERER,actor.org])).rows[0];
  verified(binding);
  return {id:report.id,version:report.version,number:report.snapshot.report_no,key:report.pdf_key,sha,
    target:binding.migrated ? binding : null};
}

function storageUnavailable():never {
  // Provider errors may include object keys or instance details.
  throw new Problem("REPORT_UNAVAILABLE","The published PDF is temporarily unavailable.",502);
}

async function readMigrated(provider:ObjectStorageProvider,target:Migrated) {
  const size=Number(target.size_bytes);
  verified(Number.isSafeInteger(size) && size>0);
  const stream=await provider.getObjectStream(target.object_key).catch(storageUnavailable);
  const reader=stream.body.getReader();
  const chunks:Uint8Array[]=[];
  let received=0;
  try {
    verified(stream.status===200 && !stream.contentRange && stream.contentType===pdf &&
      stream.versionId===target.object_version_id && (stream.contentLength===null || stream.contentLength===size));
    while (true) {
      const {done,value}=await reader.read().catch(storageUnavailable);
      if (done) break;
      received+=value.byteLength;
      verified(received<=size);
      chunks.push(value);
    }
    verified(received===size);
    return Buffer.concat(chunks,received);
  } finally {
    await reader.cancel().catch(()=>undefined);
    reader.releaseLock();
  }
}

export async function readSignedLegacyPdf(actor:Actor,ticket:Ticket,currentActor:()=>Promise<Actor|null>) {
  const {source,load}=await transaction(async db=>{
    const source=await authorize(db,actor,ticket);
    const target=source.target;
    if (target) {
      const {provider}=await resolveObjectStorageProviderForRead(db,target).catch(storageUnavailable);
      verified(provider.providerKey===target.storage_provider_key && provider.bucket===target.bucket);
      return {source,load:()=>readMigrated(provider,target)};
    }
    const local=(await db.query<{data:Buffer}>(
      "select data from private_files where key=$1 and mime=$2",[source.key,pdf])).rows[0];
    verified(local);
    return {source,load:async()=>local.data};
  });

  // No open transaction or signed redirect while a remote transfer is running.
  const data=await load();
  verified(data.subarray(0,5).equals(Buffer.from("%PDF-")) && hash(data)===source.sha);
  const fresh=await currentActor();
  guard(fresh && fresh.kind==="customer" && fresh.id===actor.id && fresh.org===actor.org,
    "FORBIDDEN","Sign in again to download this report.",403);
  await transaction(async db=>{
    verified(isDeepStrictEqual(await authorize(db,fresh,ticket),source));
    await audit(db,fresh,"download_report","report_versions",source.id,{version:source.version,sha256:source.sha});
  });
  return {data,mime:pdf,reportCode:source.number,version:source.version};
}
