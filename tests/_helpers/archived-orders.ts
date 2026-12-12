/**
 * Historical pre-cart data factory, frozen at 8c2aaec. Test-only. Never a
 * route, fallback, or demo feature. Downstream fulfillment, payment and report
 * tests need the original snapshots and idempotent receipts, not a hand-set
 * order state or a second live order API. Keep these business invariants when
 * exercising pre-migration history. For new sales, use real commerce endpoints.
 */
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import { transaction, type DB } from "../../packages/db";
import { actorForSession, currentTerms, requireCustomerActive, requireTerms } from "../../packages/core/auth";
import { assertOrgCommerceActive } from "../../packages/core/commerce-cart";
import { audit, event, guard, idempotent, isDemo, lock, one, orderCode, organization, Problem, revision, role, unresolvedQuotePayment, uuid, type Actor } from "../../packages/core/common";
import { catalog, activatePaidOrder, expiredManualInspectionPaymentSql, orderDTO, ownOrder, priceSchema, referenceCategorySql } from "../../packages/core/orders";
import { newQuoteValidity } from "../../packages/core/quote-policy";
import { skuNoteLimit } from "../../packages/core/order-note-limits";
import { assertSiteAcceptingOrders } from "../../packages/core/global-config-inventory";

type LineInput={category_id:string; offer_id:string; template_version_id?:string; quantity:number; options?:object; attributes?:object; items?:object[]};
async function validateLineSamples(db:DB,org:string,line:{category_id:string;quantity?:number;options?:unknown;attributes?:unknown;items?:unknown[];draft_items?:unknown[]},service:string) {
  const items=(Array.isArray(line.items)?line.items:Array.isArray(line.draft_items)?line.draft_items:[]) as {category_id?:string;size_label?:string;size?:string;attachment_ids?:unknown}[];
  const attrs=(line.attributes??{}) as {attachment_ids?:unknown;purchase_evidences?:unknown;expected_lines?:unknown};
  const expectedLines=Array.isArray(attrs.expected_lines)?(attrs.expected_lines as {quantity?:unknown}[]):[];
  if(expectedLines.length>0 && typeof line.quantity==="number") {
    const expectedSum=expectedLines.reduce((sum,entry)=>sum+Math.max(0,Math.floor(Number(entry?.quantity)||0)),0);
    guard(
      expectedSum===line.quantity,
      "VALIDATION_FAILED",
      `Expected product lines total (${expectedSum}) must equal commissioned quantity (${line.quantity}).`,
      422
    );
  }
  const lineAttachments=Array.isArray(attrs.attachment_ids)?attrs.attachment_ids:[];
  const evidences=Array.isArray(attrs.purchase_evidences)
    ?(attrs.purchase_evidences as {media_id?:unknown;extraction_status?:unknown;candidates?:unknown}[])
    :[];
  const hasBlockingEvidence=evidences.some(ev=>
    ev?.extraction_status==="pending_reassociation"
  );
  guard(
    !hasBlockingEvidence,
    "VALIDATION_FAILED",
    "Confirm or remove retained purchase evidence from the previous service before saving or requesting a quote.",
    422
  );
  const evidenceMediaIds=evidences.map(e=>e?.media_id).filter(Boolean);
  const itemAttachments=items.flatMap(item=>Array.isArray(item?.attachment_ids)?item.attachment_ids:[]);
  const allAttachments=[...new Set([...lineAttachments,...evidenceMediaIds,...itemAttachments])];
  for(const rawId of allAttachments) {
    const mediaId=z.string().uuid().parse(rawId);
    const media=(await db.query("select 1 from media_assets where id=$1 and org_id=$2 and kind='attachment' and status='ready'",[mediaId,org])).rowCount;
    guard(media,"EVIDENCE_MISMATCH","Attachment does not belong to this account.",422);
  }
  if(service==="compare") {
    const mismatch=items.some(item=>typeof item?.category_id==="string" && item.category_id!==line.category_id);
    const optCategories=(line.options as {item_categories?:unknown})?.item_categories;
    const optMismatch=Array.isArray(optCategories) && optCategories.some(cat=>typeof cat==="string" && cat!==line.category_id);
    guard(!mismatch && !optMismatch,"INCOMPATIBLE_SAMPLES","Direct comparison requires items from the same product category.",422);
    const sizes=items.map(item=>String(item?.size_label??item?.size??"").trim()).filter(Boolean);
    const sizeMismatchConfirmed=(line.options as {size_mismatch_confirmed?:unknown})?.size_mismatch_confirmed===true ||
      (line.attributes as {size_mismatch_confirmed?:unknown})?.size_mismatch_confirmed===true;
    guard(new Set(sizes).size<=1 || sizeMismatchConfirmed,"VALIDATION_FAILED","Confirm size mismatch before comparing items of different sizes.",422);
  }
  if(service==="reference_match") {
    const ref=z.object({reference_id:z.string().uuid()}).parse(line.options);
    const sample=(await db.query<{id:string;state:string;not_expired:boolean;category_id:string|null}>(`
      select r.id,r.state,r.expires_at>now() not_expired,
        ${referenceCategorySql} category_id
      from reference_samples r where r.id=$1 and r.org_id=$2`,[ref.reference_id,org])).rows[0];
    guard(sample,"NOT_FOUND","Record not found.",404);
    const sampleCat=sample.category_id;
    guard(!sampleCat || sampleCat===line.category_id,"INCOMPATIBLE_SAMPLES","The reference sample belongs to a different product category.",422);
    guard(sample.state==="active" && sample.not_expired,"REFERENCE_UNAVAILABLE","The selected reference sample is expired or unavailable.");
  }
}
const offersSql=`
  select o.id offer_id,o.sku_code,o.title,c.id category_id,c.slug category_slug,c.labels category,c.admission_snapshot,t.id template_version_id,t.content,
    st.code service,p.id price_version,p.rules
  from service_offers o join service_types st on st.id=o.service_type_id
  join offer_templates ot on ot.offer_id=o.id join categories c on c.id=ot.category_id
  join template_versions t on t.id=ot.template_version_id
  join lateral(select * from sku_prices sp where sp.offer_id=o.id and effective_from<=now()
    and (effective_to is null or effective_to>now()) order by effective_from desc,version desc limit 1) p on true
  where o.enabled and c.status='ACTIVE' and c.admission_snapshot is not null and t.state='PUBLISHED'
    and exists(select 1 from template_capabilities tc where tc.template_version_id=t.id)
    and not exists(select 1 from template_capabilities tc join capabilities cap on cap.id=tc.capability_id
      where tc.template_version_id=t.id and (cap.revoked_at is not null or cap.approved_by is null))
`;
function allowOfferRow(row:{rules?:{demo?:boolean};admission_snapshot?:{demo?:boolean}},includeDemo=isDemo()) {
  return includeDemo || (row.rules?.demo!==true && row.admission_snapshot?.demo!==true);
}
async function eligible(db: DB, line: LineInput,manual=false) {
  const offer=(await db.query(offersSql+" and o.id=$1 and c.id=$2 order by t.version desc limit 1",[line.offer_id,line.category_id])).rows[0];
  guard(offer && allowOfferRow(offer),"OFFER_UNAVAILABLE","This offer is not available.");
  const p=priceSchema.parse(offer.rules);
  guard(line.quantity>=p.minimum && (!line.items || line.items.length<=line.quantity) &&
    (offer.service!=="compare" || [2,3].includes(line.quantity)), "QUANTITY_UNAVAILABLE","Choose a valid quantity for this service.",422);
  guard(line.quantity<=p.maximum || manual && offer.service==="inspection","MANUAL_QUOTE_REQUIRED","Request a staff quote for this quantity.",422);
  return {offer,p};
}
async function saveOrder(db:DB,actor:Actor,input:{lines:LineInput[];customer_notes?:string;revision?:number},id?:string) {
  const org=organization(actor);
  await lock(db,"org:"+org);
  guard(input.lines.length<=20 && input.lines.reduce((n,l)=>n+l.quantity,0)<=300,"QUANTITY_UNAVAILABLE","This request needs a custom quote.",422);
  let order;
  if(id) {
    order=await ownOrder(db,actor,id,true);
    revision(order.revision,input.revision!);
    guard(order.state==="draft","ORDER_NOT_EDITABLE","Only draft orders can be edited.");
    await db.query("delete from order_lines where order_id=$1",[id]);
    order=await one(db,"update orders set customer_notes=coalesce($2,customer_notes),revision=revision+1,updated_at=now() where id=$1 returning *",[id,input.customer_notes??null]);
  } else {
    await assertOrgCommerceActive(db, org);
    let createdOrder = null;
    for (let attempt = 0; attempt < 10; attempt++) {
      const inserted = await db.query(
        `insert into orders(id,public_no,org_id,created_by,customer_notes,is_test)
         values($1,$2,$3,$4,$5,$6)
         on conflict (public_no) do nothing
         returning *`,
        [uuid(), orderCode(attempt >= 5 ? 1 : 0), org, actor.id, input.customer_notes ?? null, isDemo()],
      );
      if (inserted.rows[0]) {
        createdOrder = inserted.rows[0];
        break;
      }
    }
    guard(createdOrder, "ORDER_CODE_EXHAUSTED", "Could not allocate a unique order number. Try again.", 503);
    order = createdOrder;
  }
  for(const [lineIndex,line] of input.lines.entries()) {
    const {offer}=await eligible(db,line,true);
    guard(!line.template_version_id||line.template_version_id===offer.template_version_id,
      "TEMPLATE_CHANGED","The checklist changed. Reload the service and review the current checklist.");
    if(offer.category_slug==="apparel"&&offer.content.subcategory) {
      const declarations=[line.attributes,...(line.items??[])] as ({garment_type?:unknown}|undefined)[];
      guard(declarations.every(fields=>!fields?.garment_type||fields.garment_type===offer.content.subcategory),
        "INCOMPATIBLE_SAMPLES","Choose the checklist that matches the declared garment type.",422);
    }
    await validateLineSamples(db,org,line,offer.service);
    const rawExpected=Array.isArray((line.attributes as Record<string,unknown>|undefined)?.expected_lines)
      ?((line.attributes as Record<string,unknown>).expected_lines as Record<string,unknown>[])
      :[];
    const skuNotes=new Map<string,string>();
    for(const [index,el] of rawExpected.entries()) {
      const note=el?.inspection_note;
      if(note===undefined||note===null) continue;
      guard(typeof note==="string"&&Array.from(note.trim()).length<=skuNoteLimit,
        "SKU_NOTE_TOO_LONG",`Keep each SKU note within ${skuNoteLimit} characters.`,422);
      if(note.trim()) skuNotes.set(String(el.id??`EL-${index+1}`),note.trim());
    }
    const expandedFromExpected:Record<string,unknown>[]=[];
    if(!line.items?.length && rawExpected.length>0) {
      for(let elIdx=0;elIdx<rawExpected.length;elIdx++) {
        const el=rawExpected[elIdx]??{};
        const count=Math.max(0,Math.floor(Number(el.quantity??0)||0));
        for(let q=0;q<count&&expandedFromExpected.length<line.quantity;q++) {
          expandedFromExpected.push({
            expected_line_id:String(el.id??`EL-${elIdx+1}`),
            sku_code:typeof el.sku_code==="string"?el.sku_code.trim():undefined,
            name:typeof el.product_name==="string"&&el.product_name.trim()?el.product_name.trim():((line.attributes as Record<string,unknown>|undefined)?.name??undefined),
            color_declared:typeof el.color_declared==="string"?el.color_declared.trim():undefined,
            size_label:typeof el.size_label==="string"?el.size_label.trim():undefined,
            supplier_alias:typeof el.supplier_alias==="string"?el.supplier_alias.trim():undefined,
            declared_tracking_no:typeof el.tracking_no==="string"?el.tracking_no.trim():undefined,
            garment_type:(line.attributes as Record<string,unknown>|undefined)?.garment_type,
          });
        }
      }
    }
    const normalizedItems=Array.from({length:line.quantity},(_,idx)=>{
      const raw=(line.items?.[idx]??expandedFromExpected[idx]??{}) as Record<string,unknown>;
      const note=skuNotes.get(String(raw.expected_line_id??""));
      const defaultCode=`L${lineIndex+1}-P${String(idx+1).padStart(2,"0")}`;
      return {
        position:idx+1,
        sample_code:typeof raw.sample_code==="string"&&raw.sample_code.trim()?raw.sample_code.trim():defaultCode,
        ...raw,
        ...(note&&raw.notes===undefined?{notes:note}:{}),
      };
    });
    await db.query(`insert into order_lines(order_id,org_id,offer_id,category_id,template_version_id,quantity,options,attributes,draft_items)
      values($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
      [order.id,org,line.offer_id,line.category_id,offer.template_version_id,line.quantity,line.options??{},line.attributes??{},JSON.stringify(normalizedItems)]);
  }
  await audit(db,actor,id?"edit_draft":"create_draft","orders",order.id);
  return orderDTO(order as Parameters<typeof orderDTO>[0]);
}
const orderTerms=["terms","privacy","restricted_items","report_notice"];
async function pricedLines(db:DB,id:string,manual=false) {
  const lines=(await db.query("select * from order_lines where order_id=$1 order by id",[id])).rows;
  guard(lines.length,"ORDER_EMPTY","Add at least one service.");
  const snapshot=[];
  for(const line of lines) {
    const {offer,p}=await eligible(db,line,manual);
    guard(offer.template_version_id===line.template_version_id,"TEMPLATE_CHANGED","Review the latest inspection template.");
    const pendingEvidence=(Array.isArray(line.attributes?.purchase_evidences)?line.attributes.purchase_evidences:[])
      .some((ev:{extraction_status?:unknown;candidates?:unknown})=>
        ev?.extraction_status==="needs_confirmation" && Array.isArray(ev?.candidates) && ev.candidates.length>0);
    guard(!pendingEvidence,"VALIDATION_FAILED","Confirm or discard pending extracted purchase rows before requesting an official quote.",422);
    await validateLineSamples(db,line.org_id,line,offer.service);
    snapshot.push({order_line_id:line.id,category_id:line.category_id,offer_id:line.offer_id,template_version_id:line.template_version_id,
      quantity:line.quantity,price_version:offer.price_version,amount_cents:p.package_cents??p.unit_cents!*line.quantity,
      business_days:p.business_days,options:line.options});
  }
  return snapshot;
}
async function quoteOrder(db:DB,actor:Actor,id:string,rev:number) {
  const order=await ownOrder(db,actor,id,true);
  revision(order.revision,rev);
  guard(order.state==="draft" || order.state==="awaiting_payment","ORDER_NOT_EDITABLE","Order is already in fulfillment.");
  const snapshot=await pricedLines(db,id),terms=await currentTerms(db,orderTerms);
  guard(terms.length===4,"TERMS_UNAVAILABLE","Ordering is unavailable until current terms are published.");
  const validity=await newQuoteValidity(db,"inspection");
  return storeQuote(db,id,snapshot,{terms:terms.map(t=>t.id),order_revision:rev,quote_validity:validity.snapshot},validity.expires_at);
}
async function storeQuote(db:DB,id:string,snapshot:Awaited<ReturnType<typeof pricedLines>>,terms:object,expires:Date) {
  const previous=await one<{n:number}>(db,"select coalesce(max(revision),0) n from inspection_quotes where order_id=$1",[id]);
  return one(db,`insert into inspection_quotes(order_id,revision,line_snapshot,terms_snapshot,amount_cents,currency,expires_at)
    values($1,$2,$3,$4,$5,'USD',$6)
    returning id,order_id,revision,line_snapshot,amount_cents,currency,expires_at`,
    [id,previous.n+1,JSON.stringify(snapshot),terms,snapshot.reduce((n,l)=>n+l.amount_cents,0),expires]);
}

async function canRenewManualInspection(db:DB,id:string,state:string) {
  if(state!=="awaiting_payment") return false;
  return (await one<{renewable:boolean}>(db,`select (${expiredManualInspectionPaymentSql}) renewable from orders o where o.id=$1`,[id])).renewable;
}

async function requestManualQuote(db:DB,actor:Actor,id:string,rev:number,reason:string) {
  const order=await ownOrder(db,actor,id,true);
  revision(order.revision,rev);
  guard(order.state==="draft"||await canRenewManualInspection(db,id,order.state),"ORDER_NOT_EDITABLE",
    "An updated manual quote is available after the current quote expires and pending payments are resolved.");
  await pricedLines(db,id,true);
  const current=(await db.query(`select r.id,r.state from manual_quote_requests r
    left join inspection_quotes q on q.id=r.accepted_quote_id
    where r.order_id=$1 and r.revision=$2
      and (r.state='requested' or (r.state='offered' and q.expires_at>now() and q.accepted_at is null))`,[id,rev])).rows[0];
  if(current) return current;
  const req=await one(db,`insert into manual_quote_requests(id,org_id,order_id,revision,state,due_at,reason)
    values($1,$2,$3,$4,'requested',now()+interval '2 days',$5)
    on conflict(order_id,revision) do update set state='requested',reason=excluded.reason,
      due_at=excluded.due_at,assignee_id=null,accepted_quote_id=null
    returning id,state`,[uuid(),order.org_id,id,rev,reason]);
  await audit(db,actor,"request_manual_quote","manual_quote_requests",req.id);
  return req;
}
type ManualQuote={revision:number;reason:string;expires_at:string;terms_version_ids:string[];
  lines:{order_line_id:string;amount_cents:number;business_days:number}[]};
async function issueManualQuote(db:DB,actor:Actor,id:string,input:ManualQuote) {
  role(actor,"support","super_admin");
  const initial=await one(db,"select org_id from orders where id=$1",[id]);
  await lock(db,"org:"+initial.org_id);
  const order=await one(db,"select * from orders where id=$1 for update",[id]);
  revision(order.revision,input.revision);
  guard(order.state==="draft"||await canRenewManualInspection(db,id,order.state),"ORDER_NOT_EDITABLE",
    "This order is no longer eligible for a manual quote.");
  const request=await one(db,`select * from manual_quote_requests where order_id=$1 and revision=$2
    and state in ('requested','offered') for update`,[id,input.revision]);
  guard(!request.assignee_id || request.assignee_id===actor.id,"QUOTE_ASSIGNEE_REQUIRED","Another staff member owns this request.",403);
  const expires=new Date(input.expires_at),now=Date.now();
  guard(expires.valueOf()>now && expires.valueOf()<=now+30*86400_000,"QUOTE_EXPIRY_INVALID","Set a future expiry within 30 days.",422);
  const terms=await currentTerms(db,orderTerms);
  requireTerms(terms,input.terms_version_ids,4);
  const scoped=await pricedLines(db,id,true);
  const byLine=new Map(input.lines.map(line=>[line.order_line_id,line]));
  guard(byLine.size===input.lines.length && byLine.size===scoped.length &&
    scoped.every(line=>byLine.has(line.order_line_id)) && input.lines.every(line=>line.amount_cents<=10_000_000 && line.business_days<=180),
    "QUOTE_LINES_INVALID","Enter a valid amount and lead time for each current order line.",422);
  const snapshot=scoped.map(line=>({...line,...byLine.get(line.order_line_id)!}));
  if(snapshot.every(line=>line.amount_cents===0)) role(actor,"super_admin");
  const quote=await storeQuote(db,id,snapshot,{
    terms:terms.map(t=>t.id),order_revision:input.revision,manual_request_id:request.id,issued_by:actor.id
  },expires);
  await db.query("update manual_quote_requests set assignee_id=$2,state='offered',accepted_quote_id=$3 where id=$1",[request.id,actor.id,quote.id]);
  await audit(db,actor,"issue_manual_quote","manual_quote_requests",request.id,{quote_id:quote.id,reason:input.reason});
  await event(db,"quote.offered",{order_id:id,quote_id:quote.id});
  return quote;
}
async function submitOrder(db:DB,actor:Actor,id:string,input:{revision:number;quote_id:string;terms_version_ids:string[];acknowledgements:object}) {
  await requireCustomerActive(db,actor);
  const order=await ownOrder(db,actor,id,true);
  revision(order.revision,input.revision);
  guard(order.state==="draft" || order.state==="awaiting_payment","ORDER_NOT_EDITABLE","Order is already in fulfillment.");
  if(order.state==="draft") {
    await assertSiteAcceptingOrders(db);
    await assertOrgCommerceActive(db,order.org_id);
  }
  const q=await one(db,`select *,expires_at>now() valid from inspection_quotes where id=$1 and order_id=$2 for update`,[input.quote_id,id]);
  const terms=await currentTerms(db,orderTerms);
  requireTerms(terms,input.terms_version_ids,4);
  const manualId=q.terms_snapshot.manual_request_id as string|undefined;
  const current=await pricedLines(db,id,!!manualId);
  if(manualId) await one(db,`select id from manual_quote_requests where id=$1 and order_id=$2
    and state='offered' and accepted_quote_id=$3 for update`,[manualId,id,q.id]);
  guard(q.valid && !q.accepted_at && q.terms_snapshot.order_revision===order.revision &&
    terms.every(t=>q.terms_snapshot.terms.includes(t.id)) &&
    current.every((l,i)=>q.line_snapshot[i]?.price_version===l.price_version && (manualId || q.line_snapshot[i]?.amount_cents===l.amount_cents)) &&
    current.length===q.line_snapshot.length,
    "QUOTE_STALE","Request a new quote before paying.");
  const existing=(await db.query(`select c.id from charge_items c join inspection_quotes q on q.id=c.inspection_quote_id
    where q.order_id=$1 and c.org_id=$2 and c.instruction_id is null and c.scope_revision_id is null and c.voided_at is null and ${unresolvedQuotePayment}`,[id,order.org_id])).rowCount;
  guard(!existing,"PAYMENT_PROCESSING","Wait for the existing payment to resolve.");
  await db.query(`update charge_items c set voided_at=now() from inspection_quotes q
    where q.id=c.inspection_quote_id and q.order_id=$1 and c.instruction_id is null and c.scope_revision_id is null and c.applied_payment_id is null and c.voided_at is null`,[id]);
  await db.query("update inspection_quotes set accepted_at=now() where id=$1",[q.id]);
  if(manualId) await db.query("update manual_quote_requests set state='accepted' where id=$1",[manualId]);
  await db.query("insert into consents(id,order_id,user_id,terms_version_ids,acknowledgements) values($1,$2,$3,$4,$5)",[uuid(),id,actor.id,input.terms_version_ids,input.acknowledgements]);
  const charge=await one(db,`insert into charge_items(org_id,purpose,inspection_quote_id,amount_cents,currency,snapshot)
    values($1,'inspection',$2,$3,'USD',$4) returning id as charge_item_id,amount_cents,currency`,
    [order.org_id,q.id,q.amount_cents,{order_id:id,quote_revision:q.revision}]);
  const updated=await one(db,`update orders set state='awaiting_payment',price_cents=$2,submission_snapshot=$3,revision=revision+1
    where id=$1 returning *`,[id,q.amount_cents,{quote_id:q.id,lines:q.line_snapshot,terms:input.terms_version_ids}]);
  if(q.amount_cents===0) {
    guard(manualId && q.terms_snapshot.issued_by,"FREE_AUTHORIZATION_REQUIRED","A zero-price inspection requires staff authorization.");
    await db.query("update charge_items set free_authorization=$2 where id=$1",[charge.charge_item_id,{quote_id:q.id,authorized_by:q.terms_snapshot.issued_by}]);
    await activatePaidOrder(db,id);
  }
  await audit(db,actor,"submit_order","orders",id);
  const result=q.amount_cents===0?await ownOrder(db,actor,id):updated;
  return {order:orderDTO(result as Parameters<typeof orderDTO>[0]),charge};
}


type Replay = (path:string, body:unknown, method:string, expected:number, key:ReturnType<typeof randomUUID>) => Promise<any>;

/**
 * A successful fixture setup does not count as a successful HTTP test. Use the
 * actual authenticated request to replay its original key, including schema,
 * permissions, CSRF and response checks. No new request can generate that key.
 * Invalid archived examples are checked as *domain* regressions only.
 */
export function archivedOrderScenario(session:()=>string|undefined, replay:Replay) {
  return async (path:string, input:unknown, method="POST", expected=200, key=randomUUID()) => {
    assert.equal(process.env.NODE_ENV, "test");
    assert.equal(process.env.DATABASE_URL,process.env.TEST_DATABASE_URL);
    const target = new URL(process.env.TEST_DATABASE_URL!);
    assert.match(target.pathname,/^\/qcw_test(?:-[a-z0-9-]+)?$/);
    const actor = await actorForSession(session());
    assert(actor,"Historical scenarios require a signed-in test actor.");
    const command = path.match(/^\/(staff\/)?orders(?:\/([0-9a-f-]{36})(?:\/(quotes|submit|manual-quote-request))?)?$/i);
    assert(command, "Not an archived order operation: " + path);
    const [,staff,id,action]=command;
    const body = JSON.parse(JSON.stringify(input));
    const scope = action==="manual-quote-request" ? actor.id+":"+path : actor.id+":"+method+":"+path;
    try {
      await transaction(async db=>{
        assert.equal((await db.query("select current_database() name")).rows[0].name, target.pathname.slice(1));
        await idempotent<unknown>(db,scope,key,body,async()=>{
          if(staff && action==="quotes") return issueManualQuote(db,actor,id,body);
          assert.equal(actor.kind,"customer");
          if(action==="manual-quote-request") return requestManualQuote(db,actor,id,body.revision,body.reason);
          if(action==="submit") return submitOrder(db,actor,id,body);
          if(action==="quotes") return quoteOrder(db,actor,id,body.revision);
          assert.equal(method,id?"PATCH":"POST");
          return saveOrder(db,actor,body,id);
        });
        assert(expected<400,"An invalid archived scenario unexpectedly succeeded.");
      });
    } catch(error) {
      if (!(error instanceof Problem) || expected<400) throw error;
      assert.equal(error.status,expected, "Archived domain rejection: "+error.message);
      if(error.code==="INCOMPATIBLE_SAMPLES") {
        await transaction(db=>audit(db,actor,"rejected_incompatible_samples","archived_fixture",null,
          {code:error.code,reason:error.message,archived_fixture:true}));
      }
      return {error};
    }
    return replay(path,input,method,expected,key);
  };
}

// Only archived scenarios should compare old ledger values with legacy SKU
// rules. The public endpoint must provide checklists but no such tariffs.
export async function historicalTemplateRates<T extends {offers:Record<string,any>[]}>(projection:T):Promise<T> {
  assert.equal(process.env.NODE_ENV,"test");
  assert.equal(process.env.DATABASE_URL,process.env.TEST_DATABASE_URL);
  assert(projection.offers.every(row=>!("rules" in row) && !("price_version" in row)));
  const records = await transaction(async db=>{
    assert.match((await db.query("select current_database() name")).rows[0].name,/^qcw_test(?:-[a-z0-9-]+)?$/);
    return catalog(db);
  });
  return {...projection,offers:projection.offers.map(template=>{
    const match=records.find(row=>row.offer_id===template.offer_id && row.template_version_id===template.template_version_id);
    assert(match,"Missing historical check template");
    return {...template,rules:match.rules,price_version:match.price_version};
  })};
}


// Old order fixtures can include several archived price versions. No current
// staff endpoint issues these; all new sales use the published pricing book.
async function historicalTariffVersion(db:DB,actor:Actor,skuCode:string,input:{rules:z.infer<typeof priceSchema>}) {
  role(actor,"super_admin");
  const rules=priceSchema.parse(input.rules);
  const offer=await one<{id:string;sku_code:string}>(db,"select id,sku_code from service_offers where sku_code=$1 for update",[skuCode]);
  const next=await one<{n:number}>(db,"select coalesce(max(version),0)::int+1 n from sku_prices where offer_id=$1",[offer.id]);
  await db.query("update sku_prices set effective_to=now() where offer_id=$1 and (effective_to is null or effective_to>now())",[offer.id]);
  const price=await one<{id:string;version:number;effective_from:Date}>(db,`insert into sku_prices(id,offer_id,version,currency,rules,effective_from)
    values($1,$2,$3,'USD',$4,now()) returning id,version,effective_from`,[uuid(),offer.id,next.n,rules]);
  await audit(db,actor,"seed_archived_price","service_offers",offer.id,{code:offer.sku_code,version:price.version});
  return {id:price.id,offer_id:offer.id,sku_code:offer.sku_code,version:price.version,effective_from:price.effective_from,rules};
}

export async function historicalSkuVersion(session:string|undefined,sku:string,rules:z.infer<typeof priceSchema>) {
  assert.equal(process.env.NODE_ENV,"test");
  assert.equal(process.env.DATABASE_URL,process.env.TEST_DATABASE_URL);
  const actor=await actorForSession(session);
  assert(actor,"A staff fixture is required.");
  return transaction(async db=>{
    assert.match((await db.query("select current_database() name")).rows[0].name,/^qcw_test(?:-[a-z0-9-]+)?$/);
    return historicalTariffVersion(db,actor,sku,{rules});
  });
}
