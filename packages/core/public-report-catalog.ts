import { z } from "zod";
import type { DB } from "../db";
import { audit, guard, hash, lock, one, role, shortCode, uuid, type Actor } from "./common";
import { requireStaffMfa } from "./auth";
import { CMS_EDITOR_ROLES, CMS_PUBLISHER_ROLES } from "./website-cms";
import { requireStaffPermission } from "./rbac-admin";
import { resolvePublishedReportTemplate } from "./report-templates";
import { buildCanonicalRenderDocument, renderReportHtml, renderReportPdf, REPORT_RENDERER_VERSION } from "./report-renderer";
import { sha256Canonical, type ReportLocale } from "./report-facts";
import { buildSampleFactsForKind, buildSyntheticReportDocument, SYNTHETIC_REPORT_COPY, SERVICE_SAMPLE_KINDS, type ServiceSampleKind } from "./customer-reports";

type Origin = "synthetic" | "owned";
type Format = "html" | "pdf";
const locales = ["en-US","zh-CN"] as const;
const reason = z.string().trim().min(4).max(500);
const checksum = z.string().regex(/^[0-9a-f]{64}$/);
const reviewChecks = z.object({
  rights:z.literal(true), privacy:z.literal(true), metadata:z.literal(true),
  links:z.literal(true), content:z.literal(true),
}).strict();
export const prepareExample = z.discriminatedUnion("source_kind",[
  z.object({source_kind:z.literal("synthetic"),kind:z.enum(SERVICE_SAMPLE_KINDS),note:reason}).strict(),
  z.object({source_kind:z.literal("owned"),kind:z.literal("product_inspection"),grant_id:z.string().uuid(),note:reason}).strict(),
]);
export const exampleAction = z.discriminatedUnion("action",[
  z.object({action:z.literal("publish"),manifest_sha256:checksum,reason,checks:reviewChecks}).strict(),
  z.object({action:z.literal("return"),manifest_sha256:checksum,reason}).strict(),
  z.object({action:z.literal("withdraw"),manifest_sha256:checksum,reason,acknowledge_saved_copies:z.literal(true)}).strict(),
]);
export const legacyWithdrawal=z.object({reason,acknowledge_saved_copies:z.literal(true)}).strict();

function labels(origin:Origin) {
  return origin==="synthetic"
    ? {sample_badge_en:"TEST SAMPLE / NON-COMMERCIAL DEMO",sample_badge_zh:"公开测试样例 · 仅作展示用途（非真实客户报告）"}
    : {sample_badge_en:"DEMONSTRATION / REDACTED COMPANY SAMPLE · MEASUREMENTS ONLY",sample_badge_zh:"机构自有脱敏演示样例 · 仅展示授权实测摘录"};
}
async function editor(db:DB,actor:Actor) {
  role(actor,...CMS_EDITOR_ROLES);
  return requireStaffPermission(db,actor,"report.templates_manage");
}
async function publisher(db:DB,actor:Actor,sessionHash:string) {
  role(actor,...CMS_PUBLISHER_ROLES);
  await requireStaffPermission(db,actor,"report.templates_publish");
  await requireStaffMfa(db,actor,sessionHash,15);
}

// No configured CDN currently supplies independently verifiable revocation.
// Never write the permanent bytea fallback in a production process.
export function isolatedReportOrigin(env:Readonly<Record<string,string|undefined>>=process.env) {
  // The business UI cannot turn this on. Never accept PG query overrides
  // such as host=, a non-test database, or a remote web origin.
  if(env.QCW_LOCAL_REPORT_EXAMPLES!=="1")return false;
  const web=URL.parse(env.APP_URL??""), pg=URL.parse(env.DATABASE_URL??"");
  const local=(host:string)=>["127.0.0.1","[::1]","localhost"].includes(host);
  return !!web&&!!pg&&["http:","https:"].includes(web.protocol)&&local(web.hostname)&&
    !web.username&&!web.password&&web.pathname==="/"&&!web.search&&!web.hash&&
    ["postgres:","postgresql:"].includes(pg.protocol)&&local(pg.hostname)&&!pg.search&&!pg.hash&&
    /^\/qcw_test(?:-[a-z0-9-]+)?$/.test(pg.pathname);
}
function requireControlledOrigin() {
  guard(isolatedReportOrigin(),"SAMPLE_ORIGIN_UNVERIFIED",
    "Verified independent sample storage and cache withdrawal are required before publication.",503);
}

const activeId = async (db:DB,kind:string) => (await db.query<{id:string}>(
  "SELECT id FROM public_report_states WHERE kind=$1 AND decision='publish' AND retired_at IS NULL",[kind],
)).rows[0]?.id??null;

type Candidate = {
  id:string; code:string; kind:ServiceSampleKind; revision:number; state:string; source_kind:Origin;
  template_id:string; template_ref:string; renderer_version:string; grant_id:string|null;
  submitted_by:string; prior_id:string|null; source_sha256:string; manifest_sha256:string;
  decision:string|null; retired_at:Date|null;
};
type SampleFile = {
  locale:ReportLocale; format:Format; output_sha256:string; source_document_hash:string;
  page_count:number; bytes:Buffer;
};

function manifest(files:SampleFile[],source:string) {
  const ordered=files.map(f=>[f.locale,f.format,f.output_sha256,f.source_document_hash,String(f.page_count)])
    .sort((a,b)=>(a[0]+a[1]).localeCompare(b[0]+b[1]));
  return sha256Canonical({source,files:ordered});
}

// Only a separately registered, verified right to an institutional excerpt is
// eligible. An order number, CMS asset URL, report share or free-text claim
// of ownership is never an input. No private ID, file, alias or free text is
// copied. Reject unsupported examples rather than silently dropping a defect.
async function ownedExcerpt(db:DB,id:string,code:string) {
  const src=(await db.query<{proof_sha256:string;facts:Record<string,unknown>;fact_hash:string}>(
    `SELECT g.proof_sha256,f.facts,f.fact_hash FROM eligible_owned_report_sources g
      JOIN report_fact_versions f ON f.id=g.fact_version_id WHERE g.id=$1 AND g.kind='product_inspection'`,[id])).rows[0];
  guard(src&&src.fact_hash===sha256Canonical(src.facts),"SAMPLE_SOURCE_UNVERIFIED",
    "No eligible current company authorization for this report.",409);
  const parsed=z.object({
    defects:z.array(z.unknown()).length(0),
    tasks:z.array(z.object({id:z.string().uuid()})).min(1).max(100),
    inspection_results:z.array(z.object({task_id:z.string().uuid(),item_key:z.string(),unit:z.string().nullable(),
      status:z.string(),typed_value:z.unknown()})).min(1),
  }).safeParse(src.facts);
  guard(parsed.success,"SAMPLE_SCOPE_UNSUPPORTED","Only unambiguous measurement excerpts without defects are permitted.",409);
  const tasks=parsed.data.tasks.map((_,i)=>({id:"example-"+(i+1),item_code:"SMP-"+(i+1)}));
  const rows=parsed.data.inspection_results.flatMap(r=>{
    if(!["chest_width","shoulder_width","body_length","outer_diameter"].includes(r.item_key))return [];
    const index=parsed.data.tasks.findIndex(t=>t.id===r.task_id);
    guard(index>=0&&r.status==="RECORDED"&&typeof r.typed_value==="number"&&Number.isFinite(r.typed_value)&&
      r.typed_value>0&&r.typed_value<10000&&(r.unit==="cm"||r.unit==="mm"),
      "SAMPLE_SCOPE_UNSUPPORTED","An approved measurement has an unresolved status or unit.",409);
    return [{task_id:tasks[index].id,item_key:r.item_key,component:"measurement",unit:r.unit,
      status:"RECORDED",typed_value:r.typed_value}];
  });
  guard(rows.length>0&&rows.length<=500&&tasks.every(t=>rows.some(r=>r.task_id===t.id))&&
    new Set(rows.map(r=>r.task_id+":"+r.item_key)).size===rows.length,
    "SAMPLE_SCOPE_UNSUPPORTED","A complete, unique set of in-scope measurements is required.",409);
  return {proof:src.proof_sha256,facts:{
    report_kind:"product_inspection",business_report_code:code,scope:{order_public_no:"DEMONSTRATION",category_slug:"apparel"},
    tasks,inspection_results:rows,defects:[],evidence_index:[],sampling_disclosure:{
      selection_method:"full",declared_qty:tasks.length,arrived_physical_qty:tasks.length,
      selected_for_inspection_qty:tasks.length,uninspected_custody_only_qty:0,
      inspected_item_codes:tasks.map(t=>t.item_code),
    },
  }};
}

function syntheticFingerprint(kind:ServiceSampleKind,template:{version_id:string;config_hash:string}) {
  return sha256Canonical({origin:"synthetic",proof:"isolated-fixture",facts:buildSampleFactsForKind(kind).facts,
    template:template.version_id,config:template.config_hash,copy:SYNTHETIC_REPORT_COPY});
}

export async function prepareReportExample(db:DB, actor:Actor, data:z.infer<typeof prepareExample>) {
  await editor(db,actor);
  requireControlledOrigin();
  await lock(db,"public-sample:"+data.kind);
  const grant=data.source_kind==="owned"?data.grant_id:null;
  const code=shortCode("SAMPLE-DEMO-",12),id=uuid();
  const source=grant?await ownedExcerpt(db,grant,code):
    {proof:"isolated-fixture",facts:buildSampleFactsForKind(data.kind).facts};
  const template=await resolvePublishedReportTemplate(db,data.kind,"apparel");
  guard(template&&locales.every(l=>template.supported_locales.includes(l)&&template.copy_bundle[l]),
    "REPORT_TEMPLATE_NOT_PUBLISHED","Publish the bilingual report template before creating an example.",409);
  const revision=(await one<{n:number}>(db,
    "SELECT COALESCE(max(revision),0)+1 AS n FROM public_report_candidates WHERE kind=$1",[data.kind])).n;
  const sourceHash=data.source_kind==="synthetic"?syntheticFingerprint(data.kind,template):
    sha256Canonical({origin:data.source_kind,proof:source.proof,facts:source.facts,
    template:template.version_id,config:template.config_hash});
  const files:SampleFile[]=[];
  const badge=labels(data.source_kind);
  const buildDocument=data.source_kind==="synthetic"?buildSyntheticReportDocument:buildCanonicalRenderDocument;
  for (const locale of locales) {
    const {document,source_document_hash}=buildDocument({
      template,locale,facts:source.facts,factVersionId:null,factVersion:revision,
      factHash:sha256Canonical(source.facts),isTestSample:true,
      sampleBadge:locale==="zh-CN"?badge.sample_badge_zh:badge.sample_badge_en,
    });
    const html=renderReportHtml(document,source_document_hash);
    const pdf=await renderReportPdf(document,source_document_hash);
    guard(!document.verification_path&&!/\b(?:src|href)\s*=\s*["'](?!data:image\/)/i.test(html.buffer.toString("utf8"))&&
      pdf.page_count>0&&pdf.bytes.subarray(0,5).toString("ascii")==="%PDF-",
      "SAMPLE_UNSAFE_CONTENT","The demonstration contains an unapproved resource or invalid file.",409);
    files.push({locale,format:"pdf",bytes:pdf.bytes,output_sha256:pdf.sha256,page_count:pdf.page_count,source_document_hash},
      {locale,format:"html",bytes:html.buffer,output_sha256:html.sha256,page_count:pdf.page_count,source_document_hash});
  }
  const digest=manifest(files,sourceHash);
  await db.query(`INSERT INTO public_report_candidates
    (id,code,kind,revision,source_kind,grant_id,template_id,template_ref,renderer_version,source_sha256,
     manifest_sha256,submitted_by,submission_note,prior_id) VALUES
     ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14)`,
    [id,code,data.kind,revision,data.source_kind,grant,template.version_id,template.semantic_version,REPORT_RENDERER_VERSION,
      sourceHash,digest,actor.id,data.note,await activeId(db,data.kind)]);
  for(const f of files) {
    const object=uuid(),key="controlled-report-examples/"+id+"/"+object+"."+f.format;
    const mime=f.format==="pdf"?"application/pdf":"text/html";
    await db.query("INSERT INTO private_files(key,data,mime) VALUES($1,$2,$3)",[key,f.bytes,mime]);
    await db.query(`INSERT INTO storage_objects (id,storage_provider_key,bucket,object_key,purpose,visibility,
        declared_mime,detected_mime,size_bytes,expected_sha256,verified_sha256,status,is_immutable,variant_kind,created_by,verified_at)
      VALUES ($1,'local_private','qcw-controlled-examples',$2,'controlled_report_example','private',
        $3,$3,$4,$5,$5,'ready',true,$6,$7,now())`,
      [object,key,mime,f.bytes.length,f.output_sha256,f.format==="pdf"?"report_pdf":"export",actor.id]);
    await db.query(`INSERT INTO public_report_files
        (candidate_id,locale,format,source_document_hash,output_sha256,page_count,storage_object_id)
        VALUES($1,$2,$3,$4,$5,$6,$7)`,[id,f.locale,f.format,f.source_document_hash,f.output_sha256,f.page_count,object]);
  }
  await audit(db,actor,"public_report.submitted","public_report_candidate",id,{code,revision,manifest_sha256:digest});
  return {id,code,revision,manifest_sha256:digest,state:"in_review"};
}


// Read only the exact private derivative in this candidate's namespace.
// There is no client-supplied media ID, original object key or fallback URL.
async function copyFiles(db:DB,c:Candidate) {
  const files=(await db.query<SampleFile&{id:string}>(`SELECT f.id,f.locale,f.format,f.source_document_hash,
      f.output_sha256,f.page_count,p.data AS bytes FROM public_report_files f
    JOIN storage_objects o ON o.id=f.storage_object_id AND o.purpose='controlled_report_example'
      AND o.visibility='private' AND o.is_immutable AND o.status='ready' AND o.org_id IS NULL AND o.owner_user_id IS NULL
      AND o.storage_provider_key='local_private' AND o.bucket='qcw-controlled-examples'
      AND o.object_key='controlled-report-examples/'||f.candidate_id::text||'/'||o.id::text||'.'||f.format
      AND o.verified_sha256=f.output_sha256 AND o.expected_sha256=f.output_sha256
    JOIN private_files p ON p.key=o.object_key AND p.mime=o.detected_mime AND octet_length(p.data)=o.size_bytes
    WHERE f.candidate_id=$1 FOR SHARE OF o,p`,[c.id])).rows;
  guard(files.length===4&&files.every(f=>hash(f.bytes)===f.output_sha256)&&manifest(files,c.source_sha256)===c.manifest_sha256,
    "SAMPLE_FILE_MISMATCH","The copy is missing or changed. It cannot be approved or viewed.",409);
  return files;
}

export async function viewReportExample(db:DB,actor:Actor|null,key:string,locale:ReportLocale,format:Format) {
  if(actor)await editor(db,actor);
  requireControlledOrigin();
  const {kind}=await one<{kind:string}>(db,actor
    ? "SELECT kind FROM public_report_candidates WHERE id=$1"
    : "SELECT kind FROM public_report_candidates WHERE code=$1",[key]);
  await db.query("SELECT pg_advisory_xact_lock_shared(hashtextextended($1,0))",["public-sample:"+kind]);
  const c=await one<Candidate>(db,actor
    ? "SELECT * FROM public_report_states WHERE id=$1"
    : "SELECT * FROM public_report_states WHERE code=$1 AND decision='publish'",[key]);
  guard(c.state==="published"||(actor&&c.state==="in_review"),"SAMPLE_UNAVAILABLE","This version is no longer available.",410);
  const file=(await copyFiles(db,c)).find(x=>x.locale===locale&&x.format===format)!;
  const current=await db.query("SELECT 1 FROM public_report_states WHERE id=$1 AND manifest_sha256=$2 AND state=$3",
    [c.id,c.manifest_sha256,c.state]);
  guard(current.rowCount,"SAMPLE_UNAVAILABLE","This version is no longer available.",410);
  if(actor)await db.query(`INSERT INTO public_report_file_reads(file_id,output_sha256,reviewer_id)
    VALUES ($1,$2,$3) ON CONFLICT DO NOTHING`,[file.id,file.output_sha256,actor.id]);
  return {bytes:file.bytes,sha256:file.output_sha256,content_type:format==="pdf"?"application/pdf":"text/html; charset=utf-8",
    filename:c.code+"-"+locale+"."+format};
}

export async function listExampleDesk(db:DB,actor:Actor) {
  const rights=await editor(db,actor);
  const canPublish=actor.roles.some(r=>(CMS_PUBLISHER_ROLES as readonly string[]).includes(r))&&
    rights.permissions.includes("report.templates_publish");
  const grants=(await db.query(`SELECT rights_code,id,proof_sha256,expires_at FROM eligible_owned_report_sources
    WHERE kind='product_inspection' ORDER BY expires_at`)).rows;
  const candidates=(await db.query(`SELECT c.id,c.code,c.kind,c.revision,c.source_kind,c.source_sha256,c.template_ref,c.state,
      c.manifest_sha256,c.submitted_at,c.submission_note,c.submitted_by=$1 AS is_author,c.decision_reason,
      c.retirement_reason,c.decided_at,c.retired_at,c.decision,g.rights_code,g.proof_sha256,g.expires_at,
      (SELECT jsonb_agg(jsonb_build_object('locale',f.locale,'format',f.format,'sha256',f.output_sha256,
        'page_count',f.page_count,'opened',r.file_id IS NOT NULL) ORDER BY f.locale,f.format)
         FROM public_report_files f LEFT JOIN public_report_file_reads r ON r.file_id=f.id
           AND r.reviewer_id=$1 AND r.output_sha256=f.output_sha256 WHERE f.candidate_id=c.id) AS files
    FROM public_report_states c LEFT JOIN owned_sample_report_grants g ON g.id=c.grant_id
    ORDER BY CASE c.state WHEN 'in_review' THEN 0 WHEN 'published' THEN 1 WHEN 'blocked' THEN 2 ELSE 3 END,
      c.submitted_at DESC`,[actor.id])).rows;
  const historical=(await db.query(`SELECT id,sample_code,service_kind,locale,template_version_ref,pdf_sha256
      FROM public_sample_report_catalog WHERE status='active' ORDER BY service_kind,locale`)).rows;
  return {grants,candidates,historical,can_publish:canPublish,controlled_origin:isolatedReportOrigin()};
}

export async function retireLegacyExample(db:DB,actor:Actor,key:string,data:z.infer<typeof legacyWithdrawal>,sessionHash:string) {
  await publisher(db,actor,sessionHash);
  const row=await one<{service_kind:string}>(db,
    "SELECT service_kind FROM public_sample_report_catalog WHERE id=$1 AND status='active'",[key]);
  await lock(db,"public-sample:"+row.service_kind);
  const changed=await db.query(`UPDATE public_sample_report_catalog SET status='superseded',superseded_at=now()
    WHERE id=$1 AND status='active'`,[key]);
  guard(changed.rowCount===1,"SAMPLE_CHANGED","Reload the current publication.",409);
  await audit(db,actor,"public_report.retire_legacy","public_sample_report_catalog",key,data);
  return {state:"withdrawn"};
}

export async function decideExample(db:DB,actor:Actor,key:string,data:z.infer<typeof exampleAction>,sessionHash:string) {
  await publisher(db,actor,sessionHash);
  const {kind}=await one<{kind:string}>(db,"SELECT kind FROM public_report_candidates WHERE id=$1",[key]);
  await lock(db,"public-sample:"+kind);
  const c=await one<Candidate>(db,"SELECT * FROM public_report_states WHERE id=$1",[key]);
  guard(c.manifest_sha256===data.manifest_sha256,"SAMPLE_CHANGED","The reviewed version no longer matches.",409);
  if(data.action==="withdraw"){
    guard(c.decision==="publish"&&!c.retired_at,"SAMPLE_CHANGED","This publication is not active.",409);
    if(c.grant_id)await db.query(`INSERT INTO owned_sample_report_withdrawals(grant_id,actor_id,reason)
      VALUES ($1,$2,$3) ON CONFLICT DO NOTHING`,[c.grant_id,actor.id,data.reason]);
    await db.query(`INSERT INTO public_report_retirements(candidate_id,disposition,actor_id,reason)
      VALUES ($1,'withdrawn',$2,$3)`,[key,actor.id,data.reason]);
  } else {
    guard(!c.decision,"SAMPLE_CHANGED","This candidate has already received a decision.",409);
    guard(c.submitted_by!==actor.id,"SOD_VIOLATION","A different person must review these files.",403);
    if(data.action==="publish") {
      requireControlledOrigin();
      guard(c.state==="in_review","SAMPLE_SOURCE_UNVERIFIED","The original permission is unavailable.",409);
      guard(c.prior_id===await activeId(db,kind),"SAMPLE_CHANGED","The public version changed. Prepare a new candidate.",409);
      const template=await resolvePublishedReportTemplate(db,c.kind,"apparel");
      guard(template?.version_id===c.template_id&&c.renderer_version===REPORT_RENDERER_VERSION,
        "SAMPLE_CHANGED","The approved template or renderer has changed. Regenerate the example.",409);
      if(c.source_kind==="synthetic"){
        guard(syntheticFingerprint(c.kind,template)===c.source_sha256,"SAMPLE_CHANGED",
          "The demonstration copy changed. Prepare and inspect a new candidate.",409);
      }
      if(c.grant_id){
        const grant=await one<{registered_by:string;verified_by:string}>(db,
          "SELECT registered_by,verified_by FROM eligible_owned_report_sources WHERE id=$1",[c.grant_id]);
        guard(![grant.registered_by,grant.verified_by].includes(actor.id),"SOD_VIOLATION",
          "The source verifier may not sign the public copy.",403);
      }
      await copyFiles(db,c);
      const {n}=await one<{n:number}>(db,`SELECT count(*)::int n FROM public_report_files f
        JOIN public_report_file_reads r ON r.file_id=f.id AND r.output_sha256=f.output_sha256
         WHERE f.candidate_id=$1 AND r.reviewer_id=$2`,[key,actor.id]);
      guard(n===4,"SAMPLE_REVIEW_REQUIRED","Read both online and PDF files in both languages first.",409);
      if(c.prior_id)await db.query(`INSERT INTO public_report_retirements(candidate_id,disposition,actor_id,reason)
        VALUES($1,'superseded',$2,$3)`,[c.prior_id,actor.id,"Replaced by "+c.code]);
      await db.query(`UPDATE public_sample_report_catalog SET status='superseded',superseded_at=now()
        WHERE service_kind=$1 AND status='active'`,[kind]);
    }
    await db.query(`INSERT INTO public_report_decisions(candidate_id,decision,manifest_sha256,reviewer_id,checklist,reason)
      VALUES($1,$2,$3,$4,$5,$6)`,[key,data.action,c.manifest_sha256,actor.id,data.action==="publish"?data.checks:{},data.reason]);
  }
  await audit(db,actor,"public_report."+data.action,"public_report_candidate",key,data);
  return {id:key,state:data.action==="publish"?"published":data.action==="return"?"returned":"withdrawn"};
}

export async function listReleasedExamples(db:DB) {
  if(!isolatedReportOrigin())return [];
  const rows=(await db.query(`SELECT c.code,c.kind AS service_kind,c.source_kind,c.template_ref AS template_version_ref,
      c.renderer_version,c.revision,c.decided_at AS published_at,h.locale,h.source_document_hash,
      h.output_sha256 AS online_html_sha256,p.output_sha256 AS pdf_sha256,p.page_count AS pdf_page_count
    FROM public_report_states c JOIN public_report_files h ON h.candidate_id=c.id AND h.format='html'
      JOIN public_report_files p ON p.candidate_id=c.id AND p.locale=h.locale AND p.format='pdf'
    WHERE c.state='published' ORDER BY c.kind,h.locale`)).rows;
  return rows.map(({code,...r})=>{
    const sample_code=code+(r.locale==="zh-CN"?"-ZH":"-EN");
    const url="/api/v1/public/sample-reports/"+sample_code+"/file?format=";
    return {...r,...labels(r.source_kind),is_test_sample:r.source_kind==="synthetic",sample_code,
      online_html_url:url+"html",pdf_url:url+"pdf"};
  });
}
