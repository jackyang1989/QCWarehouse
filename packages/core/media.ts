import { assignedCommercialPhotos } from "./commercial-photo";
import { reinspectionShot } from "./report-reinspection";
import { createHmac, timingSafeEqual } from "node:crypto";
import sharp from "sharp";
import { z } from "zod";
import { pool, type DB } from "../db";
import { appOrigin } from "./auth";
import { Problem, audit, guard, hash, one, organization, role, uuid, type Actor } from "./common";
import { canReadCasePhoto } from "./tickets";
import { pendingIntakeClaimSql } from "./intake";
import { assertNoUnsafeLiveFallback, resolveConfiguredWriteProvider } from "./storage-hub";
import { detectMimeFromMagicBytes, getRuntimeObjectStorageProvider, resolveObjectStorageProviderForRead } from "./storage-service";
import type { ObjectStorageProvider } from "./object-storage";
import { readLegacyCompatibleBinary } from "./media-center";
import { assertWarehouseAccess, resolveScopedWarehouses } from "./label-templates";
import { computeEffectiveStaffPermissions, requireStaffPermission } from "./rbac-admin";
import { requireLiveStaffSession } from "./staff-session-read";
import { evaluateOutboundJobReleaseEligibility } from "./outbound-packing";

export const mediaKindSchema = z.enum([
  "intake_outer",
  "intake_open",
  "shot",
  "commercial_photo",
  "defect",
  "attachment",
  "label_photo",
  "dispatch",
]);

export const mediaMimeSchema = z.enum([
  "image/jpeg",
  "image/png",
  "image/webp",
  "image/heic",
  "application/pdf",
]);

export function isPdfBytes(bytes: Buffer): boolean {
  return bytes.length >= 5 && bytes.subarray(0, 5).toString("ascii") === "%PDF-";
}

export function validatePdfBytes(bytes: Buffer): void {
  guard(isPdfBytes(bytes), "FILE_INVALID", "Upload a valid PDF file (%PDF- header required).", 422);
  guard(bytes.length >= 32 && bytes.length <= 15_000_000, "FILE_INVALID", "PDF must be between 32 bytes and 15 MB.", 422);
  guard(!bytes.includes(Buffer.from("/Encrypt")), "PDF_ENCRYPTED", "Password-protected or encrypted PDFs are not supported.", 422);
  const tail = bytes.subarray(Math.max(0, bytes.length - 1024));
  guard(tail.includes(Buffer.from("%%EOF")), "PDF_CORRUPT", "Uploaded PDF appears truncated or corrupt.", 422);
}

export const uploadUrlInputSchema = z.object({
  kind: mediaKindSchema,
  mime: mediaMimeSchema,
  size_bytes: z.number().int().min(1).max(25_000_000),
  sha256: z.string().regex(/^[a-f0-9]{64}$/i).transform(v => v.toLowerCase()),
  order_id: z.string().uuid().optional(),
  package_id: z.string().uuid().optional(),
  task_id: z.string().uuid().optional(),
  item_id: z.string().uuid().optional(),
  component: z.string().trim().min(1).max(64).optional(),
  shot_code: z.string().trim().min(1).max(64).optional(),
  point_code: z.string().trim().min(1).max(64).optional(),
  result_id: z.string().uuid().optional(),
});

function mediaPepper() {
  const value = process.env.AUTH_OTP_PEPPER;
  guard(value && value.length >= 32, "AUTH_UNAVAILABLE", "Authentication configuration is incomplete.", 503);
  return value;
}

export function mediaUploadSignature(
  mediaId: string,
  uploaderId: string,
  mime: string,
  sizeBytes: number,
  sha256: string,
  expires: number
) {
  return createHmac("sha256", mediaPepper())
    .update(`media-put:${mediaId}:${uploaderId}:${mime}:${sizeBytes}:${sha256}:${expires}`)
    .digest("base64url");
}

export function verifyMediaUploadSignature(
  mediaId: string,
  uploaderId: string,
  mime: string,
  sizeBytes: number,
  sha256: string,
  expiry: string,
  signature: string
) {
  const expires = Number(expiry);
  const expected = mediaUploadSignature(mediaId, uploaderId, mime, sizeBytes, sha256, expires);
  guard(
    Number.isSafeInteger(expires) &&
      expires > Date.now() &&
      /^[A-Za-z0-9_-]{43}$/.test(signature) &&
      timingSafeEqual(Buffer.from(signature), Buffer.from(expected)),
    "UPLOAD_URL_EXPIRED",
    "The upload link has expired or is invalid.",
    403
  );
}

export function mediaReadSignature(actorId: string, mediaId: string, variant: "original" | "thumb", expires: number) {
  return createHmac("sha256", mediaPepper())
    .update(`media-read:${actorId}:${mediaId}:${variant}:${expires}`)
    .digest("base64url");
}

export function verifyMediaReadSignature(
  actorId: string,
  mediaId: string,
  variant: "original" | "thumb",
  expiry: string,
  signature: string
) {
  const expires = Number(expiry);
  const expected = mediaReadSignature(actorId, mediaId, variant, expires);
  guard(
    Number.isSafeInteger(expires) &&
      expires > Date.now() &&
      /^[A-Za-z0-9_-]{43}$/.test(signature) &&
      timingSafeEqual(Buffer.from(signature), Buffer.from(expected)),
    "DOWNLOAD_EXPIRED",
    "Request a new media access link.",
    403
  );
}

function parseExifDate(exifBuffer?: Buffer): Date | null {
  if (!exifBuffer) return null;
  const raw = exifBuffer.toString("latin1");
  const match = raw.match(/\b(20\d{2}):([01]\d):([0-3]\d) ([0-2]\d):([0-5]\d):([0-5]\d)\b/);
  if (!match) return null;
  const iso = `${match[1]}-${match[2]}-${match[3]}T${match[4]}:${match[5]}:${match[6]}Z`;
  const parsed = new Date(iso);
  return Number.isNaN(parsed.getTime()) ? null : parsed;
}

type EvidenceImageGeometry={width:number;height:number;exif_orientation:number|null;
  display_width:number;display_height:number;thumbnail_width:number;thumbnail_height:number};

function sourceGeometry(width:number,height:number,orientation:number|null,thumbWidth:number,thumbHeight:number):EvidenceImageGeometry {
  const swap=orientation!==null && orientation>=5 && orientation<=8;
  return {width,height,exif_orientation:orientation,display_width:swap?height:width,display_height:swap?width:height,
    thumbnail_width:thumbWidth,thumbnail_height:thumbHeight};
}

// Keep the original coordinate frame and its display/thumbnail sizes separate.
// Use the immutable completion receipt for the actual derivative dimensions;
// no assumptions or retroactive metadata about old media.
export async function storedSourceGeometry(db:DB,m:{id:string;kind:string;task_id:string|null;storage_object_id:string|null;
  sha256:string;width:number|null;height:number|null;exif_orientation:number|null}) {
  if(!m.task_id || m.kind!=="shot" || !m.storage_object_id || !m.width || !m.height) return {};
  const receipt=(await db.query<{w:number;h:number}>(`select (a.after->>'thumbnail_width')::int w,
      (a.after->>'thumbnail_height')::int h from audit_events a
      where a.entity_id=$1 and a.entity_type='media_assets' and a.action='complete_media_upload'
        and a.after->>'sha256'=$2 and a.after ? 'thumbnail_width' and a.after ? 'thumbnail_height'
      order by a.at desc,a.id desc limit 1`,[m.id,m.sha256])).rows[0];
  if(!receipt) return {};
  return sourceGeometry(m.width,m.height,m.exif_orientation,receipt.w,receipt.h);
}

export async function processImageBytes(bytes: Buffer) {
  let fullData: Buffer;
  let thumbData: Buffer;
  let width: number | null = null;
  let height: number | null = null;
  let capturedAt: Date | null = null;
  let sourceFormat: string | undefined;
  let native:EvidenceImageGeometry;
  try {
    const base = sharp(bytes, { limitInputPixels: 30_000_000 });
    const meta = await base.metadata();
    capturedAt = parseExifDate(meta.exif);
    sourceFormat = meta.format;
    const fullResult = await sharp(bytes, { limitInputPixels: 30_000_000 })
      .rotate()
      .resize({ width: 2400, height: 2400, fit: "inside", withoutEnlargement: true })
      .jpeg({ quality: 86 })
      .toBuffer({ resolveWithObject: true });
    fullData = fullResult.data;
    width = fullResult.info.width ?? meta.width ?? null;
    height = fullResult.info.height ?? meta.height ?? null;
    const preview = await sharp(fullData, { limitInputPixels: 30_000_000 })
      .resize({ width: 800, height: 800, fit: "inside", withoutEnlargement: true })
      .jpeg({ quality: 82 })
      .toBuffer({resolveWithObject:true});
    thumbData=preview.data;
    const orientation=meta.orientation;
    native=sourceGeometry(meta.width,meta.height,
      orientation && orientation>=1 && orientation<=8 ? orientation : null,preview.info.width,preview.info.height);
  } catch {
    throw new Problem("FILE_INVALID", "Upload a valid raster image.", 422);
  }
  return { fullData, thumbData, width, height, capturedAt, sourceFormat, native };
}

export const repeatPurpose="report_reinspection_photo";

export async function reinspectionTarget(db:DB) {
  const configured=await resolveConfiguredWriteProvider(db,{visibilityScope:"private_evidence",purpose:repeatPurpose});
  const provider=configured?.provider ?? (process.env.NODE_ENV==="test"?getRuntimeObjectStorageProvider():null);
  guard(provider,"PRODUCTION_OBJECT_STORAGE_REQUIRED","Verified private storage is required for reinspection.",503);
  return {provider,instance:configured?.instance??null};
}

export type ReservedImage={ storage_instance_id:string|null; storage_provider_key:string; bucket:string;
  object_key:string; expected_sha256:string; declared_mime:string; size_bytes:string; object_version_id:string|null };

export async function verifiedImageBytes(provider:ObjectStorageProvider, image:ReservedImage) {
  const response=await provider.getObjectStream(image.object_key);
  const size=Number(image.size_bytes);
  const invalid="The stored reinspection image is not the verified original.";
  guard(response.status===200 && size>0 && size<=25_000_000 &&
    (response.contentLength===null || response.contentLength===size) &&
    (!image.object_version_id || !response.versionId || image.object_version_id===response.versionId),
    "MEDIA_CHECKSUM_MISMATCH",invalid,502);
  const reader=response.body.getReader();
  const data=Buffer.alloc(size);
  let offset=0;
  try {
    for(;;) {
      const {done,value}=await reader.read();
      if(done)break;
      if(offset+value.length>size) {await reader.cancel();throw new Problem("MEDIA_CHECKSUM_MISMATCH",invalid,502);}
      data.set(value,offset);offset+=value.length;
    }
  } finally { reader.releaseLock(); }
  guard(offset===size && hash(data)===image.expected_sha256 && detectMimeFromMagicBytes(data)===image.declared_mime,
    "MEDIA_CHECKSUM_MISMATCH",invalid,502);
  return data;
}

export async function createMediaUploadUrl(
  db: DB,
  actor: Actor,
  input: z.infer<typeof uploadUrlInputSchema>
) {
  return issueMediaUploadUrl(db,actor,input);
}

// Only called after live scan and credential verification. This is not an
// option on the generic upload DTO. Derive scope from the specific current
// pass, never a caller-supplied organization, warehouse or permission flag.
export async function createPickupMediaUploadUrl(db:DB,actor:Actor,session:string,
  scope:{jobId:string;cartonId:string;passId:string},input:z.infer<typeof uploadUrlInputSchema>) {
  const image=uploadUrlInputSchema.pick({kind:true,mime:true,size_bytes:true,sha256:true}).strict().parse(input);
  guard(actor.kind==="staff" && image.kind==="dispatch" && image.mime.startsWith("image/"),
    "FORBIDDEN","A verified pickup image is required.",403);
  const live=await requireLiveStaffSession(db,actor.id,session);
  await requireStaffPermission(db,live,"logistics.handover");
  const target=await one<{org_id:string;warehouse_id:string}>(db,`
    SELECT j.org_id,j.warehouse_id FROM outbound_pickup_passes p
    JOIN outbound_pickup_appointments a ON a.id=p.appointment_id AND a.job_id=p.job_id
    JOIN outbound_pick_pack_jobs j ON j.id=p.job_id AND j.active_quote_version_id=p.quote_id
      AND j.org_id=a.org_id AND j.warehouse_id=a.warehouse_id AND j.created_by=p.customer_id
    JOIN outbound_pick_pack_cartons c ON c.id=p.carton_id AND c.job_id=j.id AND c.status='sealed'
    WHERE p.id=$1 AND p.job_id=$2 AND p.carton_id=$3 AND p.action='issue'
      AND a.starts_at<=clock_timestamp() AND a.expires_at>clock_timestamp()
      AND NOT EXISTS(SELECT FROM outbound_pickup_appointments n WHERE n.job_id=j.id AND n.revision>a.revision)
      AND NOT EXISTS(SELECT FROM outbound_pickup_passes n WHERE n.carton_id=c.id AND n.revision>p.revision)
      AND NOT EXISTS(SELECT FROM outbound_pickup_handoffs h WHERE h.carton_id=c.id)`,
    [scope.passId,scope.jobId,scope.cartonId]);
  await assertWarehouseAccess(db,live,target.warehouse_id);
  return issueMediaUploadUrl(db,live,image,target.org_id);
}

async function issueMediaUploadUrl(
  db: DB,
  actor: Actor,
  input: z.infer<typeof uploadUrlInputSchema>,
  verifiedPickupOrg?:string,
) {
  await assertNoUnsafeLiveFallback(db);
  guard(input.mime !== "application/pdf" || input.kind === "attachment", "FILE_INVALID", "PDF uploads are only supported for attachments and purchase evidence.", 422);
  let org: string | null = actor.kind === "customer" ? organization(actor) : null;
  if (actor.kind === "customer") {
    guard(input.kind === "attachment", "FORBIDDEN", "Only customer attachments can be uploaded.", 403);
    guard(!input.package_id && !input.task_id && !input.result_id, "FORBIDDEN", "Invalid upload scope for customer.", 403);
    if (input.order_id) {
      const ord = await one<{ org_id: string }>(db, "select org_id from orders where id=$1", [input.order_id]);
      guard(ord.org_id === org, "NOT_FOUND", "Order not found.", 404);
    }
    if (input.item_id) {
      const item = await one<{ org_id: string | null }>(db, "select org_id from warehouse_items where id=$1", [input.item_id]);
      guard(item.org_id === org, "NOT_FOUND", "Item not found.", 404);
    }
  } else {
    if(verifiedPickupOrg) {
      org=verifiedPickupOrg;
    } else if (input.kind === "attachment") {
      role(actor, "receiver", "inspector", "warehouse_admin", "support", "finance", "super_admin");
    } else if (input.kind === "label_photo") {
      role(actor, "receiver", "inspector", "warehouse_admin", "support", "super_admin");
    } else {
      role(actor, "receiver", "inspector", "warehouse_admin", "super_admin");
    }
    const rate = await one<{ n: number }>(
      db,
      "select count(*)::int n from audit_events where actor_id=$1 and action='issue_media_upload_url' and at>now()-interval '1 minute'",
      [actor.id]
    );
    guard(rate.n < 60, "UPLOAD_RATE_LIMIT", "Too many upload requests. Wait a moment and retry.", 429);
    if (input.order_id) {
      const ord = await one<{ org_id: string }>(db, "select org_id from orders where id=$1", [input.order_id]);
      org = org ?? ord.org_id;
      guard(org === ord.org_id, "EVIDENCE_MISMATCH", "Order scope does not match.", 422);
    }
    if (input.package_id) {
      const pkg = await one<{ org_id: string | null }>(db, "select org_id from packages where id=$1", [input.package_id]);
      if (pkg.org_id) {
        org = org ?? pkg.org_id;
        guard(org === pkg.org_id, "EVIDENCE_MISMATCH", "Package scope does not match.", 422);
      }
    }
    if (input.task_id) {
      const t = await one<{ org_id: string }>(
        db,
        "select l.org_id from inspection_tasks t join order_lines l on l.id=t.order_line_id where t.id=$1",
        [input.task_id]
      );
      org = org ?? t.org_id;
      guard(org === t.org_id, "EVIDENCE_MISMATCH", "Task scope does not match.", 422);
    }
    if (input.item_id) {
      const item = await one<{ org_id: string | null }>(db, "select org_id from warehouse_items where id=$1", [input.item_id]);
      if (item.org_id) {
        org = org ?? item.org_id;
        guard(org === item.org_id, "EVIDENCE_MISMATCH", "Item scope does not match.", 422);
      }
    }
  }

  const recheck=await reinspectionShot(db,actor,input);
  if(recheck) await reinspectionTarget(db);
  if (input.kind === "commercial_photo") {
    role(actor,"inspector");
    guard(input.task_id && input.item_id && input.component === "main" && !input.shot_code && !input.point_code && !input.result_id && !input.package_id,
      "EVIDENCE_MISMATCH", "Upload a photography original to its assigned item task before binding it to a purchased slot.", 422);
    const task = await one(db,`SELECT t.state,t.assignee_id,t.compiled_modules,o.commerce_cart_id,
        l.attributes AS line_attributes,a.item_id
      FROM inspection_tasks t JOIN order_lines l ON l.id=t.order_line_id JOIN orders o ON o.id=l.order_id
      JOIN order_line_item_links a ON a.id=t.assignment_id AND a.unlinked_at IS NULL WHERE t.id=$1`, [input.task_id]);
    guard(task.assignee_id === actor.id && task.state === "IN_PROGRESS" && task.item_id === input.item_id && assignedCommercialPhotos(task).length,
      "EVIDENCE_MISMATCH", "The task and actual item must have assigned photography coverage.", 422);
  }

  const id = uuid();
  const objectKey = "media/" + id;
  const thumbKey = "thumb/" + id;
  await db.query(
    `insert into media_assets(
       id, org_id, order_id, item_id, package_id, task_id, kind,
       component, shot_code, point_code, result_id,
       object_key, thumb_key, mime, size_bytes, sha256, status, uploaded_by
     ) values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,'pending',$17)`,
    [
      id,
      org,
      recheck?.order_id ?? input.order_id ?? null,
      recheck?.item_id ?? input.item_id ?? null,
      input.package_id ?? null,
      input.task_id ?? null,
      input.kind,
      input.component ?? null,
      input.shot_code ?? null,
      input.point_code ?? null,
      input.result_id ?? null,
      objectKey,
      thumbKey,
      input.mime,
      input.size_bytes,
      input.sha256,
      actor.id,
    ]
  );
  await audit(db, actor, "issue_media_upload_url", "media_assets", id, {
    kind: input.kind,
    mime: input.mime,
    size_bytes: input.size_bytes,
  });

  const expires = Date.now() + 10 * 60_000;
  const sig = mediaUploadSignature(id, actor.id, input.mime, input.size_bytes, input.sha256, expires);
  const query = new URLSearchParams({ expires: String(expires), sig });
  return {
    media_id: id,
    upload_url: `${appOrigin()}/api/v1/media/${id}/put?${query}`,
    expires_at: new Date(expires).toISOString(),
  };
}

export async function putMediaStaging(
  db: DB,
  mediaId: string,
  expiresStr: string,
  sig: string,
  bytes: Buffer
) {
  await assertNoUnsafeLiveFallback(db);
  const m = await one<{
    id: string;
    uploaded_by: string;
    mime: string;
    size_bytes: number;
    sha256: string;
    status: string;
    org_id:string|null;
    storage_object_id:string|null;
    thumb_storage_object_id:string|null;
    reinspection:boolean;
  }>(db, `select m.id,m.uploaded_by,m.mime,m.size_bytes,m.sha256,m.status,m.org_id,m.storage_object_id,
        m.thumb_storage_object_id,exists(select 1 from report_reinspection_tasks rt where rt.task_id=m.task_id) reinspection
      from media_assets m where m.id=$1 for update`, [mediaId]);
  verifyMediaUploadSignature(mediaId, m.uploaded_by, m.mime, m.size_bytes, m.sha256, expiresStr, sig);
  guard(m.status === "pending", "MEDIA_ALREADY_COMPLETED", "This media upload is already completed or rejected.", 409);
  guard(bytes.length > 0 && bytes.length <= 25_000_000, "FILE_INVALID", "Upload a file up to 25 MB.", 422);

  guard(!m.reinspection,"EVIDENCE_MISMATCH","Use the reserved reinspection upload.",409);
  const stagingKey = "staging/media/" + mediaId;
  await db.query(
    `insert into private_files(key,data,mime) values($1,$2,$3)
     on conflict(key) do update set data=excluded.data,mime=excluded.mime,created_at=now()`,
    [stagingKey, bytes, m.mime]
  );
  return { media_id: mediaId, staged_bytes: bytes.length };
}

export async function completeMediaUpload(db: DB, actor: Actor, mediaId: string) {
  const m = await one<{
    org_id:string|null; reinspection:boolean; exif_orientation:number|null;
    task_id:string|null; item_id:string|null; order_id:string|null; component:string|null;
    point_code:string|null; shot_code:string|null; result_id:string|null; package_id:string|null;
    id: string;
    kind: string;
    uploaded_by: string;
    object_key: string;
    thumb_key: string | null;
    storage_object_id: string | null;
    thumb_storage_object_id: string | null;
    mime: string;
    size_bytes: number;
    sha256: string;
    status: string;
    width: number | null;
    height: number | null;
    captured_at: Date | null;
  }>(db, `select m.*,exists(select 1 from report_reinspection_tasks rt where rt.task_id=m.task_id) reinspection
      from media_assets m where m.id=$1 and m.uploaded_by=$2`, [mediaId, actor.id]);
  guard(!m.reinspection,"EVIDENCE_MISMATCH","Use the reserved reinspection upload.",409);

  if (m.status === "ready") {
    return {
      id: m.id,
      status: "ready",
      mime: m.mime,
      sha256: m.sha256,
      width: m.width,
      height: m.height,
      thumb_key: m.thumb_key,
      captured_at: m.captured_at,
      ...await storedSourceGeometry(db,m),
    };
  }
  guard(m.status === "pending", "MEDIA_REJECTED", "This media upload was rejected.", 422);

  const stagingKey = "staging/media/" + mediaId;
  const staged = (await db.query<{ data: Buffer }>("select data from private_files where key=$1", [stagingKey])).rows[0];
  guard(staged, "MEDIA_NOT_READY", "Upload the file bytes before completing.", 409);

  const actualSha = hash(staged.data);
  if (actualSha !== m.sha256 || staged.data.length !== m.size_bytes) {
    await pool.query("delete from private_files where key=$1", [stagingKey]);
    await pool.query("update media_assets set status='rejected' where id=$1", [mediaId]);
    throw new Problem("MEDIA_CHECKSUM_MISMATCH", "Uploaded file sha256 or byte length does not match declaration.", 422);
  }

  if (m.mime === "application/pdf" || isPdfBytes(staged.data)) {
    try {
      guard(m.mime === "application/pdf" && isPdfBytes(staged.data), "FILE_INVALID", "Uploaded bytes do not match declared MIME type.", 422);
      guard(m.kind === "attachment", "FILE_INVALID", "PDF uploads are only allowed for attachments.", 422);
      validatePdfBytes(staged.data);
    } catch (err) {
      await pool.query("delete from private_files where key=$1", [stagingKey]);
      await pool.query("update media_assets set status='rejected' where id=$1", [mediaId]);
      throw err;
    }
    await db.query(
      `insert into private_files(key,data,mime) values($1,$2,'application/pdf')
       on conflict(key) do update set data=excluded.data,mime=excluded.mime`,
      [m.object_key, staged.data]
    );
    await db.query("delete from private_files where key=$1", [stagingKey]);
    const updatedPdf = await one<{
      id: string;
      status: string;
      mime: string;
      sha256: string;
      width: number | null;
      height: number | null;
      thumb_key: string | null;
      captured_at: Date | null;
    }>(
      db,
      `update media_assets
       set status='ready', mime='application/pdf', size_bytes=$2, width=null, height=null, thumb_key=null
       where id=$1
       returning id, status, mime, sha256, width, height, thumb_key, captured_at`,
      [mediaId, staged.data.length]
    );
    await audit(db, actor, "complete_media_upload", "media_assets", mediaId, {
      sha256: m.sha256,
      mime: "application/pdf",
      size_bytes: staged.data.length,
    });
    return updatedPdf;
  }

  const original = m.kind === "commercial_photo";
  let processed: Awaited<ReturnType<typeof processImageBytes>>;
  try {
    processed = await processImageBytes(staged.data);
    if (original) {
      const expectedFormat = m.mime === "image/heic" ? "heif" : m.mime.split("/")[1];
      guard(processed.sourceFormat === expectedFormat,"FILE_INVALID","Photography original bytes must match the declared image format.",422);
    }
  } catch (err) {
    await pool.query("delete from private_files where key=$1", [stagingKey]);
    await pool.query("update media_assets set status='rejected' where id=$1", [mediaId]);
    throw err;
  }

  const thumbKey = m.thumb_key ?? "thumb/" + mediaId;
  const storedBytes = original ? staged.data : processed.fullData;
  const storedMime = original ? m.mime : "image/jpeg";
  await db.query(
    `insert into private_files(key,data,mime) values($1,$2,$3)
     on conflict(key) do update set data=excluded.data,mime=excluded.mime`,
    [m.object_key, storedBytes, storedMime]
  );
  await db.query(
    `insert into private_files(key,data,mime) values($1,$2,'image/jpeg')
     on conflict(key) do update set data=excluded.data,mime=excluded.mime`,
    [thumbKey, processed.thumbData]
  );
  await db.query("delete from private_files where key=$1", [stagingKey]);

  const geometry={width:processed.width,height:processed.height};
  const updated = await one<{
    id: string;
    status: string;
    sha256: string;
    width: number | null;
    height: number | null;
    thumb_key: string;
    captured_at: Date | null;
  }>(
    db,
    `update media_assets
     set status='ready', mime=$7, size_bytes=$2, width=$3, height=$4, thumb_key=$5, captured_at=coalesce($6,captured_at)
     where id=$1
     returning id, status, sha256, width, height, thumb_key, captured_at`,
    [mediaId, storedBytes.length, geometry.width, geometry.height, thumbKey, processed.capturedAt, storedMime]
  );
  await audit(db, actor, "complete_media_upload", "media_assets", mediaId, {
    sha256: m.sha256,
    ...geometry,
  });
  return {...updated,...geometry};
}

export async function cleanupStaleMediaUploads(db: DB) {
  // A timed-out remote write may already exist. Retain its exact target and
  // digest for reconciliation instead of deleting any unverified remote bytes.
  const { rows } = await db.query<{ id: string; object_key: string; thumb_key: string | null; storage_object_id:string|null;thumb_storage_object_id:string|null }>(
    `with candidates as (
       select id from media_assets where status='pending' and created_at < now() - interval '24 hours'
         for update skip locked
     )
     delete from media_assets m
     where m.id in (select id from candidates)
       and not exists(select 1 from storage_upload_sessions s where s.object_id=m.storage_object_id
         and s.status='completing' and s.expires_at>clock_timestamp())
     returning id, object_key, thumb_key,storage_object_id,thumb_storage_object_id`
  );
  if (rows.length > 0) {
    const stale=rows.flatMap(row=>[row.storage_object_id,row.thumb_storage_object_id]).filter(Boolean);
    if(stale.length) await db.query(`update storage_objects set status='failed',updated_at=now()
      where id=any($1::uuid[]) and purpose=$2 and status='uploading'`,[stale,repeatPurpose]);
    const keys = rows.flatMap(r => ["staging/media/" + r.id, r.object_key, ...(r.thumb_key ? [r.thumb_key] : [])]);
    await db.query("delete from private_files where key = any($1::text[])", [keys]);
  }
  return { cleaned: rows.length, media_ids: rows.map(r => r.id) };
}

type ReceivingPhoto = { id: string; kind: "label_photo"; sha256: string; status: "ready" };
type ReceivingPhotoScope = { orderId: string; exceptionId?: string; ticketId?: string };

// Membership and a label_photo kind alone never publish a warehouse image.
// Recheck this exact publication for the order DTO, URL issue and every read.
async function receivingPublication(
  db: DB,
  orgId: string,
  scope: ReceivingPhotoScope | { mediaId: string; packageId: string },
): Promise<ReceivingPhoto[]> {
  const target = "mediaId" in scope
    ? { where: "m.id=$2 AND p.id=$3", values: [scope.mediaId, scope.packageId] }
    : {
        where: "re.order_id=$2 AND ($3::uuid IS NULL OR re.id=$3) AND ($4::uuid IS NULL OR t.id=$4)",
        values: [scope.orderId, scope.exceptionId ?? null, scope.ticketId ?? null],
      };
  return (await db.query<ReceivingPhoto>(
    `SELECT m.id, m.kind, m.sha256, m.status
     FROM receiving_exceptions re
     JOIN orders o ON o.id=re.order_id AND o.org_id=re.org_id
     JOIN packages p ON p.id=re.package_id AND p.org_id=re.org_id
     JOIN tickets t ON t.id=re.ticket_id AND t.org_id=re.org_id AND t.order_id=o.id
     JOIN media_assets m ON m.id=ANY(re.evidence_media_ids) AND m.org_id=re.org_id AND m.package_id=p.id
     WHERE re.org_id=$1 AND ${target.where}
       AND re.status<>'quarantined' AND re.exception_type<>'unmatched_parcel'
       AND p.state NOT IN ('unmatched','quarantined')
       AND t.category='receipt_mismatch' AND t.details->>'package_id'=p.id::text
       AND m.kind='label_photo' AND m.status='ready' AND m.mime='image/jpeg'
       AND m.uploaded_by=re.created_by AND (m.order_id IS NULL OR m.order_id=o.id)
       AND (m.item_id IS NULL OR m.item_id=re.item_id)
       AND (re.item_id IS NULL OR EXISTS (
         SELECT 1 FROM warehouse_items wi WHERE wi.id=re.item_id AND wi.package_id=p.id AND wi.org_id=re.org_id
       ))
       AND m.task_id IS NULL AND m.result_id IS NULL AND m.point_code IS NULL AND m.shot_code IS NULL
       AND m.shipment_id IS NULL
       AND NOT EXISTS (SELECT 1 FROM outbound_attachment_scopes s WHERE s.media_id=m.id)
       AND NOT EXISTS (SELECT 1 FROM package_claims c WHERE m.id=ANY(c.evidence_ids))
       AND EXISTS (
         SELECT 1 FROM ticket_events e WHERE e.ticket_id=t.id AND e.actor_type='staff'
           AND e.kind='message' AND e.visibility='public' AND m.id=ANY(e.media_ids)
       )
     GROUP BY m.id
     ORDER BY min(array_position(re.evidence_media_ids,m.id)), m.id`,
    [orgId, ...target.values],
  )).rows;
}

export async function publishedReceivingPhotos(db: DB, actor: Actor, scope: ReceivingPhotoScope) {
  const orgId = organization(actor);
  if (!scope.exceptionId && !scope.ticketId) return [];
  return receivingPublication(db, orgId, scope);
}

export async function authorizeMediaRead(db: DB, actor: Actor, id: string) {
  const m = await one<{
    id: string;
    org_id: string | null;
    package_id: string | null;
    shipment_id: string | null;
    exif_orientation:number|null;
    task_id: string | null;
    result_id: string | null;
    shot_code: string | null;
    point_code: string | null;
    kind: string;
    object_key: string;
    thumb_key: string | null;
    storage_object_id: string | null;
    thumb_storage_object_id: string | null;
    mime: string;
    sha256: string;
    width: number | null;
    height: number | null;
    captured_at: Date | null;
    uploaded_by: string | null;
  }>(db, "select * from media_assets where id=$1 and status='ready'", [id]);

  // A signed URL is not a lasting warehouse entitlement. Both issue and
  // download pass here; published delivery has its own report evidence route.
  if(m.task_id && m.kind==="shot") {
    const scope=(await db.query<{warehouse_id:string;org_id:string}>(
      `select t.warehouse_id,c.org_id from report_reinspection_tasks rt
       join inspection_tasks t on t.id=rt.task_id and t.reinspection_case_id=rt.correction_case_id
       join report_correction_cases c on c.id=rt.correction_case_id where rt.task_id=$1`,[m.task_id])).rows[0];
    if(scope) {
      guard(actor.kind==="staff" && actor.roles.some(r=>["inspector","reviewer","warehouse_admin","super_admin"].includes(r))
        && scope.org_id===m.org_id && scope.warehouse_id,"NOT_FOUND","Photo not found.",404);
      const allowed=await resolveScopedWarehouses(db,actor);
      guard(!allowed || allowed.includes(scope.warehouse_id),"NOT_FOUND","Photo not found.",404);
    }
  }

  // A pickup upload is private staging, not yet a shipment attachment.
  // Generic URL issuance and download both require the real signed handoff;
  // the existing warehouse and customer checks below still apply afterwards.
  if(m.kind==="dispatch") {
    const pickup=(await db.query<{signed:boolean}>(`
      SELECT EXISTS(SELECT FROM outbound_pickup_signatures sig
        JOIN outbound_pickup_handoffs h ON h.pass_id=sig.pass_id AND h.carton_id=x.carton_id
        JOIN outbound_carton_dispatches d ON d.pickup_pass_id=h.pass_id AND d.carton_id=h.carton_id
          AND d.shipment_id=h.shipment_id AND d.org_id=$3 AND x.media_id=ANY(d.handover_evidence_media_ids)
        WHERE sig.media_id=x.media_id AND sig.pass_id=x.pass_id AND h.shipment_id=$2) AS signed
      FROM outbound_pickup_uploads x WHERE x.media_id=$1`,[id,m.shipment_id,m.org_id])).rows[0];
    guard(!pickup || pickup.signed,"NOT_FOUND","Photo not found.",404);
  }

  // An external shipping label is not an ordinary warehouse item label.
  // Enforce its active warehouse and payment hold even on direct media reads.
  if (m.shipment_id && ["label_photo", "dispatch"].includes(m.kind)) {
    const corrections = (await db.query<{warehouse_id:string|null; org_id:string; shipment_id:string}>(
      `SELECT d.warehouse_id, r.org_id, r.shipment_id FROM waybill_correction_requests r
       LEFT JOIN outbound_carton_dispatches d ON d.id=r.dispatch_id
         AND d.org_id=r.org_id AND d.shipment_id=r.shipment_id
       WHERE r.shipment_id=$2 AND $1=ANY(r.evidence_ids)`, [id,m.shipment_id])).rows;
    if (corrections.length) {
      guard(actor.kind==="staff" && actor.roles.some(r=>r==="super_admin"||r==="warehouse_admin"),
        "NOT_FOUND","Photo not found.",404);
      const scope = await resolveScopedWarehouses(db,actor);
      guard(corrections.every(r=>r.org_id===m.org_id && r.shipment_id===m.shipment_id &&
        (actor.roles.includes("super_admin") || (r.warehouse_id && (!scope || scope.includes(r.warehouse_id))))),
        "NOT_FOUND","Photo not found.",404);
      // The normal media rules remain in force for evidence reused elsewhere.
    }
  }
  // Handover and return receipts keep their existing organizational customer
  // visibility; staff must also remain authorized for every linked warehouse.
  if (actor.kind==="staff" && m.shipment_id) {
    const receipts = (await db.query<{ warehouse_id:string; org_id:string }>(
      `SELECT d.warehouse_id,d.org_id FROM outbound_carton_dispatches d
         JOIN shipments s ON s.id=d.shipment_id
         WHERE d.shipment_id=$2 AND ($1=ANY(d.handover_evidence_media_ids) OR $1=ANY(s.packed_media_ids))
       UNION SELECT r.warehouse_id,r.org_id FROM outbound_shipment_return_receipts r
         WHERE r.shipment_id=$2 AND $1=ANY(r.evidence_media_ids)`,[id,m.shipment_id])).rows;
    if(receipts.length) {
      const scope=await resolveScopedWarehouses(db,actor);
      guard(receipts.every(r=>r.org_id===m.org_id && (!scope||scope.includes(r.warehouse_id))),
        "NOT_FOUND","Photo not found.",404);
    }
  }
  if (m.org_id && ["label_photo", "attachment", "dispatch"].includes(m.kind)) {
    const links = (await db.query<{ warehouse_id:string; org_id:string; job_id:string; voucher:boolean; shipped:boolean }>(
      `SELECT h.warehouse_id,h.org_id,h.job_id,h.purpose='voucher' voucher,
        d.dispatch_state IN ('handed_over','return_received') shipped
       FROM outbound_attachment_scopes h JOIN outbound_carton_dispatches d ON d.id=h.dispatch_id
       WHERE h.media_id=$1`, [id])).rows;
    if (links.length) {
      guard(actor.kind==="staff","NOT_FOUND","Photo not found.",404);
      const permitted = new Set((await computeEffectiveStaffPermissions(db, actor)).permissions);
      const scope = await resolveScopedWarehouses(db, actor);
      for (const link of links) {
        const allowed = link.voucher
          ? permitted.has("finance.read_cost_profit") || permitted.has("logistics.cost_read")
          : permitted.has("logistics.dispatch") || permitted.has("logistics.handover");
        guard(allowed && m.org_id===link.org_id && (!scope || scope.includes(link.warehouse_id)),
          "NOT_FOUND", "Photo not found.", 404);
        if (!link.voucher && !link.shipped) {
          const eligibility = await evaluateOutboundJobReleaseEligibility(db, link.job_id);
          guard(eligibility.eligible, "NOT_FOUND", "Photo not found.", 404);
        }
      }
      return m;
    }
  }

  if (m.kind === "attachment" && (await canReadCasePhoto(db, actor, id))) {
    return m;
  }
  if (actor.kind === "customer") {
    const org = organization(actor);
    if (m.kind === "label_photo") {
      guard(m.org_id === org && m.package_id, "NOT_FOUND", "Photo not found.", 404);
      const visible = await receivingPublication(db, org, {mediaId: id, packageId: m.package_id});
      guard(visible.length, "NOT_FOUND", "Photo not found.", 404);
      return m;
    }
    if (m.kind === "attachment" && m.org_id === org) {
      if (m.uploaded_by === actor.id) {
        return m;
      }
      const orgOrderAttachment = (
        await db.query(
          `select 1 from order_lines
           where org_id=$2 and (
             (attributes->'attachment_ids') ? $1
             or exists(select 1 from jsonb_array_elements(coalesce(attributes->'purchase_evidences','[]'::jsonb)) pe where pe->>'media_id' = $1)
             or exists(select 1 from jsonb_array_elements(draft_items) item where (item->'attachment_ids') ? $1)
           ) limit 1`,
          [id, org]
        )
      ).rowCount;
      if (orgOrderAttachment) {
        return m;
      }
      const orgSizeOrPurchaseAttachment = (
        await db.query(
          `select 1 from measurement_spec_versions where org_id=$2 and source_media_id=$1
           union all
           select 1 from optional_purchase_materials where org_id=$2 and media_id=$1
           limit 1`,
          [id, org]
        )
      ).rowCount;
      if (orgSizeOrPurchaseAttachment) {
        return m;
      }
    }
    if (m.kind === "intake_open" && m.org_id === org && m.package_id) {
      return m;
    }
    if (m.kind === "dispatch" && m.org_id === org && m.shipment_id) {
      return m;
    }
    if (m.kind === "commercial_photo") {
      guard(m.org_id === org,"NOT_FOUND","Photo not found.",404);
      await one(db,`SELECT 1 FROM report_publish_releases release
        JOIN report_fact_versions fv ON fv.id=release.fact_version_id
        WHERE release.org_id=$2 AND EXISTS (
          SELECT 1 FROM jsonb_array_elements(COALESCE(fv.facts->'commercial_photos','[]'::jsonb)) photo
          WHERE photo->>'evidence_id'=$1
        )
        UNION ALL
        SELECT 1 FROM report_versions v JOIN reports r ON r.id=v.report_id JOIN orders o ON o.id=r.order_id
        WHERE o.org_id=$2 AND v.state IN ('published','superseded') AND EXISTS (
          SELECT 1 FROM jsonb_array_elements(v.snapshot->'sections') section,
            jsonb_array_elements(COALESCE(section->'commercial_photos','[]'::jsonb)) photo
          WHERE photo->>'evidence_id'=$1
        ) LIMIT 1`, [id,org]);
      return m;
    }
    guard(m.org_id === org && Boolean(m.result_id || m.shot_code || m.point_code), "NOT_FOUND", "Photo not found.", 404);
    await one(
      db,
      `select v.id from report_versions v join reports r on r.id=v.report_id join orders o on o.id=r.order_id
       where o.org_id=$2 and v.state in ('published','superseded') and (
         exists(
           select 1 from jsonb_array_elements(v.snapshot->'sections') s, jsonb_array_elements(coalesce(s->'results','[]'::jsonb)) x
           where (x->'evidence_ids') ? $1
         )
         or exists(
           select 1 from jsonb_array_elements(v.snapshot->'sections') s, jsonb_array_elements(coalesce(s->'shots','[]'::jsonb)) sh
           where sh->>'media_id' = $1 or sh->>'id' = $1
         )
         or exists(
           select 1 from jsonb_array_elements(v.snapshot->'sections') s, jsonb_array_elements(coalesce(s->'comparison'->'order_shots','[]'::jsonb)) os
           where os->>'media_id' = $1 or os->>'id' = $1
         )
       ) limit 1`,
      [id, org]
    );
  } else {
    role(actor, "receiver", "warehouse_admin", "inspector", "reviewer", "support", "finance", "super_admin");
    if(m.kind==="label_photo" && m.package_id && !m.shipment_id) {
      const scope=await resolveScopedWarehouses(db,actor);
      if(scope!==null) {
        // Detaching evidence from a public event or exception does not detach
        // the original intake media from its warehouse or expand staff access.
        const {rows:[parcel]}=await db.query<{warehouse_id:string|null}>(`
          SELECT COALESCE(p.warehouse_id,sl.warehouse_id) AS warehouse_id FROM packages p
          LEFT JOIN storage_locations sl ON sl.id=p.location_id WHERE p.id=$1`,[m.package_id]);
        guard(parcel?.warehouse_id && scope.includes(parcel.warehouse_id),"NOT_FOUND","Photo not found.",404);
      }
    }
    const claimProof =
      m.kind === "attachment" &&
      actor.roles.some(r => ["support", "super_admin"].includes(r)) &&
      (await db.query("select 1 from tickets where category='identity_unclear' and details->>'proof_id'=$1", [id])).rowCount;
    const complianceAttachment =
      m.kind === "attachment" &&
      actor.roles.some(r => ["support", "finance", "warehouse_admin", "super_admin"].includes(r)) &&
      (
        await db.query(
          `select 1 from incident_cases where (evidence->'media_ids') ? $1 or (payment_proof->'proof_media_ids') ? $1
           union all
           select 1 from disposal_cases where (execution_evidence->'media_ids') ? $1 or (authorization_snapshot->'notice_evidence_ids') ? $1`,
          [id]
        )
      ).rowCount;
    const paymentProofAttachment =
      m.kind === "attachment" &&
      actor.roles.some(r => ["finance", "super_admin"].includes(r)) &&
      (
        await db.query(
          `select 1 from payments where evidence_media_id=$1
           union all
           select 1 from refunds where evidence_media_id=$1`,
          [id]
        )
      ).rowCount;
    const orderAttachment =
      m.kind === "attachment" &&
      actor.roles.some(r => ["receiver", "inspector", "reviewer", "support", "warehouse_admin", "super_admin"].includes(r)) &&
      (
        await db.query(
          `select 1 from order_lines
           where (attributes->'attachment_ids') ? $1
             or exists(select 1 from jsonb_array_elements(coalesce(attributes->'purchase_evidences','[]'::jsonb)) pe where pe->>'media_id' = $1)
             or exists(select 1 from jsonb_array_elements(draft_items) item where (item->'attachment_ids') ? $1)`,
          [id]
        )
      ).rowCount;
    const specOrPurchaseAttachment =
      m.kind === "attachment" &&
      actor.roles.some(r => ["receiver", "inspector", "reviewer", "support", "warehouse_admin", "super_admin"].includes(r)) &&
      (
        await db.query(
          `select 1 from measurement_spec_versions where source_media_id=$1
           union all
           select 1 from optional_purchase_materials where media_id=$1 and warehouse_visible=true
           limit 1`,
          [id]
        )
      ).rowCount;
    const claimOuter =
      ["intake_outer", "label_photo"].includes(m.kind) &&
      m.org_id === null &&
      actor.roles.some(r => ["support", "super_admin"].includes(r)) &&
      (
        (
          await db.query(
            `select 1 from packages p where p.id=$1 and p.org_id is null and p.state='unmatched'`,
            [m.package_id]
          )
        ).rowCount ||
        (
          await db.query(
            `select 1 from tracking_records t join tickets k on k.details->>'tracking_no'=t.tracking_norm
             and coalesce(t.carrier_code,k.details->>'carrier_code')=k.details->>'carrier_code'
             where t.package_id=$1 and t.closed_at is null and t.org_id is null
             and k.category='identity_unclear' and k.details ? 'proof_id' and ${pendingIntakeClaimSql}`,
            [m.package_id]
          )
        ).rowCount
      );
    guard(
      claimProof ||
        complianceAttachment ||
        paymentProofAttachment ||
        orderAttachment ||
        specOrPurchaseAttachment ||
        claimOuter ||
        m.uploaded_by === actor.id ||
        (actor.roles.includes("super_admin") && m.kind !== "attachment") ||
        (actor.roles.includes("warehouse_admin") && m.kind !== "attachment") ||
        (actor.roles.includes("receiver") && ["intake_outer", "intake_open", "label_photo"].includes(m.kind)) ||
        (actor.roles.includes("inspector") && ["intake_outer", "intake_open", "label_photo", "shot", "defect"].includes(m.kind)) ||
        (actor.roles.includes("reviewer") && (Boolean(m.task_id) || ["intake_outer", "intake_open", "label_photo"].includes(m.kind))),
      "NOT_FOUND",
      "Photo not found.",
      404
    );
  }
  return m;
}

export async function createMediaReadUrl(db: DB, actor: Actor, id: string) {
  const m = await authorizeMediaRead(db, actor, id);
  const expires = Date.now() + 10 * 60_000;
  const origSig = mediaReadSignature(actor.id, id, "original", expires);
  const thumbSig = mediaReadSignature(actor.id, id, "thumb", expires);
  const origin = appOrigin();
  return {
    id: m.id,
    url: `${origin}/api/v1/media/${id}?${new URLSearchParams({ variant: "original", expires: String(expires), sig: origSig })}`,
    thumb_url: `${origin}/api/v1/media/${id}?${new URLSearchParams({ variant: "thumb", expires: String(expires), sig: thumbSig })}`,
    expires_at: new Date(expires).toISOString(),
    sha256: m.sha256,
    width: m.width,
    height: m.height,
    captured_at: m.captured_at,
    ...await storedSourceGeometry(db,m),
  };
}

export async function readMediaBinary(
  db: DB,
  actor: Actor,
  id: string,
  variant: "original" | "thumb" = "original",
  expires?: string | null,
  sig?: string | null
) {
  if (expires && sig) {
    verifyMediaReadSignature(actor.id, id, variant, expires, sig);
  }
  const m = await authorizeMediaRead(db, actor, id);
  const useThumb = variant === "thumb" && Boolean(m.thumb_key || m.thumb_storage_object_id);
  const key = useThumb && m.thumb_key ? m.thumb_key : m.object_key;
  const objId = useThumb ? m.thumb_storage_object_id : m.storage_object_id;
  if(m.kind==="shot" && m.task_id && objId &&
     (await db.query("select 1 from report_reinspection_tasks where task_id=$1",[m.task_id])).rowCount) {
    const image=await one<ReservedImage>(db,`select * from storage_objects where id=$1 and org_id=$2
      and status='ready' and visibility='private' and purpose=$3 and variant_kind=$4
      and expected_sha256=verified_sha256 and (case when $5 then parent_object_id=$6 else verified_sha256=$7 end)`,
      [objId,m.org_id,repeatPurpose,useThumb?"thumbnail":"original",useThumb,m.storage_object_id,m.sha256]);
    const {provider}=await resolveObjectStorageProviderForRead(db,image);
    guard(image.bucket===provider.bucket && image.storage_provider_key===provider.providerKey,
      "NOT_FOUND","Photo not found.",404);
    return {data:await verifiedImageBytes(provider,image),mime:image.declared_mime};
  }
  try {
    return await readLegacyCompatibleBinary(db, { storageObjectId: objId, legacyKey: key });
  } catch (err) {
    if (useThumb && (m.object_key || m.storage_object_id)) {
      return await readLegacyCompatibleBinary(db, {
        storageObjectId: m.storage_object_id,
        legacyKey: m.object_key,
      });
    }
    throw err;
  }
}
