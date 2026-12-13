import { z } from "zod";
import type { DB } from "../db";
import { audit, code, event, guard, hash, lock, one, organization, revision, role, uuid, type Actor } from "./common";
import { emitCommunicationEvent } from "./communications";
import { approvedIntakeAdviceSql, savePhoto } from "./intake";
import { normalizeLocaleTag, type EnabledLocale } from "./locale-contract";
import { hasStaffAccess, staffAccess } from "./staff-access";
import { customerIncidentProposal } from "./storage";
import { operationNoteLimit } from "./order-note-limits";

function inferTextLocale(text: string, hint?: string | null): EnabledLocale {
  const norm = normalizeLocaleTag(hint);
  if (norm === "zh-CN") return "zh-CN";
  if (norm === "en-US") return "en-US";
  return /[\u4e00-\u9fff]/.test(text) ? "zh-CN" : "en-US";
}

// Lock a proposed owner after the affected ticket rows (if any). Offboarding
// locks in the same order, then rechecks the complete open set. Re-read grants
// after the user lock: a role/status change may have finished while we waited.
export async function activeTicketOwner(db: DB, userId: string | null) {
  if (!userId) return null;
  const account = (await db.query<{id:string; name:string}>(
    `select u.id, coalesce(u.display_name,u.id::text) as name from users u
      where u.id=$1 and u.status='active' for share of u`, [userId])).rows[0];
  if (!account) return null;
  const eligible = await db.query(
    `select 1 from staff_roles r left join staff_profiles p on p.user_id=r.user_id
       where r.user_id=$1 and r.role in ('support','super_admin')
         and (p.user_id is null or (p.employment_status='active' and p.account_security_status='active'))
       limit 1`, [userId]);
  return eligible.rowCount ? account : null;
}

async function supportQueueRecipients(db: DB, assigneeId: string | null) {
  if (assigneeId) return [{ userId: assigneeId, kind: "staff" as const }];
  const { rows } = await db.query<{ user_id: string }>(
    `select distinct sr.user_id
     from staff_roles sr
     join users u on u.id = sr.user_id
     where sr.role in ('support', 'super_admin') and u.status = 'active'`,
  );
  return rows.map((r) => ({ userId: r.user_id, kind: "staff" as const }));
}

const body=z.string().trim().min(2).max(2000);
const version=z.number().int().positive();
const publicInquiryLimit=5;
export const publicInquiry=z.object({
  email:z.string().trim().toLowerCase().pipe(z.email().max(254)),
  category_id:z.uuid(),sample_count:z.number().int().positive().max(2147483647),
  description:z.string().trim().min(1).max(1000),
});
export const customerTicketMessage=z.object({revision:version,body});
export const orderInstructionRequest=z.object({body:z.string().trim().min(2).max(500)}).strict();
export const customerCaseQuery=z.object({
  q:z.string().trim().max(80).default(""),
  state:z.enum(["open","waiting_customer","waiting_internal","resolved","closed"]).optional(),
  page:z.coerce.number().int().min(1).max(10000).default(1),
});
export const staffTicketEvent=z.discriminatedUnion("kind",[
  z.object({kind:z.literal("claim"),revision:version}),
  z.object({kind:z.literal("assign"),revision:version,assignee_id:z.uuid().nullable(),body:body.optional()}),
  z.object({kind:z.literal("reply"),revision:version,body,reply_by:z.iso.datetime().optional()}),
  z.object({kind:z.literal("internal_note"),revision:version,body}),
  z.object({kind:z.literal("resolve"),revision:version,body}),
  z.object({kind:z.literal("decide_order_instruction"),revision:version,
    decision:z.enum(["confirmed","declined"]),body:z.string().trim().min(2).max(operationNoteLimit)}),
]);

const instructionOrderStates=["awaiting_payment","awaiting_samples","samples_ready","queued"];

export async function requestOrderInstruction(db:DB,actor:Actor,orderId:string,note:string) {
  const {submitOrderInstruction}=await import("./order-instructions");
  return submitOrderInstruction(db,actor,orderId,{body:note});
}

async function orderAcceptsAdditionalInstructions(db:DB,orderId:string,orgId:string,write=false) {
  const order=await one<{state:string;inspection_started:boolean}>(db,`select o.state,
    exists(select 1 from order_lines l join inspection_tasks t on t.order_line_id=l.id
      where l.order_id=o.id and t.state not in ('READY','VOID')) inspection_started
    from orders o where o.id=$1 and o.org_id=$2${write?" for update of o":""}`,[orderId,orgId]);
  return instructionOrderStates.includes(order.state)&&!order.inspection_started;
}

export async function inquiryCategories(db:DB) {
  return (await db.query(`select id,labels->>'en' label,labels->>'zh-CN' label_zh from categories
    where status in ('ACTIVE','PLANNED') and nullif(labels->>'en','') is not null order by label,id`)).rows;
}
export async function createPublicInquiry(db:DB,actor:Actor|null,browser:string,input:z.infer<typeof publicInquiry>) {
  const org=actor?organization(actor):null;
  const {email,category_id,sample_count,description}=input;
  const emailKey=hash(email),browserKey=hash(browser);
  await lock(db,"public-inquiry:email:"+emailKey);
  await lock(db,"public-inquiry:browser:"+browserKey);
  const {by_email,by_browser}=await one<{by_email:number;by_browser:number}>(db,`select
    count(*) filter (where details->>'email_key'=$1)::int by_email,
    count(*) filter (where details->>'browser_key'=$2)::int by_browser
    from tickets where category='non_standard_quote' and created_at>=now()-interval '1 hour'
    and (details->>'email_key'=$1 or details->>'browser_key'=$2)`,[emailKey,browserKey]);
  guard(by_email<publicInquiryLimit&&by_browser<publicInquiryLimit,"INQUIRY_RATE_LIMIT","Too many inquiries. Try again later.",429);
  const category=(await db.query(`select labels from categories where id=$1 and status in ('ACTIVE','PLANNED')
    and nullif(labels->>'en','') is not null for share`,[category_id])).rows[0];
  guard(category,"INQUIRY_CATEGORY_UNAVAILABLE","Select an available category.",422);
  const id=uuid(),public_no=code("C-"),origLocale=inferTextLocale(description);
  await db.query(`insert into tickets(id,public_no,org_id,category,subject,details,next_action_at,original_locale,source_channel)
    values($1,$2,$3,'non_standard_quote','Custom inspection inquiry',$4,now()+interval '24 hours',$5,'public_inquiry')`,
    [id,public_no,org,{public_inquiry:true,contact_email:email,category_id,category_labels:category.labels,sample_count,
      email_key:emailKey,browser_key:browserKey},origLocale]);
  await append(db,actor,id,"message",description,[],origLocale);
  const staffRecipients=await supportQueueRecipients(db,null);
  if(staffRecipients.length>0) {
    await emitCommunicationEvent(db,{
      sourceKind:"auto_event",
      eventType:"ticket.created",
      entityType:"tickets",
      entityId:id,
      dedupeKey:`ticket.created:${id}`,
      metadata:{ticket_id:id,public_no,category:"non_standard_quote",public_inquiry:true},
      createdBy:actor?.id??null,
      channels:["in_app"],
      recipients:staffRecipients,
    });
  }
  return {public_no,...(org?{case_id:id}:{})};
}

// Routing is editable independently of issue category. Only publish approved
// customer-facing names; unknown historical routes do not imply a support team.
const customerTeams:Record<string,[string,string]>={
  customer_support:["Customer support","客户支持"],warehouse_ops:["Warehouse operations","仓储运营"],
  qc_qa:["Quality team","质检与复核"],logistics_billing:["Logistics and billing","物流与结算"],
  finance:["Finance","财务"],super_admin:["Operations","运营管理"],
};
export function customerTeamLabels(team:unknown) {
  const [handling_team,handling_team_zh]=typeof team==="string"&&Object.hasOwn(customerTeams,team)
    ?customerTeams[team]:["Team unavailable","处理团队未知"];
  return {handling_team,handling_team_zh};
}

// This gate follows a verified review source, not a mutable category, title or
// customer-supplied flag. Ordinary inquiries and dedicated decisions stay separate.
export function needsPublicReviewResult(details:Record<string,unknown>) {
  return details.after_sales_kind==="re_inspect" ||
    Boolean(details.business_report_id && details.warehouse_item_id && details.affected_release_id);
}

// A support request can acquire a physical review after intake. A completed
// collaboration note is not a warehouse result. Use the correction service's
// immutable decisions, including a genuine outbound limitation, without
// copying private task evidence or employee notes into the customer response.
export async function ticketReviewGate(db:DB,id:string,orgId:string|null,details:Record<string,unknown>) {
  const required=needsPublicReviewResult(details);
  if (!orgId) return {required,pending:false,basis:null};
  const {rows}=await db.query<{
    collaboration_id:string; case_id:string|null; status:string|null; new_release_id:string|null;
    opening_id:string|null; scoped_items:unknown; final:boolean|null;
  }>(`SELECT tc.id AS collaboration_id, c.id AS case_id, c.status, c.new_release_id,
      opened.id AS opening_id, opened.after->'scoped_item_ids' AS scoped_items,
      (opened.actor_type='staff' AND opened.actor_id=c.opened_by AND tc.created_by=c.opened_by
       AND opened.after->>'source_ticket_id'=k.id::text
       AND opened.after->>'scope_contract'='published_samples_v1'
       AND opened.after->>'business_report_id'=c.business_report_id::text
       AND opened.after->>'affected_release_id'=c.affected_release_id::text
       AND opened.after->>'physical_custody_at_open'=c.physical_custody_at_open
       AND opened.after->'frozen_item_ids'=to_jsonb(c.frozen_item_ids)
       AND (opened.after->'scoped_item_ids') @> to_jsonb(c.frozen_item_ids)
       AND EXISTS (SELECT 1 FROM report_publish_releases original
         WHERE original.id=c.affected_release_id AND original.org_id=k.org_id AND original.order_id=c.order_id
           AND original.business_report_id=c.business_report_id AND original.fact_version_id=c.affected_fact_version_id)
       AND c.closed_by IS NOT NULL AND c.closed_at IS NOT NULL AND (
        (c.status='closed_with_limitations' AND nullif(btrim(c.reinspection_blocked_reason),'') IS NOT NULL)
        OR (c.status='superseded' AND EXISTS (
          SELECT 1 FROM report_publish_releases r
          JOIN report_fact_versions f ON f.id=r.fact_version_id AND f.fact_hash=r.fact_hash
            AND f.org_id=r.org_id AND f.business_report_id=r.business_report_id
          WHERE r.id=c.new_release_id AND r.org_id=c.org_id AND r.order_id=c.order_id
            AND r.business_report_id=c.business_report_id AND r.release_kind='amendment'
            AND f.facts#>>'{reinspection,case_id}'=c.id::text
            AND f.facts#>>'{reinspection,source_release_id}'=c.affected_release_id::text
        ) AND work.approved)
      )) AS final
    FROM ticket_collaborations tc JOIN tickets k ON k.id=tc.ticket_id
    LEFT JOIN report_correction_cases c ON tc.linked_entity_type='report_correction_cases'
      AND c.id::text=tc.linked_entity_id AND c.org_id=tc.org_id AND c.org_id=k.org_id
      AND (k.order_id IS NULL OR c.order_id=k.order_id)
      AND (k.details->>'business_report_id' IS NULL OR k.details->>'business_report_id'=c.business_report_id::text)
      AND (k.details->>'affected_release_id' IS NULL OR k.details->>'affected_release_id'=c.affected_release_id::text)
    LEFT JOIN audit_events opened ON opened.entity_type='report_correction_case' AND opened.entity_id=c.id
      AND opened.action='report_correction_opened'
    CROSS JOIN LATERAL (
      SELECT count(*)>0 AS started, bool_and(t.state='QA_APPROVED' AND rt.warehouse_item_id=ANY(c.frozen_item_ids)) AS approved
      FROM report_reinspection_tasks rt JOIN inspection_tasks t ON t.id=rt.task_id
      WHERE rt.correction_case_id=c.id
    ) work
    WHERE tc.ticket_id=$1 AND k.org_id=$2 AND (
      tc.collab_type='reinspection_retest'
      OR (tc.linked_entity_type='report_correction_cases' AND (
        c.id IS NULL OR tc.collab_type='outbound_limitation_review' OR c.correction_kind='reinspection_required'
        OR c.status IN ('reinspection_in_progress','awaiting_qa_revision') OR work.started
        OR EXISTS (SELECT 1 FROM audit_events started
          WHERE started.entity_type='report_correction_case' AND started.entity_id=c.id
            AND started.action='report_correction_reinspection_started' AND started.actor_type='staff')))
    ) ORDER BY tc.id`,[id,orgId]);
  if (!rows.length) return {required,pending:false,basis:null};

  // One order request may span several published reports. Each opening
  // certifies only its selected samples. Even a fully outbound decision must
  // cover exactly the original request, never just an empty frozen set.
  const ids=z.array(z.uuid().toLowerCase()).min(1);
  const expected=details.after_sales_kind==="re_inspect"
    ? ids.safeParse(details.reinspection_item_ids)
    : details.warehouse_item_id!==undefined || details.report_review_intent==="reinspection_request"
      ? ids.safeParse([details.warehouse_item_id]) : null;
  const covered=new Set<string>();
  const links=new Set<string>();
  let pending=false;
  for (const row of rows) {
    const scope=ids.safeParse(row.scoped_items);
    if (!row.final || !scope.success || links.has(row.collaboration_id)) pending=true;
    links.add(row.collaboration_id);
    if (scope.success) for (const item of scope.data) covered.add(item);
  }
  if (expected && (!expected.success || new Set(expected.data).size!==covered.size ||
      expected.data.some(item=>!covered.has(item)))) pending=true;
  // A new collaboration invalidates a previously sent conclusion even if no
  // new public message was added and the ticket is still in the same round.
  return {required:true,pending,
    basis:hash(JSON.stringify(rows.map(r=>[r.collaboration_id,r.case_id,r.opening_id,r.status,r.new_release_id])))};
}

// All conversation writers first lock the ticket. The public-message count
// invalidates an earlier result on *any* further message, even with tied dates.
// The reopen count also covers staff reopenings that add only a private note.
export async function currentPublicReviewResult(
  db:DB,id:string,orgId:string,gate:Awaited<ReturnType<typeof ticketReviewGate>>,
) {
  const {rows:[result]}=await db.query<{id:string}>(`
    SELECT e.id
    FROM tickets k
    JOIN ticket_lifecycle_history h ON h.ticket_id=k.id AND h.event_type='translated_public_reply'
    JOIN ticket_events e ON e.ticket_id=k.id AND e.id::text=h.details->>'review_result_event_id'
    JOIN ticket_message_translations m ON m.ticket_event_id=e.id AND m.ticket_id=k.id AND m.org_id=k.org_id
    WHERE k.id=$1 AND k.org_id=$2 AND k.state<>'waiting_customer'
      AND (k.state='closed' OR (NOT $3::boolean AND
        (h.details->>'reinspection_basis') IS NOT DISTINCT FROM $4::text))
      AND h.details->>'review_round'=k.reopen_count::text
      AND h.details->>'public_message_count'=(
        SELECT count(*)::text FROM ticket_events p
        WHERE p.ticket_id=k.id AND p.kind='message' AND p.visibility='public')
      AND e.kind='message' AND e.visibility='public' AND e.source_channel='staff_portal'
      AND e.actor_type='staff' AND e.actor_id=h.actor_id AND e.translation_confirmed_by=e.actor_id
      AND m.direction='outbound_staff' AND m.translation_status='human_confirmed' AND m.reviewed_by=e.actor_id
      AND m.target_locale=e.delivered_locale AND m.frozen_at IS NOT NULL
      AND m.frozen_sent_snapshot=e.delivered_body_snapshot AND length(btrim(m.frozen_sent_snapshot))>=2
    LIMIT 1`,[id,orgId,gate.pending,gate.basis]);
  return result?.id??null;
}

async function ticket(db:DB,actor:Actor,id:string,orderNumber:string|null,write=false) {
  const org=actor.kind==="customer"?organization(actor):null;
  if(org===null)role(actor,...staffAccess.orders);
  return one(db,`select k.id,k.org_id,k.order_id,k.public_no,k.subject,k.category,k.state,k.revision,k.created_at,k.resolved_at,k.next_action_at,k.assignee_id,
    k.original_locale,k.source_channel,k.support_team,k.merged_into_ticket_id,u.display_name assignee,o.public_no order_number,o.state order_state,k.details
    from tickets k left join orders o on o.id=k.order_id and o.org_id=k.org_id left join users u on u.id=k.assignee_id
    where k.id=$1 and ($2::uuid is null or k.org_id=$2) and ($3::text is null or o.public_no=$3)${write?" for update of k":""}`,
    [id,org,orderNumber]);
}
export async function caseDetail(db:DB,actor:Actor,id:string,orderNumber:string|null) {
  const k=await ticket(db,actor,id,orderNumber);
  const parcel=k.details.parcel_advice_id?(await db.query(`select a.id,t.tracking_norm from package_advices a
    left join tracking_records t on t.advice_id=a.id and t.closed_at is null
    where a.id::text=$1 and a.org_id=$2`,[k.details.parcel_advice_id,k.org_id])).rows[0]??null:null;
  const related=actor.kind==="customer"?(await db.query(`select id,public_no,state,
    case when id::text=$3 then 'parent' when id::text=$4 then 'primary' else 'follow_up' end relation
    from tickets where org_id=$1 and id<>$2::uuid and (
      id::text=$3 or id::text=$4 or details->>'follow_up_of_ticket_id'=$2::uuid::text
    ) order by created_at desc,id desc limit 50`,
    [k.org_id,k.id,k.details.follow_up_of_ticket_id??null,k.merged_into_ticket_id??null])).rows:undefined;
  const source=k.org_id&&(k.details.business_report_id||k.details.statement_id||k.details.warehouse_item_id||k.details.shipment_id)?(await db.query(`select
    (select r.report_code from report_business_reports r where r.id::text=$2 and r.org_id=$1 and r.order_id=$4
      and exists(select 1 from report_publish_releases p where p.business_report_id=r.id and p.org_id=r.org_id and p.order_id=r.order_id)) report_code,
    (select jsonb_build_object('release_code',p.release_code,'fact_version',f.fact_version,
       'intent',case when $8::text in ('reinspection_request','evidence_only') then $8::text end)
       from report_publish_releases p join report_fact_versions f on f.id=p.fact_version_id
         and f.org_id=p.org_id and f.business_report_id=p.business_report_id and f.fact_hash=p.fact_hash
       where p.id::text=$7 and p.org_id=$1 and p.order_id=$4 and p.business_report_id::text=$2) report_release,
    (select b.statement_no from billing_statements b where b.id::text=$3 and b.org_id=$1) statement_no,
    (select w.code from warehouse_items w where w.id::text=$5 and w.org_id=$1 and w.parent_item_id is null) item_code,
    (select jsonb_build_object('id',s.id,'tracking_norm',s.tracking_norm,'shipped_at',s.shipped_at)
       from shipments s join dispatch_batches b on b.id=s.batch_id
       where s.id::text=$6 and b.org_id=$1 and s.shipped_at is not null) shipment`,
    [k.org_id,k.details.business_report_id??null,k.details.statement_id??null,k.order_id,
      k.details.warehouse_item_id??null,k.details.shipment_id??null,
      k.details.affected_release_id??null,k.details.report_review_intent??null])).rows[0]:undefined;
  const ownershipReview=k.category==="identity_unclear"&&k.details.proof_id?{
    tracking_no:k.details.tracking_no,
    decision:k.details.decision??null,
    proof_id:k.details.proof_id,
    advice_id:k.details.decision==="approve"?(await one(db,`select ${approvedIntakeAdviceSql} advice_id from tickets k where id=$1`,[id])).advice_id:null,
  }:null;
  const {rows:events}=await db.query(`select e.id,e.actor_type,e.kind,coalesce(case when $2::boolean then e.body else coalesce(e.delivered_body_snapshot,e.body) end,e.body) as body,
    e.original_locale,e.delivered_locale,e.media_ids,e.created_at,
    case when $2::boolean then u.display_name else null end actor_name
    from ticket_events e left join users u on u.id=e.actor_id
    where e.ticket_id=$1 and ($2::boolean or (e.kind='message' and e.visibility='public')) order by e.created_at,e.id`,[id,actor.kind==="staff"]);
  if(actor.kind==="customer") {
    const referenced=[...new Set<string>(events.flatMap(event=>event.media_ids??[]))];
    if(referenced.length) {
      const receivingIds=new Set((await db.query<{id:string}>(
        "SELECT id FROM media_assets WHERE id=ANY($1::uuid[]) AND org_id=$2 AND kind='label_photo'",
        [referenced,k.org_id],
      )).rows.map(row=>row.id));
      if(receivingIds.size) {
        const accessible=new Set(k.order_id?(await (await import("./media")).publishedReceivingPhotos(db,actor,{
          orderId:k.order_id,ticketId:k.id,
        })).map(row=>row.id):[]);
        for(const entry of events)entry.media_ids=(entry.media_ids??[]).filter((mediaId:string)=>
          !receivingIds.has(mediaId)||accessible.has(mediaId));
      }
    }
  }
  const recovery=actor.kind==="staff"?(await db.query(`select r.id,r.user_id,r.state,r.requested_by as support_reviewer_id,
    r.approved_by as admin_approver_id,r.execute_after as executable_after,r.executed_at,p.receiving_code,u.status as user_status
    from recovery_requests r left join users u on u.id=r.user_id left join customer_receiving_profiles p on p.user_id=u.id
    where r.evidence_ticket_id=$1 order by r.verified_at desc nulls last limit 1`,[id])).rows[0]??null:null;
  const incidentRow=(await db.query(`select ic.id,ic.item_id,s.code as item_code,ic.order_line_id,ic.state,ic.resolution,ic.payment_proof
    from incident_cases ic left join warehouse_items s on s.id=ic.item_id
    where ic.ticket_id=$1 limit 1`,[id])).rows[0]??null;
  const res=(incidentRow?.resolution??{}) as Record<string,unknown>;
  const proof=(incidentRow?.payment_proof??{}) as Record<string,unknown>;
  const incident=incidentRow?{
    id:incidentRow.id,
    item_id:incidentRow.item_id,
    item_code:incidentRow.item_code,
    order_line_id:incidentRow.order_line_id,
    kind:res.kind??"damage",
    status:incidentRow.state,
    summary_en:res.summary_en??"",
    ...customerIncidentProposal(incidentRow.state,res),
    paid:Boolean(incidentRow.payment_proof),
    payout_reference:proof.payout_reference??null,
    payout_method:proof.payout_method??null,
    paid_amount_cents:proof.paid_amount_cents??null,
    resolved_at:proof.paid_at??null,
    ...(actor.kind==="staff"?{internal_note:res.internal_note??null,proposal_summary_en:res.proposal_summary_en??null,
      service_refund_cents:res.service_refund_cents??0,compensation_cents:res.compensation_cents??0,currency:res.currency??"USD",
      customer_decision:res.customer_decision??null,customer_note:res.customer_note??null}:{}),
  }:null;
  const staffCandidates=actor.kind==="staff"?(await db.query(`select distinct u.id,coalesce(u.display_name,u.id::text) as display_name
    from users u join staff_roles sr on sr.user_id=u.id
    where u.status='active' and sr.role in ('support','super_admin')
    order by display_name,u.id`)).rows:[];
  const customer=(actor.kind==="staff"&&k.org_id)?(await db.query(`select u.id user_id,p.org_id,p.receiving_code,u.display_name,u.status,
    e.original_email email
    from customer_receiving_profiles p join users u on u.id=p.user_id left join user_emails e on e.user_id=u.id and e.is_primary
    where p.org_id=$1 limit 1`,[k.org_id])).rows[0]??null:null;
  const linkedPaymentId=actor.kind==="staff"&&typeof k.details?.payment_id==="string"?k.details.payment_id:null;
  const linkedChargeItemId=actor.kind==="staff"&&typeof k.details?.charge_item_id==="string"?k.details.charge_item_id:null;
  const linkedInstruction=actor.kind==="staff"&&k.details.order_instruction?(
    await db.query<{id:string;public_no:string;status:string;category:string;fee_delta_cents:number;applied_at:string|null}>(
      `select id,public_no,status,category,fee_delta_cents,applied_at from order_inspection_instructions where ticket_id=$1 limit 1`,
      [id],
    )
  ).rows[0]??null:null;
  const gate=await ticketReviewGate(db,k.id,k.org_id,k.details);
  const reviewEventId=gate.required ? await currentPublicReviewResult(db,k.id,k.org_id,gate) : null;
  return {id:k.id,public_no:k.public_no,subject:k.subject,category:k.category,state:k.state,revision:k.revision,
    ...(actor.kind==="staff"&&gate.pending&&k.state!=="closed"?{review_result_pending:true}:{}),
    ...(gate.required?{review_result_required:true,review_result_event_id:events.some(e=>e.id===reviewEventId)?reviewEventId:null}:{}),
    original_locale:k.original_locale,source_channel:k.source_channel,merged_into_ticket_id:k.merged_into_ticket_id,
    created_at:k.created_at,resolved_at:k.resolved_at,
    next_action_at:k.next_action_at,order_number:k.order_number,
    ...customerTeamLabels(k.support_team),assigned:Boolean(k.assignee_id),
    ...(k.details.order_instruction?{order_instruction:{decision:k.details.order_instruction_decision??null,
      ...(actor.kind==="staff"?{can_confirm:await orderAcceptsAdditionalInstructions(db,k.order_id,k.org_id)}:{})}}:{}),
    ...(linkedInstruction?{linked_instruction:linkedInstruction}:{}),
    discrepancy_resolution:typeof k.details?.discrepancy_resolution==="string"?k.details.discrepancy_resolution:null,
    ...(actor.kind==="staff"?{order_state:k.order_state,customer,linked_payment_id:linkedPaymentId,linked_charge_item_id:linkedChargeItemId}:{}),
    ...(related?.length?{related_cases:related}:{}),...(source?{source}:{}),
    incident,...(parcel?{parcel}:{}),
    ...(ownershipReview?{ownership_review:ownershipReview}:{}),
    ...(actor.kind==="staff"?{assignee_id:k.assignee_id,assignee:k.assignee,account_recovery:recovery,staff_candidates:staffCandidates,
      ...(k.details.public_inquiry?{inquiry:{contact_email:k.details.contact_email,category:k.details.category_labels,
        sample_count:k.details.sample_count,portal_reply:!!k.org_id}}:{})}:{}),events};
}
export async function canReadCasePhoto(db:DB,actor:Actor,id:string) {
  const staff=actor.kind==="staff"&&hasStaffAccess(actor.roles,staffAccess.orders);
  const org=actor.kind==="customer"?organization(actor):null;
  if(!staff&&!org)return false;
  const match=await db.query(`select 1 from ticket_events e join tickets k on k.id=e.ticket_id
    where $1=any(e.media_ids) and ($2::boolean or (k.org_id=$3 and e.kind='message' and e.visibility='public')) limit 1`,[id,staff,org]);
  return !!match.rowCount;
}

export async function customerCaseHistory(db:DB,actor:Actor,{q,state,page}:z.infer<typeof customerCaseQuery>) {
  const pageSize=20;
  const {rows}=await db.query(`select k.id,k.public_no,k.subject,k.category,k.state,k.created_at,k.next_action_at,
      (k.assignee_id is not null) assigned,
      k.support_team,
      o.public_no order_no,
      greatest(k.created_at,k.resolved_at,(select max(e.created_at) from ticket_events e
        where e.ticket_id=k.id and e.kind='message')) updated_at
    from tickets k left join orders o on o.id=k.order_id and o.org_id=k.org_id
    where k.org_id=$1 and ($2::text is null or k.state=$2)
      and ($3='' or strpos(upper(k.public_no),upper($3))>0 or strpos(upper(o.public_no),upper($3))>0)
    order by updated_at desc,k.id desc limit $4 offset $5`,[organization(actor),state??null,q,pageSize+1,(page-1)*pageSize]);
  return {rows:rows.slice(0,pageSize).map(({support_team,...row})=>({...row,...customerTeamLabels(support_team)})),
    page,has_more:rows.length>pageSize};
}
export async function staffTicketQueue(
  db:DB,
  actor:Actor,
  state:string|null,
  reference:string|null,
  category:string|null=null,
  assignee:string|null=null
) {
  role(actor,...staffAccess.orders);
  const {rows}=await db.query(`select k.id,k.public_no,k.subject,k.category,k.state,k.next_action_at,k.created_at,
      k.assignee_id,u.display_name assignee,o.public_no order_number,o.state order_state,
      crp.user_id customer_user_id,crp.receiving_code,cu.display_name customer_name,
      k.details->>'priority' priority,
      (select e.created_at from ticket_events e where e.ticket_id=k.id and e.actor_type='customer' order by e.created_at desc limit 1) last_customer_at,
      (select left(e.body,140) from ticket_events e where e.ticket_id=k.id and e.kind='message' order by e.created_at desc limit 1) latest_message
    from tickets k left join users u on u.id=k.assignee_id
    left join orders o on o.id=k.order_id and o.org_id=k.org_id
    left join customer_receiving_profiles crp on crp.org_id=k.org_id
    left join users cu on cu.id=crp.user_id
    where ($1::text is null or k.state=$1)
      and ($2::text is null or k.public_no=$2 or replace(upper(k.public_no),'-','')=replace(upper($2),'-','') or o.public_no=$2 or replace(upper(coalesce(o.public_no,'')),'-','')=replace(upper($2),'-','') or upper(coalesce(crp.receiving_code,''))=$2 or replace(upper(coalesce(crp.receiving_code,'')),'-','')=replace(upper($2),'-',''))
      and ($3::text is null or k.category=$3)
      and ($4::text is null
        or ($4='unassigned' and k.assignee_id is null)
        or ($4='mine' and k.assignee_id=$5::uuid)
        or ($4 not in ('unassigned','mine') and k.assignee_id::text=$4))
    order by k.next_action_at nulls last,k.created_at desc,k.id limit 100`,[state,reference,category,assignee,actor.id]);
  return {rows};
}
async function append(db:DB,actor:Actor|null,id:string,kind:string,message:string,mediaIds:string[]=[],origLocale?:EnabledLocale){
  const eventId=uuid();
  const resolvedLocale=origLocale??inferTextLocale(message);
  const visibility=kind==="message"?"public":"internal";
  const sourceChannel=actor?.kind==="staff"?"staff_portal":"portal";
  await db.query("insert into ticket_events(id,ticket_id,actor_type,actor_id,kind,visibility,source_channel,body,media_ids,original_locale,delivered_locale,delivered_body_snapshot) values($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)",
    [eventId,id,actor?.kind??"customer",actor?.id??null,kind,visibility,sourceChannel,message,mediaIds,resolvedLocale,visibility==="public"?resolvedLocale:null,visibility==="public"?message:null]);
  await audit(db,actor,"ticket_"+kind,"tickets",id,{event_id:eventId});
}
function ensureOpen(state:string) {
  guard(!["resolved","closed"].includes(state),"CASE_CLOSED","This support case is closed.");
}
export async function replyToCase(db:DB,actor:Actor,id:string,input:z.infer<typeof customerTicketMessage>,photo?:Buffer|Buffer[]) {
  organization(actor);
  const k=await ticket(db,actor,id,null,true);
  revision(k.revision,input.revision);
  ensureOpen(k.state);
  const photos=Array.isArray(photo)?photo:photo?[photo]:[];
  const media:string[]=[];
  for(const bytes of photos) media.push((await savePhoto(db,actor,bytes,"attachment")).id);
  const origLocale=inferTextLocale(input.body);
  await append(db,actor,id,"message",input.body,media,origLocale);
  await db.query(`update tickets set state='waiting_internal',next_action_at=now()+interval '24 hours',revision=revision+1 where id=$1`,[id]);
  const staffRecipients=await supportQueueRecipients(db,k.assignee_id??null);
  if(staffRecipients.length>0) {
    await emitCommunicationEvent(db,{
      sourceKind:"auto_event",
      eventType:"ticket.customer_replied",
      entityType:"tickets",
      entityId:id,
      entityVersion:k.revision+1,
      orderId:k.order_id??null,
      orderPublicNo:k.order_number??null,
      dedupeKey:`ticket.customer_replied:${id}:r${k.revision+1}`,
      metadata:{ticket_id:id,public_no:k.public_no,category:k.category},
      createdBy:actor.id,
      channels:["in_app"],
      recipients:staffRecipients,
    });
  }
  return {id,state:"waiting_internal",revision:k.revision+1};
}
export async function writeStaffTicket(db:DB,actor:Actor,id:string,input:z.infer<typeof staffTicketEvent>, photos:Buffer[]=[]) {
  role(actor,...staffAccess.orders);
  if(input.kind==="decide_order_instruction") {
    const pre=(await db.query<{org_id:string|null;instr_id:string|null}>(
      `select k.org_id,(select id from order_inspection_instructions where ticket_id=k.id limit 1) as instr_id
       from tickets k where k.id=$1`,[id]
    )).rows[0];
    if(pre?.org_id) await lock(db,"org:"+pre.org_id);
    if(pre?.instr_id) await lock(db,"order_instruction:"+pre.instr_id);
  }
  const k=await ticket(db,actor,id,null,true);
  revision(k.revision,input.revision);
  ensureOpen(k.state);
  let state=k.state,assignee=k.assignee_id,due=k.next_action_at;
  let resultId:string|null=null;
  if(input.kind==="claim") {
    guard(!assignee||assignee===actor.id,"CASE_ASSIGNED","This case is already assigned to another employee.");
    guard(await activeTicketOwner(db,actor.id),"ASSIGNEE_INVALID","Only active support staff can claim a case.",422);
    if(assignee===actor.id)return {id,state,revision:k.revision};
    assignee=actor.id;
    await append(db,actor,id,"state_change","Assigned to current employee.");
  } else if(input.kind==="assign") {
    if(input.assignee_id) {
      const target=await activeTicketOwner(db,input.assignee_id);
      guard(target,"ASSIGNEE_INVALID","Select an active support or admin employee.",422);
      assignee=target.id;
      await append(db,actor,id,"state_change",input.body?.trim()||`Assigned to ${target.name}.`);
    } else {
      assignee=null;
      await append(db,actor,id,"state_change",input.body?.trim()||"Unassigned from current employee.");
    }
  } else {
    guard(assignee===actor.id||actor.roles.includes("super_admin"),"CASE_ASSIGNED","Claim this case before making changes.");
    if(input.kind==="decide_order_instruction") {
      guard(k.details.order_instruction===true&&k.order_id&&k.org_id,"ORDER_INSTRUCTION_UNAVAILABLE","This case is not an inspection instruction request.",422);
      const linkedInstr=(await db.query<{
        id:string;
        category:string;
        fee_delta_cents:number;
        high_risk_flags:string[]|null;
        destructive_test_risk:boolean;
        objective_measurement_only:boolean;
        retest_required:boolean;
        post_publish_revision_required:boolean;
        measurement_spec_version_id:string|null;
        status:string;
      }>(
        `select id,category,fee_delta_cents,high_risk_flags,
                destructive_test_risk,objective_measurement_only,retest_required,
                post_publish_revision_required,measurement_spec_version_id,status
         from order_inspection_instructions where ticket_id=$1 for update`,[id]
      )).rows[0];
      if(linkedInstr) {
        guard(
          ["requested","assessed"].includes(linkedInstr.status),
          "INSTRUCTION_NOT_ACTIONABLE",
          `Linked instruction in status '${linkedInstr.status}' must be managed through the Instructions Workbench.`,
          409,
        );
        guard(
          linkedInstr.category==="general_note" &&
            Number(linkedInstr.fee_delta_cents??0)===0 &&
            (!Array.isArray(linkedInstr.high_risk_flags)||linkedInstr.high_risk_flags.length===0) &&
            !linkedInstr.destructive_test_risk &&
            !linkedInstr.objective_measurement_only &&
            !linkedInstr.retest_required &&
            !linkedInstr.post_publish_revision_required &&
            !linkedInstr.measurement_spec_version_id,
          "INSTRUCTION_REQUIRES_STRUCTURED_ASSESSMENT",
          "Structured, spec-linked, risk-flagged, or fee-bearing instructions must be assessed and customer-authorized via the Instructions Workbench.",
          409,
        );
      }
      if(input.decision==="confirmed") {
        guard(await orderAcceptsAdditionalInstructions(db,k.order_id,k.org_id,true),"ORDER_INSTRUCTION_TOO_LATE",
          "Inspection has started or the order is unavailable. Explain the outcome in the support case.",409);
        await audit(db,actor,"customer_instruction_confirmed","orders",k.order_id,{body:input.body,ticket_id:id});
      }
      if(linkedInstr) {
        const nextInstrStatus=input.decision==="confirmed"?"approved":"rejected";
        await db.query(
          `update order_inspection_instructions
           set status=$2,
               assessment_note_en=$3,
               assessed_by=$4,
               assessed_at=now(),
               approved_by=case when $2='approved' then $4 else approved_by end,
               approved_at=case when $2='approved' then now() else approved_at end,
               declined_at=case when $2='rejected' then now() else declined_at end,
               decline_reason=case when $2='rejected' then $3 else decline_reason end,
               revision=revision+1,
               updated_at=now()
           where id=$1`,
          [linkedInstr.id,nextInstrStatus,input.body,actor.id]
        );
        const nextVer=(await db.query<{v:number}>(
          "select coalesce(max(version),0)::int+1 as v from order_instruction_versions where instruction_id=$1",[linkedInstr.id]
        )).rows[0]!.v;
        await db.query(
          `insert into order_instruction_versions(instruction_id,org_id,version,event_type,status_snapshot,actor_id,actor_role,snapshot)
           values($1,$2,$3,$4,$5,$6,$7,$8::jsonb)`,
          [linkedInstr.id,k.org_id,nextVer,`ticket_decision_${input.decision}`,nextInstrStatus,actor.id,actor.roles.join(","),
            JSON.stringify({ticket_id:id,decision:input.decision,body:input.body})]
        );
      }
      await append(db,actor,id,"message",input.body);
      await db.query("update tickets set details=details||$2::jsonb where id=$1",[id,{order_instruction_decision:input.decision}]);
      await event(db,"ticket.reply",{ticket_id:id,org_id:k.org_id});
      state="resolved";due=null;
    } else if(input.kind==="resolve") {
      guard(k.category!=="identity_unclear","CLAIM_DECISION_REQUIRED","Use the separate parcel ownership decision.");
      guard(!k.details.late_comparison_parcel||k.details.warehouse_verified_at,"WAREHOUSE_REVIEW_REQUIRED","The warehouse must complete verification of this late parcel first.");
      guard(!k.details.order_instruction,"INSTRUCTION_DECISION_REQUIRED","Record the instruction decision and reply to the customer.");
      const gate=await ticketReviewGate(db,k.id,k.org_id,k.details);
      if(gate.required) {
        resultId=await currentPublicReviewResult(db,k.id,k.org_id,gate);
        guard(resultId,"INVALID_STATE","Send a confirmed public review result for this round before resolving.",409);
      }
      state="resolved";due=null;
      await append(db,actor,id,"internal_note",input.body);
    } else if(input.kind==="internal_note") {
      const ids:string[]=[];
      for(const bytes of photos) ids.push((await savePhoto(db,actor,bytes,"attachment")).id);
      await append(db,actor,id,"internal_note",input.body,ids);
      await db.query("delete from ticket_drafts where ticket_id=$1 and staff_user_id=$2 and mode='internal_note'",[id,actor.id]);
    } else {
      guard(!k.details.public_inquiry||k.org_id,"CASE_CONTACT_REQUIRED","Contact the guest using the inquiry email and record the follow-up internally.");
      guard(!input.reply_by||new Date(input.reply_by)>new Date(),"INVALID_DEADLINE","Choose a future reply deadline.",422);
      state=input.reply_by?"waiting_customer":"waiting_internal";
      due=input.reply_by??null;
      await append(db,actor,id,"message",input.body);
      if(k.org_id)await event(db,"ticket.reply",{ticket_id:id,org_id:k.org_id});
    }
  }
  await db.query(`update tickets set state=$2,assignee_id=$3,next_action_at=$4,revision=revision+1,
    first_human_reply_at=case when $5='reply' then coalesce(first_human_reply_at,now()) else first_human_reply_at end,
    resolved_at=case when $2='resolved' then now() else resolved_at end where id=$1`,[id,state,assignee,due,input.kind]);
  await db.query(
    `insert into ticket_lifecycle_history(ticket_id,event_type,actor_id,from_state,to_state,from_assignee_id,to_assignee_id,details)
     values($1,$2,$3,$4,$5,$6,$7,$8::jsonb)`,
    [id,"staff_"+input.kind,actor.id,k.state,state,k.assignee_id,assignee,JSON.stringify(resultId?{review_result_event_id:resultId}:{})],
  );
  return {id,state,revision:k.revision+1};
}
