import Stripe from "stripe";
import { pool, transaction, type DB } from "../db";
import { appOrigin, requireCustomerActive, requireStaffMfa } from "./auth";
import { Problem, audit, code, event, guard, hash, idempotent, isDemo, lock, one, organization, paymentAwaitingResolution, paymentGrossCents, role, uuid, type Actor } from "./common";
import { encryptSecret } from "./crypto";
import { stripeCheckoutMode, stripeSettings, stripeSettingsFromDb, stripeSettlementCredentials } from "./integrations";
import { activatePaidOrder, readyOrder } from "./orders";
import { applyScopePositionsAndAdditions, computeOrderRefundStage, type ScopeAddition } from "./operations";
import { resolveMerchantStripeCredentials, createStripeClient, listActiveCheckoutModesWithCredentials, listWebhookVerificationCandidates, resolvePrimaryActiveMerchant, type WebhookVerificationCandidate } from "./payment-merchants";
import { recordPostClosureEventInternal } from "./post-closure-events";
import { inspectionScopePath } from "./portal-routes";
import { requireProductionCommerce } from "./production-commerce";
const refundApprovalMfaMinutes=15;
const stripeCheckoutMinSeconds=30*60;
const stripeCheckoutMaxSeconds=24*3600;
const stripeCheckoutClockMarginSeconds=30;
const stripeCheckoutRecoveryPages=5;
const stripeCheckoutInFlightGraceMs=60_000;
const checkoutExpirySchedulingLock="checkout-expiry-scheduling";

export const inspectionPaymentForOrder=`left join lateral (
  select c.id,c.amount_cents,q.revision quote_revision,q.expires_at,case
    when c.applied_payment_id is not null or c.free_authorization is not null then 'paid'
    when o.state<>'awaiting_payment' then 'not_due'
    when exists(select 1 from payments p where p.charge_item_id=c.id and ${paymentAwaitingResolution}) then 'processing'
    when q.expires_at>now() then 'open'
    when exists(select 1 from payments p where p.charge_item_id=c.id and p.provider='stripe' and p.state='requires_payment'
      and (p.provider_ref is not null or p.provider_data ? 'checkout_params'))
      then 'reconciliation'
    else 'expired' end state,
    exists(select 1 from payments p where p.charge_item_id=c.id and p.state in ('succeeded','partially_refunded')) reconciliation_required
  from inspection_quotes q join charge_items c on c.inspection_quote_id=q.id and c.org_id=o.org_id and c.voided_at is null
  where q.order_id=o.id and q.id::text=o.submission_snapshot->>'quote_id' and c.scope_revision_id is null and c.instruction_id is null
) inspection_payment on true`;

export async function orderPayment(db:DB,actor:Actor,id:string) {
  const row=await one(db,`select inspection_payment.* from orders o ${inspectionPaymentForOrder}
    where o.id=$1 and o.org_id=$2`,[id,organization(actor)]);
  if(!row.id||row.state==="not_due") return {state:"not_due",charge:null};
  const charge={id:row.id,amount_cents:row.amount_cents,quote_revision:row.quote_revision,expires_at:row.expires_at};
  if(row.reconciliation_required&&row.state!=="paid") return {state:"processing",charge,reconciliation_required:true};
  if(row.state==="reconciliation") return {state:"open",charge,previous_checkout_expired:true};
  return {state:row.state,charge};
}

function stripeFromSettings(settings: { key?: string; mode: string | null; webhook?: string; liveEnabled: boolean; enabled?: boolean }) {
  guard(settings.enabled !== false, "CHANNEL_DISABLED", "Stripe Checkout is currently disabled by administrator.", 409);
  const { key, mode, webhook, liveEnabled } = settings;
  guard(key && mode && webhook, "STRIPE_UNAVAILABLE", "Stripe checkout and webhook are not configured.", 503);
  guard(mode !== "live" || liveEnabled, "LIVE_PAYMENTS_DISABLED", "Live payments have not been enabled.", 503);
  return new Stripe(key, { timeout: 10000, maxNetworkRetries: 1 });
}
export async function scheduleCheckoutExpirations() {
  const { expireDueSecondaryStatements } = await import("./unified-receivables");
  const expired = await transaction(expireDueSecondaryStatements);
  if(isDemo())return expired;
  const activeCreds=await listActiveCheckoutModesWithCredentials(pool);
  const prefixes=[...new Set(activeCreds.map(c=>`cs_${c.mode}_%`))];
  const modes=[...new Set(activeCreds.map(c=>c.mode))];
  if(!prefixes.length)return expired;
  return transaction(async db=>{
    await lock(db,checkoutExpirySchedulingLock);
    const result=await db.query(`insert into outbox_events(type,payload,next_attempt_at)
      select 'payment.checkout_expire',jsonb_build_object('payment_id',p.id),coalesce(i.expires_at,d.expires_at,s.expires_at)
      from payments p join charge_items c on c.id=p.charge_item_id
      left join inspection_quotes i on i.id=c.inspection_quote_id left join dispatch_quote_versions d on d.id=c.dispatch_quote_id
      left join storage_quotes s on s.id=c.storage_quote_id
      where p.provider='stripe' and p.state='requires_payment' and (p.provider_ref like any($1::text[]) or
        (p.provider_ref is null and p.provider_data ? 'checkout_params' and p.provider_data->>'checkout_mode'=any($2::text[])))
        and not exists(select 1 from outbox_events j where j.type='payment.checkout_expire' and j.payload->>'payment_id'=p.id::text)
      order by coalesce(i.expires_at,d.expires_at,s.expires_at),p.id limit 100`,[prefixes,modes]);
    return expired || Boolean(result.rowCount);
  });
}
async function findPreparedStripeCheckout(api:Stripe,id:string,createdAt:Date,deadline:Date) {
  const graceEnd=deadline.valueOf()+stripeCheckoutInFlightGraceMs;
  let cursor:string|undefined;
  for(let page=0;page<stripeCheckoutRecoveryPages;page++) {
    const result:Stripe.ApiList<Stripe.Checkout.Session>=await api.checkout.sessions.list({
      created:{gte:Math.floor(createdAt.valueOf()/1000)-stripeCheckoutClockMarginSeconds,lte:Math.ceil(graceEnd/1000)},
      limit:100,...(cursor?{starting_after:cursor}:{}),
    });
    const session=result.data.find(session=>session.metadata?.payment_id===id);
    if(session)return session;
    if(!result.has_more) {
      guard(Date.now()>=graceEnd,"CHECKOUT_RECOVERY_PENDING","Wait for the original Stripe request before closing the attempt.",503);
      return null;
    }
    cursor=result.data.at(-1)?.id;
    if(!cursor)break;
  }
  throw new Problem("CHECKOUT_RECOVERY_INCOMPLETE","The original checkout could not be checked within the recovery window.",503);
}
export async function expireCheckout(db:DB,pid:string) {
  const owner=await one(db,`select c.org_id from payments p join charge_items c on c.id=p.charge_item_id where p.id=$1`,[pid]);
  await lock(db,"org:"+owner.org_id);
  const p=await one(db,`select p.*,c.org_id,c.amount_cents expected_amount,c.voided_at,
      coalesce(i.expires_at,d.expires_at,s.expires_at) quote_deadline,
      coalesce(i.expires_at,d.expires_at,s.expires_at)<=clock_timestamp() quote_expired
    from payments p join charge_items c on c.id=p.charge_item_id
    left join inspection_quotes i on i.id=c.inspection_quote_id left join dispatch_quote_versions d on d.id=c.dispatch_quote_id
    left join storage_quotes s on s.id=c.storage_quote_id where p.id=$1 for update of p`,[pid]);
  if(p.state!=="requires_payment")return;
  const preparedMode=p.provider_data?.checkout_mode;
  const recoverPrepared=!p.provider_ref&&p.provider_data?.checkout_params&&(preparedMode==="test"||preparedMode==="live");
  const mode=stripeCheckoutMode(p.provider_ref)??(recoverPrepared?preparedMode:null);
  guard(!isDemo()&&p.provider==="stripe"&&mode,
    "CHECKOUT_MODE_MISMATCH","The checkout does not match the configured payment environment.",503);
  const sessionExpiry=Number(p.provider_data?.requested_checkout_expires_at);
  guard(p.voided_at||p.quote_expired||(Number.isFinite(sessionExpiry)&&sessionExpiry*1000<=Date.now()),
    "CHECKOUT_NOT_DUE","This checkout has not reached its expiration deadline.",409);
  const creds=await resolveMerchantStripeCredentials(db,{merchantInstanceId:p.merchant_instance_id,mode,forNewCheckout:false});
  guard(creds.available&&creds.key,"STRIPE_UNAVAILABLE","Credentials for the original Stripe payment environment are unavailable.",503);
  const api=createStripeClient(creds.key,{timeout:10000,maxNetworkRetries:1});
  const session=p.provider_ref?await api.checkout.sessions.retrieve(p.provider_ref):
    await findPreparedStripeCheckout(api,pid,p.created_at,p.quote_deadline);
  if(!session) {
    await db.query("update payments set state='canceled',updated_at=now() where id=$1",[pid]);
    await audit(db,null,"checkout_expired","payments",pid,{checkout_found:false});
    return;
  }
  guard((p.provider_ref?session.id===p.provider_ref:stripeCheckoutMode(session.id)===mode)&&
    session.metadata?.payment_id===pid&&session.metadata.charge_item_id===p.charge_item_id&&
    session.metadata.org_id===p.org_id&&session.amount_total===p.expected_amount&&session.currency==="usd"&&session.livemode===(mode==="live"),
    "PAYMENT_MISMATCH","The provider session could not be matched to the charge.",409);
  if(!p.provider_ref)await db.query("update payments set provider_ref=$2 where id=$1",[pid,session.id]);
  if(session.status==="complete") {
    await db.query("update payments set state='processing',updated_at=now() where id=$1",[pid]);
    await audit(db,null,"checkout_completed_pending_webhook","payments",pid);
    return;
  }
  const closed=session.status==="expired"?session:await api.checkout.sessions.expire(session.id,{}, {idempotencyKey:"checkout-expire:"+pid});
  guard(closed.id===session.id&&closed.status==="expired","CHECKOUT_EXPIRY_UNCONFIRMED","Checkout expiration was not confirmed.",503);
  await db.query("update payments set state='canceled',updated_at=now() where id=$1",[pid]);
  await audit(db,null,"checkout_expired","payments",pid,{provider_ref:session.id});
}

export async function closeSupersededStripeAttempt(pid:string):Promise<"canceled"|"processing"> {
  const row=await transaction(async db=>{
    const owner=(await db.query<{org_id:string}>("select c.org_id from payments p join charge_items c on c.id=p.charge_item_id where p.id=$1",[pid])).rows[0];
    if(!owner)return null;
    await lock(db,"org:"+owner.org_id);
    const p=await one<any>(db,`select p.*,c.org_id,c.amount_cents expected_amount,
        coalesce(i.expires_at,d.expires_at,s.expires_at) quote_deadline
      from payments p join charge_items c on c.id=p.charge_item_id
      left join inspection_quotes i on i.id=c.inspection_quote_id
      left join dispatch_quote_versions d on d.id=c.dispatch_quote_id
      left join storage_quotes s on s.id=c.storage_quote_id
      where p.id=$1 for update of p`,[pid]);
    if(p.state!=="requires_payment")return {done:true as const,state:p.state as string,p};
    return {done:false as const,p};
  });
  if(!row)return "canceled";
  if(row.done)return row.state==="processing"||row.state==="succeeded"||row.state==="partially_refunded"?"processing":"canceled";
  const p=row.p;
  if(isDemo()||p.provider!=="stripe"||(!p.provider_ref&&!p.provider_data?.checkout_params)) {
    await transaction(async db=>{
      await lock(db,"org:"+p.org_id);
      await db.query("update payments set state='canceled',updated_at=now() where id=$1 and state='requires_payment'",[pid]);
    });
    return "canceled";
  }
  const preparedMode=p.provider_data?.checkout_mode;
  const recoverPrepared=!p.provider_ref&&p.provider_data?.checkout_params&&(preparedMode==="test"||preparedMode==="live");
  const mode=stripeCheckoutMode(p.provider_ref)??(recoverPrepared?preparedMode:null);
  guard(mode,"CHECKOUT_MODE_MISMATCH","The checkout does not match the configured payment environment.",503);
  const creds=await resolveMerchantStripeCredentials(pool,{merchantInstanceId:p.merchant_instance_id,mode,forNewCheckout:false});
  guard(creds.source!=="unavailable"&&creds.available&&creds.key,"STRIPE_UNAVAILABLE","Credentials for the original Stripe payment environment are unavailable.",503);
  const api=createStripeClient(creds.key,{timeout:10000,maxNetworkRetries:1});
  const session=p.provider_ref?await api.checkout.sessions.retrieve(p.provider_ref):
    await findPreparedStripeCheckout(api,pid,p.created_at,p.quote_deadline);
  if(!session) {
    await transaction(async db=>{
      await lock(db,"org:"+p.org_id);
      await db.query("update payments set state='canceled',updated_at=now() where id=$1 and state='requires_payment'",[pid]);
      await audit(db,null,"checkout_superseded_expired","payments",pid,{checkout_found:false});
    });
    return "canceled";
  }
  if(session.status==="complete") {
    await transaction(async db=>{
      await lock(db,"org:"+p.org_id);
      await db.query("update payments set state='processing',updated_at=now() where id=$1 and state='requires_payment'",[pid]);
      await audit(db,null,"checkout_completed_pending_webhook","payments",pid);
    });
    return "processing";
  }
  const closed=session.status==="expired"?session:await api.checkout.sessions.expire(session.id,{},{idempotencyKey:"checkout-supersede-expire:"+pid});
  guard(closed.id===session.id&&closed.status==="expired","CHECKOUT_EXPIRY_UNCONFIRMED","Checkout expiration was not confirmed.",503);
  await transaction(async db=>{
    await lock(db,"org:"+p.org_id);
    await db.query("update payments set state='canceled',updated_at=now() where id=$1 and state='requires_payment'",[pid]);
    await audit(db,null,"checkout_superseded_expired","payments",pid,{provider_ref:session.id});
  });
  return "canceled";
}
export function verifiedStripeCharge(intent:Stripe.PaymentIntent,expected:{
  intentId:string;paymentId:string;chargeId:string;orgId:string;currency:string;amountCents:number;mode:"test"|"live";
  secondaryMerchantId?: string; verifiedSecondaryCaptureId?: string;
}) {
  const charge=intent.latest_charge;
  const metadata=intent.metadata;
  return intent.id===expected.intentId&&intent.status==="succeeded"&&intent.livemode===(expected.mode==="live")&&
    intent.amount_received===expected.amountCents&&intent.currency===expected.currency.toLowerCase()&&
    (expected.secondaryMerchantId
      ? metadata?.billing_intent_id===expected.paymentId && metadata.billing_statement_id===expected.chargeId &&
        metadata.merchant_instance_id===expected.secondaryMerchantId
      : metadata?.payment_id===expected.paymentId && metadata.charge_item_id===expected.chargeId) &&
    metadata.org_id===expected.orgId&&
    charge&&typeof charge==="object"&&charge.paid&&charge.livemode===intent.livemode&&
    (expected.secondaryMerchantId && expected.verifiedSecondaryCaptureId
      ? charge.id===expected.verifiedSecondaryCaptureId && charge.status==="succeeded" &&
        charge.captured && charge.amount_captured===intent.amount_received
      : charge.amount===intent.amount_received) && charge.currency===intent.currency && charge.payment_intent===intent.id
    ?charge:null;
}

export async function chargeReceipt(actor:Actor,id:string) {
  const org=organization(actor);
  const payment=await one<{id:string|null;intent_id:string|null;amount_cents:number;currency:string;provider_ref:string|null;merchant_instance_id:string|null}>(pool,`
    select p.id,p.provider_data->>'payment_intent' intent_id,c.amount_cents,c.currency,p.provider_ref,p.merchant_instance_id
    from charge_items c left join payments p on p.id=c.applied_payment_id and p.charge_item_id=c.id
      and p.provider='stripe' and p.state in ('succeeded','partially_refunded','refunded')
    where c.id=$1 and c.org_id=$2`,[id,org]);
  const intentId=payment.intent_id;
  const mode=stripeCheckoutMode(payment.provider_ref);
  guard(payment.id&&intentId&&intentId.startsWith("pi_")&&mode,
    "RECEIPT_NOT_AVAILABLE","There is no Stripe receipt for this charge.",404);
  const creds=await resolveMerchantStripeCredentials(pool,{merchantInstanceId:payment.merchant_instance_id,mode,forNewCheckout:false});
  guard(creds.available&&creds.key&&!isDemo(),
    "RECEIPT_UNAVAILABLE","The Stripe receipt is currently unavailable. Try again or contact Support.",503);
  const api=createStripeClient(creds.key,{httpClient:Stripe.createFetchHttpClient(),timeout:10000,maxNetworkRetries:1});
  let intent:Stripe.PaymentIntent;
  try {
    intent=await api.paymentIntents.retrieve(intentId,{expand:["latest_charge"]});
  } catch {
    throw new Problem("RECEIPT_UNAVAILABLE","The Stripe receipt is currently unavailable. Try again or contact Support.",503);
  }
  const charge=verifiedStripeCharge(intent,{
    intentId,paymentId:payment.id,chargeId:id,orgId:org,currency:payment.currency,amountCents:payment.amount_cents,mode,
  });
  const receipt=charge?.receipt_url;
  guard(receipt?.startsWith("https://pay.stripe.com/receipts/"),
    "RECEIPT_UNAVAILABLE","The Stripe receipt could not be verified. Contact Support if the issue persists.",503);
  return {receipt_url:receipt};
}
async function verifyCharge(db:DB,id:string,org:string,rev:number) {
  await lock(db,"org:"+org);
  const fee=await one(db,`select c.*,c.merchant_instance_id charge_merchant_instance_id,c.legal_entity_id charge_legal_entity_id,
    coalesce(i.revision,d.revision,s.revision) quote_revision,
    coalesce(i.expires_at,d.expires_at,s.expires_at) quote_expires_at,
    coalesce(i.expires_at,d.expires_at,s.expires_at)>clock_timestamp() quote_valid,o.is_test,o.public_no order_number
    from charge_items c left join inspection_quotes i on i.id=c.inspection_quote_id
    left join orders o on o.id=i.order_id left join dispatch_quote_versions d on d.id=c.dispatch_quote_id
    left join storage_quotes s on s.id=c.storage_quote_id where c.id=$1 and c.org_id=$2 for update of c`,[id,org]);
  guard(!fee.voided_at && fee.quote_revision===rev,"QUOTE_STALE","Review the current quote.");
  return fee;
}
async function attempt(
  db:DB,
  id:string,
  amount:number,
  binding?:{merchantInstanceId:string|null;legalEntityId:string|null;credentialVersion:number|null;environment:"sandbox"|"live"|null},
) {
  const open=(await db.query("select * from payments where charge_item_id=$1 and provider='stripe' and state in ('requires_payment','processing')",[id])).rows[0];
  if(open) return open;
  const otherOpen=(await db.query<{id:string;provider:string;state:string;manual_state:string|null;external_transaction_id:string|null}>(
    "select id,provider,state,manual_state,external_transaction_id from payments where charge_item_id=$1 and provider<>'stripe' and state in ('requires_payment','processing') for update",
    [id]
  )).rows;
  for(const row of otherOpen) {
    guard(row.state!=="processing","PAYMENT_PROCESSING","Another payment attempt is already processing for this charge.",409);
    guard(
      row.provider!=="paypal_manual"||(!row.external_transaction_id&&!["receipt_recorded","underpaid","overpaid"].includes(row.manual_state??"")),
      "MANUAL_RECEIPT_PENDING",
      "A manual PayPal receipt is already under verification for this charge.",
      409,
    );
    await db.query(
      `update payments
       set state='canceled',
           manual_state=case when provider='paypal_manual' then 'canceled' else manual_state end,
           manual_notes=coalesce(manual_notes||' | ','')||'Superseded by Stripe checkout',
           updated_at=now()
       where id=$1`,
      [row.id]
    );
  }
  const sequence=await one<{n:number}>(db,"select count(*)::int n from payments where charge_item_id=$1",[id]);
  const digest=hash(`stripe-checkout:${id}:${sequence.n}`);
  // Reuse the Stripe key if the transaction rolls back after the remote session was created.
  const pid=`${digest.slice(0,8)}-${digest.slice(8,12)}-8${digest.slice(13,16)}-8${digest.slice(17,20)}-${digest.slice(20,32)}`;
  return one(
    db,
    `insert into payments(id,charge_item_id,provider,environment,merchant_instance_id,legal_entity_id,credential_version,amount_cents,state,idempotency_key)
     values($1::uuid,$2,'stripe',$3,$4,$5,$6,$7,'requires_payment',($1::uuid)::text) returning *`,
    [
      pid,
      id,
      binding?.environment??"sandbox",
      binding?.merchantInstanceId??null,
      binding?.legalEntityId??null,
      binding?.credentialVersion??null,
      amount,
    ],
  );
}
type CheckoutResult={state:"requires_payment";attempt_id:string;checkout_url:string}|
  {state:"processing"|"paid";charge_item_id:string};

function requireCurrentQuote(valid:boolean) {
  guard(valid,"QUOTE_EXPIRED","Request a new quote before continuing.");
}

type PreparedCheckout={state:"requires_payment";attempt_id:string;reference:string|null;
  params:Stripe.Checkout.SessionCreateParams|null;fee:Record<string,any>;demo:boolean;mode:string|null;
  merchantInstanceId:string|null;legalEntityId:string|null};
async function prepareCheckout(db:DB,fee:Record<string,any>,org:string):Promise<PreparedCheckout|Exclude<CheckoutResult,{state:"requires_payment"}>> {
  const id=fee.id;
  if(fee.applied_payment_id || fee.free_authorization) return {state:"paid",charge_item_id:id};
  if((await db.query(`select 1 from payments p where p.charge_item_id=$1 and ${paymentAwaitingResolution} limit 1`,[id])).rowCount)
    return {state:"processing",charge_item_id:id};
  if (fee.dispatch_quote_id) {
    const {hasPackingJob}=await import("./dispatch");
    const {batch_id}=await one<{batch_id:string}>(db,
      "SELECT batch_id FROM dispatch_quote_versions WHERE id=$1",[fee.dispatch_quote_id]);
    guard(!await hasPackingJob(db,batch_id),"DISPATCH_UNIFIED_BILLING_REQUIRED",
      "Use the shipment's billing statement instead of a separate freight checkout.",409);
  }
  let initialBinding:{merchantInstanceId:string|null;legalEntityId:string|null;credentialVersion:number|null;environment:"sandbox"|"live"|null}|undefined;
  let newCreds:Awaited<ReturnType<typeof resolveMerchantStripeCredentials>>|null=null;
  let globalCfg:Awaited<ReturnType<typeof stripeSettingsFromDb>>|null=null;
  if(isDemo()) {
    if(fee.charge_merchant_instance_id) {
      initialBinding={
        merchantInstanceId:fee.charge_merchant_instance_id,
        legalEntityId:fee.charge_legal_entity_id??null,
        credentialVersion:null,
        environment:"sandbox",
      };
    } else {
      const primary=await resolvePrimaryActiveMerchant(db,"stripe");
      if(primary) {
        initialBinding={
          merchantInstanceId:primary.id,
          legalEntityId:primary.legal_entity_id,
          credentialVersion:primary.config_version,
          environment:primary.environment,
        };
      }
    }
  } else {
    guard(!fee.is_test,"TEST_ORDER","Test orders use the isolated development checkout.");
    globalCfg=await stripeSettingsFromDb(db);
    guard(globalCfg.enabled!==false,"CHANNEL_DISABLED","Stripe Checkout is currently disabled by administrator.",409);
    newCreds=fee.charge_merchant_instance_id
      ? await resolveMerchantStripeCredentials(db,{merchantInstanceId:fee.charge_merchant_instance_id,forNewCheckout:false})
      : await resolveMerchantStripeCredentials(db,{forNewCheckout:true});
    initialBinding={
      merchantInstanceId:newCreds.merchantInstanceId,
      legalEntityId:newCreds.legalEntityId??fee.charge_legal_entity_id??null,
      credentialVersion:newCreds.credentialVersion,
      environment:newCreds.environment??globalCfg.environment,
    };
  }
  const open=await attempt(db,id,fee.amount_cents,initialBinding);
  if(open.state==="processing") return {state:"processing",charge_item_id:id};
  if(isDemo()) {
    guard(!open.provider_data?.checkout_params&&(!open.provider_ref||open.provider_ref.startsWith("demo_")),
      "PAYMENT_MODE_MISMATCH","A provider checkout cannot be confirmed in demo mode.",409);
    requireCurrentQuote(fee.quote_valid);
    return {
      state:"requires_payment",attempt_id:open.id,reference:null,params:null,fee,demo:true,mode:null,
      merchantInstanceId:open.merchant_instance_id??null,legalEntityId:open.legal_entity_id??null,
    };
  }
  const hasExistingAttempt=Boolean(open.merchant_instance_id||open.provider_ref||open.provider_data?.checkout_params);
  const existingMode=stripeCheckoutMode(open.provider_ref)??(
    open.provider_data?.checkout_mode==="live"||open.provider_data?.checkout_mode==="test"
      ? (open.provider_data.checkout_mode as "live"|"test")
      : null
  );
  const creds=hasExistingAttempt&&open.merchant_instance_id!==newCreds?.merchantInstanceId
    ? await resolveMerchantStripeCredentials(db,{
        merchantInstanceId:open.merchant_instance_id??null,
        mode:existingMode,
        forNewCheckout:false,
      })
    : newCreds!;
  if(creds.source==="unavailable") {
    throw new Problem("STRIPE_UNAVAILABLE",creds.reason??"Merchant Stripe credentials are unavailable.",503);
  } else if(creds.source==="merchant_vault") {
    guard(creds.available&&creds.key&&creds.webhook&&creds.mode,"STRIPE_UNAVAILABLE",creds.reason??"Merchant Stripe credentials are unavailable.",503);
    guard(creds.mode!=="live"||globalCfg!.liveEnabled,"LIVE_PAYMENTS_DISABLED","Live payments have not been enabled.",503);
  } else {
    stripeFromSettings(globalCfg!);
  }
  if(!open.provider_ref)requireCurrentQuote(fee.quote_valid);
  const mode=creds.mode;
  // Reading an existing provider session is not a new charge. An expired
  // session loops through this check again before any replacement is created.
  if(mode==="live" && !open.provider_ref && fee.inspection_quote_id && !fee.scope_revision_id && !fee.instruction_id) {
    await requireProductionCommerce(db,fee.snapshot?.book_version_id);
  }
  guard(open.provider_ref?open.provider_ref.startsWith(`cs_${mode}_`):!open.provider_data?.checkout_params||open.provider_data.checkout_mode===mode,
    "PAYMENT_MODE_MISMATCH","This payment attempt belongs to a different payment environment.",409);
  if(open.provider_ref||open.provider_data?.checkout_params)
    return {
      state:"requires_payment",attempt_id:open.id,reference:open.provider_ref,params:open.provider_data?.checkout_params??null,
      fee,demo:false,mode,merchantInstanceId:open.merchant_instance_id??null,legalEntityId:open.legal_entity_id??null,
    };
  const inspectionPayment=fee.order_number&&!fee.scope_revision_id&&!fee.instruction_id;
  const returnPath=inspectionPayment?"/orders/"+fee.order_number+"/payment":
    fee.order_number&&fee.scope_revision_id?inspectionScopePath(fee.order_number,fee.scope_revision_id):
      fee.order_number&&fee.instruction_id?"/orders/"+fee.order_number:"/account/billing";
  const requestedExpiry=Math.min(Math.floor(Date.now()/1000)+stripeCheckoutMaxSeconds,
    Math.max(Math.floor(new Date(fee.quote_expires_at).valueOf()/1000),Math.ceil(Date.now()/1000)+stripeCheckoutMinSeconds+stripeCheckoutClockMarginSeconds));
  const meta:{payment_id:string;charge_item_id:string;org_id:string;merchant_instance_id?:string;legal_entity_id?:string}={
    payment_id:open.id,charge_item_id:id,org_id:org,
    ...(open.merchant_instance_id?{merchant_instance_id:String(open.merchant_instance_id)}:{}),
    ...(open.legal_entity_id?{legal_entity_id:String(open.legal_entity_id)}:{}),
  };
  const params:Stripe.Checkout.SessionCreateParams={
    mode:"payment",client_reference_id:id,metadata:meta,
    expires_at:requestedExpiry,
    custom_text:{submit:{message:`Quote valid until ${new Date(fee.quote_expires_at).toUTCString()}. Payment after this deadline requires review and a new valid quote.`}},
    payment_intent_data:{metadata:meta},
    line_items:[{quantity:1,price_data:{currency:"usd",unit_amount:fee.amount_cents,product_data:{name:`QC Warehouse · ${fee.purpose}`}}}],
    success_url:appOrigin()+returnPath+(inspectionPayment?"?checkout=returned":""),cancel_url:appOrigin()+returnPath,
  };
  await db.query("update payments set provider_data=provider_data||$2::jsonb where id=$1",[open.id,
    {checkout_params:params,checkout_mode:mode,requested_checkout_expires_at:requestedExpiry,quote_expires_at:fee.quote_expires_at,
      ...(open.merchant_instance_id?{merchant_instance_id:open.merchant_instance_id}:{})}]);
  return {
    state:"requires_payment",attempt_id:open.id,reference:null,params,fee,demo:false,mode,
    merchantInstanceId:open.merchant_instance_id??null,legalEntityId:open.legal_entity_id??null,
  };
}

export async function checkout(actor:Actor,id:string,rev:number,request:{scope:string;key:string}):Promise<CheckoutResult> {
  for(let replacement=0;replacement<2;replacement++) {
    const prepared=await transaction(async db=>{
      await requireCustomerActive(db,actor);
      const fee=await verifyCharge(db,id,organization(actor),rev);
      await idempotent(db,request.scope,request.key,{quote_revision:rev},async()=>({accepted:true}));
      return prepareCheckout(db,fee,organization(actor));
    });
    if(prepared.state!=="requires_payment")return prepared;
    let session:Stripe.Checkout.Session|undefined;
    if(!prepared.demo) {
      const globalCfg=await stripeSettingsFromDb(pool);
      guard(globalCfg.enabled!==false,"CHANNEL_DISABLED","Stripe Checkout is currently disabled by administrator.",409);
      const creds=await resolveMerchantStripeCredentials(pool,{
        merchantInstanceId:prepared.merchantInstanceId,
        mode:prepared.mode as "test"|"live"|null,
        forNewCheckout:false,
      });
      guard(creds.source!=="unavailable"&&creds.available&&creds.key&&creds.mode===prepared.mode,"PAYMENT_MODE_MISMATCH","Payment environment changed or merchant credentials unavailable.",409);
      guard(creds.mode!=="live"||globalCfg.liveEnabled,"LIVE_PAYMENTS_DISABLED","Live payments have not been enabled.",503);
      const api=createStripeClient(creds.key,{timeout:10000,maxNetworkRetries:1});
      guard(prepared.reference||prepared.params,"CHECKOUT_UNAVAILABLE","Payment preparation is incomplete.",503);
      session=prepared.reference?await api.checkout.sessions.retrieve(prepared.reference):
        await api.checkout.sessions.create(prepared.params!,{idempotencyKey:prepared.attempt_id});
    }
    const result=await transaction(async db=>{
      await requireCustomerActive(db,actor);
      const fee=await verifyCharge(db,id,organization(actor),rev);
      const p=await one(db,"select * from payments where id=$1 and charge_item_id=$2 for update",[prepared.attempt_id,id]);
      if(session) {
        guard(!p.provider_ref||p.provider_ref===session.id,"PAYMENT_MISMATCH","The payment attempt has a different provider session.");
        await db.query("update payments set provider_ref=$2 where id=$1",[p.id,session.id]);
        await lock(db,checkoutExpirySchedulingLock);
        await db.query(`insert into outbox_events(type,payload,next_attempt_at)
          select 'payment.checkout_expire',$1,$2 where not exists(select 1 from outbox_events
            where type='payment.checkout_expire' and payload->>'payment_id'=$3)`,
          [{payment_id:p.id},new Date(Math.min(new Date(fee.quote_expires_at).valueOf(),Number(p.provider_data.requested_checkout_expires_at??Infinity)*1000)),p.id]);
      }
      if(fee.applied_payment_id||fee.free_authorization)return {state:"paid" as const,charge_item_id:id};
      if(["processing","succeeded","partially_refunded","refunded"].includes(p.state))return {state:"processing" as const,charge_item_id:id};
      guard(p.state==="requires_payment","CHECKOUT_ATTEMPT_EXPIRED","Start a new payment attempt.");
      if(session?.status==="complete") {
        await db.query("update payments set state='processing',updated_at=now() where id=$1",[p.id]);
        return {state:"processing" as const,charge_item_id:id};
      }
      if(session?.status==="expired") {
        await db.query("update payments set state='canceled',updated_at=now() where id=$1 and state='requires_payment'",[p.id]);
        return {retry:true};
      }
      if(!fee.quote_valid)return {rejection:new Problem("QUOTE_EXPIRED","Request a new quote before continuing.",409)};
      const url=prepared.demo?appOrigin()+"/checkout/demo/"+p.id:session?.url;
      guard(url,"STRIPE_UNAVAILABLE","Checkout could not be started.",503);
      return {state:"requires_payment" as const,attempt_id:p.id,checkout_url:url};
    });
    if("rejection" in result)throw result.rejection;
    if(result.state!==undefined)return result;
  }
  throw new Problem("CHECKOUT_UNAVAILABLE","Checkout expired. Retry to start a new payment attempt.",409);
}
export async function applyPayment(db:DB,pid:string,providerRef:string,details:object,confirmedAt:number,exactReceiptTime?:Date,reconciliationReason?:string) {
  const pi=stripeCheckoutMode(providerRef) ? stripePaymentIntentId((details as {payment_intent?:unknown}).payment_intent) : null;
  await postPayment(db,pid,providerRef,details,confirmedAt,exactReceiptTime,reconciliationReason,pi);
  if(pi)await resumeStripeAdjustments(db,pi,pid,false);
}

async function postPayment(db:DB,pid:string,providerRef:string,details:object,confirmedAt:number,
  exactReceiptTime:Date|undefined,reconciliationReason:string|undefined,pi:string|null) {
  const link=await one(db,`select c.org_id from payments p join charge_items c on c.id=p.charge_item_id where p.id=$1`,[pid]);
  await lock(db,"org:"+link.org_id);
  const payment=await one(db,"select * from payments where id=$1 for update",[pid]);
  const charge=await one(db,`select c.*,coalesce(i.expires_at,d.expires_at,s.expires_at) quote_expires_at
    from charge_items c left join inspection_quotes i on i.id=c.inspection_quote_id
    left join dispatch_quote_versions d on d.id=c.dispatch_quote_id left join storage_quotes s on s.id=c.storage_quote_id
    where c.id=$1 for update of c`,[payment.charge_item_id]);
  if(pi) {
    await claimStripeReceipt(db,pi,false,{id:pid,merchant_instance_id:payment.merchant_instance_id,environment:payment.environment});
    guard(!payment.provider_data.payment_intent || stripePaymentIntentId(payment.provider_data.payment_intent)===pi,
      "PAYMENT_MISMATCH","This receipt is already bound to another Stripe transaction.",409);
  }
  if(["succeeded","partially_refunded","refunded"].includes(payment.state)) return;
  await db.query(`update payments set state='succeeded',provider_ref=$2,provider_data=provider_data||$3::jsonb,
    funds_received_at=coalesce($4::timestamptz,to_timestamp($5)),updated_at=now() where id=$1`,
    [pid,providerRef,{...details,confirmed_at:confirmedAt},exactReceiptTime??null,
      Number.isSafeInteger(confirmedAt)&&confirmedAt>0?confirmedAt:null]);
  const expiresAt=new Date(charge.quote_expires_at).valueOf();
  const paidWithinQuote=Number.isSafeInteger(confirmedAt)&&confirmedAt>0&&charge.quote_expires_at&&
    (exactReceiptTime?exactReceiptTime.valueOf()<expiresAt:confirmedAt<Math.floor(expiresAt/1000));
  if(reconciliationReason || charge.voided_at || charge.applied_payment_id || !paidWithinQuote) {
    const orderId=charge.inspection_quote_id
      ?(await db.query<{order_id:string}>("select order_id from inspection_quotes where id=$1",[charge.inspection_quote_id])).rows[0]?.order_id??null
      :null;
    await db.query("insert into tickets(id,public_no,org_id,order_id,category,subject,details) values($1,$2,$3,$4,'payment_refund',$5,$6)",
      [uuid(),code("PAY-"),charge.org_id,orderId,"Reconcile late or duplicate payment",{payment_id:pid,
        reason:reconciliationReason??(!paidWithinQuote?"quote_expired_or_confirmation_time_unverified":"superseded_or_duplicate"),
        confirmed_at:confirmedAt??null,quote_expires_at:charge.quote_expires_at}]);
    await audit(db,null,"payment_reconciliation_required","payments",pid,{charge_id:charge.id,confirmed_at:confirmedAt??null,quote_expires_at:charge.quote_expires_at});
    return;
  }
  let confirmedOrderId:string|null=null;
  if(charge.purpose==="inspection") {
    const order=await one(db,`select o.* from orders o join inspection_quotes q on q.order_id=o.id where q.id=$1 for update of o`,[charge.inspection_quote_id]);
    if(charge.scope_revision_id) {
      const sr=await one(db,"select * from scope_revisions where id=$1 and order_id=$2 for update",[charge.scope_revision_id,order.id]);
      const validScope=order.state==="awaiting_samples" && sr.accepted_at && sr.previous_snapshot?.order_revision===order.revision;
      if(!validScope) {
        await db.query("insert into tickets(id,public_no,org_id,order_id,category,subject,details) values($1,$2,$3,$4,'payment_refund',$5,$6)",
          [uuid(),code("PAY-"),charge.org_id,order.id,"Reconcile late supplemental scope payment",{payment_id:pid,scope_revision_id:charge.scope_revision_id}]);
        return;
      }
      const additions=(Array.isArray(sr.proposed_snapshot?.additions)?sr.proposed_snapshot.additions:[]) as ScopeAddition[];
      await applyScopePositionsAndAdditions(db,order.id,sr.previous_snapshot.positions,sr.proposed_snapshot.positions,additions);
      await db.query("update order_blocks set resolved_at=now() where order_id=$1 and reason='scope_payment_pending' and object_key=$2 and resolved_at is null",
        [order.id,charge.scope_revision_id]);
      await db.query("update orders set price_cents=coalesce(price_cents,0)+$2,revision=revision+1 where id=$1",[order.id,charge.amount_cents]);
      await db.query("update charge_items set applied_payment_id=$2 where id=$1",[charge.id,pid]);
      await readyOrder(db,order.id);
      await audit(db,null,"payment_confirmed","charge_items",charge.id,{scope_revision_id:charge.scope_revision_id});
      await event(db,"payment.confirmed",{charge_id:charge.id,order_id:order.id});
      return;
    }
    if(charge.instruction_id) {
      const {settleOrderInstructionPayment}=await import("./order-instructions");
      const outcome=await settleOrderInstructionPayment(db,{
        chargeId:charge.id,
        paymentId:pid,
        instructionId:charge.instruction_id,
        orgId:charge.org_id,
      });
      if(outcome==="settled") {
        await db.query("update charge_items set applied_payment_id=$2 where id=$1",[charge.id,pid]);
        await db.query(
          `update payments set state='canceled',
             manual_state=case when provider='paypal_manual' then 'canceled' else manual_state end,
             updated_at=now()
           where charge_item_id=$1 and id<>$2 and state='requires_payment'`,
          [charge.id,pid],
        );
        await readyOrder(db,order.id);
        await audit(db,null,"payment_confirmed","charge_items",charge.id,{instruction_id:charge.instruction_id});
        await event(db,"payment.confirmed",{charge_id:charge.id,order_id:order.id});
      }
      return;
    }
    const heldForPayment=order.state==="on_hold" && order.held_from_state==="awaiting_payment" && order.submission_snapshot?.quote_id===charge.inspection_quote_id;
    if(!heldForPayment && (order.state!=="awaiting_payment" || order.submission_snapshot?.quote_id!==charge.inspection_quote_id)) {
      await db.query("insert into tickets(id,public_no,org_id,order_id,category,subject,details) values($1,$2,$3,$4,'payment_refund',$5,$6)",
        [uuid(),code("PAY-"),charge.org_id,order.id,"Reconcile payment against order status",{payment_id:pid}]);
      return;
    }
    confirmedOrderId=order.id;
    if(!heldForPayment) await activatePaidOrder(db,order.id);
  } else if(charge.purpose==="dispatch") {
    const dq=await one(db,
      `select q.id,q.batch_id,b.state batch_state,
              (select id from dispatch_quote_versions where batch_id=b.id order by revision desc limit 1) latest_quote_id
       from dispatch_quote_versions q join dispatch_batches b on b.id=q.batch_id
       where q.id=$1 for update of q,b`,
      [charge.dispatch_quote_id]
    );
    const {hasPackingJob}=await import("./dispatch");
    const unified=await hasPackingJob(db,dq.batch_id);
    if(unified || dq.batch_state!=="quoted" || dq.id!==dq.latest_quote_id) {
      const details={payment_id:pid,batch_id:dq.batch_id,dispatch_quote_id:dq.id,
        ...(unified?{reason:"DISPATCH_UNIFIED_BILLING_REQUIRED"}:{})};
      await db.query("insert into tickets(id,public_no,org_id,order_id,category,subject,details) values($1,$2,$3,null,'payment_refund',$4,$5)",
        [uuid(),code("PAY-"),charge.org_id,unified?"Reconcile separate payment for a unified dispatch bill":"Reconcile late payment for superseded dispatch quote",details]);
      if (unified) await audit(db,null,"payment_reconciliation_required","payments",pid,details);
      return;
    }
    await db.query("update dispatch_batches set state='paid',revision=revision+1 where id=$1",[dq.batch_id]);
  } else {
    const item=await one(db,`select d.item_id,d.id,q.snapshot from storage_quotes q join disposition_requests d on d.id=q.disposition_id where q.id=$1`,[charge.storage_quote_id]);
    const updated=await one(db,`update warehouse_items set storage_until=greatest(coalesce(storage_until,now()),now())+make_interval(days=>$2),
      revision=revision+1 where id=$1 returning storage_until`,[item.item_id,item.snapshot.days]);
    await db.query(`insert into storage_periods(id,item_id,starts_at,ends_at,charge_id,policy_snapshot)
      values($1,$2,$3::timestamptz-make_interval(days=>$4),$3,$5,$6)`,[uuid(),item.item_id,updated.storage_until,item.snapshot.days,charge.id,item.snapshot]);
    await db.query("update disposition_requests set state='completed',revision=revision+1 where id=$1",[item.id]);
  }
  await db.query("update charge_items set applied_payment_id=$2 where id=$1",[charge.id,pid]);
  await db.query(
    `update payments set state='canceled',
       manual_state=case when provider='paypal_manual' then 'canceled' else manual_state end,
       updated_at=now()
     where charge_item_id=$1 and id<>$2 and state='requires_payment'`,
    [charge.id,pid],
  );
  const {settleCommerceCartOnPaymentConfirmed}=await import("./commerce-checkout");
  await settleCommerceCartOnPaymentConfirmed(db,{
    paymentId:pid,
    chargeId:charge.id,
    orgId:charge.org_id,
    amountCents:Number(charge.amount_cents??payment.amount_cents??0),
    currency:String(charge.currency??payment.currency??"USD"),
    orderId:confirmedOrderId,
    merchantInstanceId:payment.merchant_instance_id??null,
    legalEntityId:payment.legal_entity_id??null,
    chargeSnapshot:(charge.snapshot??null) as Record<string,any>|null,
  });
  await audit(db,null,"payment_confirmed","charge_items",charge.id);
  if (charge.purpose==="dispatch") {
    const {continueLegacyStorage}=await import("./dispatch");
    const {batch_id}=await one<{batch_id:string}>(db,
      "SELECT batch_id FROM dispatch_quote_versions WHERE id=$1",[charge.dispatch_quote_id]);
    // A verified receipt and its webhook journal must survive incomplete
    // pre-upgrade custody evidence. Never suppress storage or database errors.
    await db.query("SAVEPOINT dispatch_custody");
    try {
      await continueLegacyStorage(db,batch_id,"handover",null);
    } catch (error) {
      if (!(error instanceof Problem && error.code==="HANDOVER_EVIDENCE_REQUIRED" && error.status===409)) throw error;
      await db.query("ROLLBACK TO SAVEPOINT dispatch_custody");
      await audit(db,null,"dispatch_storage_review_required","dispatch_batches",batch_id,{
        reason:error.code,charge_id:charge.id,payment_id:pid,quote_id:charge.dispatch_quote_id,
      });
    }
    await db.query("RELEASE SAVEPOINT dispatch_custody");
  }
  await event(db,"payment.confirmed",{charge_id:charge.id,...(confirmedOrderId?{order_id:confirmedOrderId}:{})});
}

const closedDisputeStates=new Set(["won","lost","warning_closed","prevented"]);

export function isProviderDisputeClosed(state:string) {
  return closedDisputeStates.has(state);
}

async function acceptDisputeEvent(db:DB,event:Stripe.Event,dispute:Stripe.Dispute,paymentId:string) {
  const current=(await db.query<{state:string;payment_id:string}>(
    "select state,payment_id from payment_disputes where provider_id=$1 for update",[dispute.id])).rows[0];
  guard(!current||current.payment_id===paymentId,"PAYMENT_MISMATCH","The Stripe dispute does not belong to this payment.",409);
  return acceptStripeDisputeTransition(db,event,dispute,current);
}

export async function acceptStripeDisputeTransition(
  db: DB, event: Stripe.Event, dispute: Stripe.Dispute, current?: {state:string},
) {
  if(!current)return {accepted:true,freeze:true};
  // A later arrival is not necessarily a later state. Same-state snapshots
  // and an old opening after closure cannot regress or reissue a hold.
  if(current.state==="resolved_by_staff" || isProviderDisputeClosed(current.state) ||
    disputePhase(dispute.status)<=disputePhase(current.state))return {accepted:false,freeze:false};
  return {accepted:true,freeze:false};
}
export async function demoPay(db:DB,actor:Actor,id:string) {
  guard(isDemo(),"NOT_FOUND","Checkout not found.",404);
  const org=organization(actor);
  await lock(db,"org:"+org);
  const p=await one(db,`select p.*,o.public_no order_number,c.scope_revision_id,coalesce(q.expires_at,d.expires_at,s.expires_at)>now() quote_valid
    from payments p join charge_items c on c.id=p.charge_item_id
    left join inspection_quotes q on q.id=c.inspection_quote_id left join orders o on o.id=q.order_id and o.org_id=c.org_id
    left join dispatch_quote_versions d on d.id=c.dispatch_quote_id left join storage_quotes s on s.id=c.storage_quote_id
    where p.id=$1 and c.org_id=$2`,[id,org]);
  guard(["requires_payment","succeeded"].includes(p.state),"PAYMENT_UNAVAILABLE","This checkout has ended.");
  guard(p.provider==="stripe"&&!p.provider_data?.checkout_params&&(!p.provider_ref||p.provider_ref.startsWith("demo_")),
    "PAYMENT_MODE_MISMATCH","A provider checkout cannot be confirmed in demo mode.",409);
  guard(p.state==="succeeded"||p.quote_valid,"QUOTE_EXPIRED","Request a new quote before continuing.");
  const now=new Date();
  await applyPayment(db,id,"demo_"+id,{demo:true,payment_intent:"pi_demo_"+id},Math.floor(now.valueOf()/1000),now);
  const charge=await one<{applied_payment_id:string|null}>(db,"select applied_payment_id from charge_items where id=$1",[p.charge_item_id]);
  return {state:charge.applied_payment_id===id?"paid":"processing",...(p.order_number?{order_number:p.order_number}:{}),
    ...(p.scope_revision_id?{scope_revision_id:p.scope_revision_id}:{})};
}
export interface VerifiedStripeWebhookContext {
  event:Stripe.Event;
  merchantInstanceId:string|null;
  instanceCode:string|null;
  externalAccountId:string|null;
  environment:"sandbox"|"live";
  matchedViaGraceSecret:boolean;
  secondaryCapture?:import("./unified-receivables").SecondaryCaptureProof;
  raw:string;
}

export async function verifyStripeWithContext(
  raw:string,
  signature:string,
  targetInstanceCode?:string,
):Promise<VerifiedStripeWebhookContext> {
  guard(!isDemo(),"STRIPE_UNAVAILABLE","Stripe webhooks are unavailable.",503);
  const candidates:WebhookVerificationCandidate[]=await listWebhookVerificationCandidates(pool,targetInstanceCode);
  let hasSecret=candidates.length>0;
  let verifiedWrongMode=false;
  let matchedCandidate:WebhookVerificationCandidate|null=null;
  let matchedEvent:Stripe.Event|null=null;
  for(const cand of candidates) {
    hasSecret=true;
    let event:Stripe.Event;
    try {
      event=Stripe.webhooks.constructEvent(raw,signature,cand.secret);
    } catch {
      continue;
    }
    if(event.livemode===(cand.mode==="live")) {
      matchedCandidate=cand;
      matchedEvent=event;
      break;
    }
    verifiedWrongMode=true;
  }
  if(matchedEvent && matchedCandidate) {
    if(matchedCandidate.externalAccountId && matchedEvent.account && matchedEvent.account!==matchedCandidate.externalAccountId) {
      throw new Problem("MERCHANT_ACCOUNT_MISMATCH","Webhook account does not match merchant instance.",409);
    }
    // Resolve anomalous secondary receipts before the event transaction.
    // No network calls are made under the fulfillment/organization lock.
    const secondaryCapture = (matchedEvent.type==="checkout.session.completed" ||
      matchedEvent.type==="checkout.session.async_payment_succeeded") && matchedEvent.data.object.metadata?.billing_intent_id
      ? await (await import("./unified-receivables")).verifySecondaryCapture(pool,matchedEvent,matchedCandidate.merchantInstanceId)
      : undefined;
    return {
      event:matchedEvent,secondaryCapture,
      merchantInstanceId:matchedCandidate.merchantInstanceId,
      instanceCode:matchedCandidate.instanceCode,
      externalAccountId:matchedCandidate.externalAccountId,
      environment:matchedCandidate.environment,
      matchedViaGraceSecret:matchedCandidate.matchedViaGraceSecret,
      raw,
    };
  }
  guard(hasSecret,"STRIPE_UNAVAILABLE","Stripe webhooks are unavailable.",503);
  guard(!verifiedWrongMode,"PAYMENT_MODE_MISMATCH","Webhook does not match the Stripe signing environment.",400);
  throw new Problem("SIGNATURE_INVALID","Webhook signature is invalid.",401);
}

export async function verifyStripe(raw:string,signature:string) {
  return (await verifyStripeWithContext(raw,signature)).event;
}
function rejectedPaymentAmount() {
  return {rejection:new Problem("PAYMENT_AMOUNT_MISMATCH","Callback amount does not match the charge snapshot.",409)};
}
function rejectedMerchantMismatch() {
  return {rejection:new Problem("MERCHANT_INSTANCE_MISMATCH","Webhook belongs to a different merchant instance than the payment.",409)};
}

function stripeRefundState(status:Stripe.Refund["status"]) {
  switch(status) {
    case "succeeded": return "succeeded";
    case "failed":
    case "canceled": return "failed";
    case "pending":
    case "requires_action": return "approved";
    default: return null;
  }
}

async function reconcileStripeRefund(db:DB,refund:Stripe.Refund,receipt:StripeReceipt,eventTime:number) {
  const state=stripeRefundState(refund.status);
  guard(state,"REFUND_MISMATCH","Unknown Stripe refund state.",409);
  const p=await one(db,`
    select p.id,c.org_id,p.provider_ref,p.currency,p.amount_cents,q.order_id,p.merchant_instance_id
    from payments p join charge_items c on c.id=p.charge_item_id
    left join inspection_quotes q on q.id=c.inspection_quote_id
    where p.provider='stripe' and p.id=$1 and
      coalesce(p.provider_data#>>'{payment_intent,id}',p.provider_data->>'payment_intent')=$2`,
    [receipt.id,stripePaymentIntentId(refund.payment_intent)]);
  const live=receipt.environment==="live";
  const mode=stripeCheckoutMode(p.provider_ref);
  guard(mode&&(mode==="live")===live&&refund.currency===p.currency.toLowerCase()&&
    Number.isSafeInteger(refund.amount)&&refund.amount>0&&refund.amount<=p.amount_cents,
    "REFUND_MISMATCH","The refund does not match the original Stripe payment.",409);
  await lock(db,"org:"+p.org_id);
  const current=(await db.query<{id:string;payment_id:string;provider_ref:string|null;amount_cents:number;state:string}>(`
    select id,payment_id,provider_ref,amount_cents,state from refunds
    where provider_ref=$1 or (payment_id=$2 and id::text=$3 and source='platform'
      and state in ('approved','succeeded','failed'))
    order by (provider_ref=$1) desc nulls last limit 1 for update`,
  [refund.id,p.id,refund.metadata?.refund_id??""])).rows[0];
  if(current) {
    guard(current.payment_id===p.id&&current.amount_cents===refund.amount&&
      (!refund.metadata?.refund_id||refund.metadata.refund_id===current.id)&&
      (!current.provider_ref||current.provider_ref===refund.id),
      "REFUND_MISMATCH","The refund does not match the approved refund record.",409);
    // Pending snapshots can arrive after a terminal result. A returned refund is terminal for this provider reference.
    if(current.state==="succeeded" && state==="succeeded" && current.provider_ref) {
      await db.query("update refunds set succeeded_at=least(succeeded_at,to_timestamp($2)) where id=$1 and $2::double precision>0",
        [current.id,eventTime??null]);
      return;
    }
    if(current.state==="failed"||current.state==="succeeded"&&state==="approved"||
      current.state===state&&current.provider_ref)return;
    await db.query("update refunds set provider_ref=$2,state=$3,merchant_instance_id=coalesce(merchant_instance_id,$4),revision=revision+1,succeeded_at=coalesce(succeeded_at,case when $3='succeeded' then to_timestamp($5) end) where id=$1",
      [current.id,refund.id,state,p.merchant_instance_id,eventTime]);
    await recordRefundOutcome(db,current.id,p.id,state);
    return;
  }
  guard(!refund.metadata?.refund_id,"REFUND_MISMATCH","Unknown platform refund.",409);
  if(state!=="failed") {
    const balance=await one(db,`SELECT amount_cents-(${committedRefunds}) AS available FROM payments p WHERE id=$1`,[p.id]);
    guard(refund.amount<=balance.available,"REFUND_MISMATCH","The refund exceeds the remaining paid balance.",409);
  }
  const added=(await db.query<{id:string}>(`insert into refunds(id,payment_id,merchant_instance_id,source,amount_cents,reason,state,provider_ref,succeeded_at)
    values($1,$2,$3,'provider_dashboard',$4,'Stripe dashboard',$5,$6,case when $5='succeeded' then to_timestamp($7) end) on conflict do nothing returning id`,
  [uuid(),p.id,p.merchant_instance_id,refund.amount,state,refund.id,eventTime])).rows[0];
  guard(added,"REFUND_MISMATCH","Refund reference is already in use.",409);
  await db.query(`insert into tickets(id,public_no,org_id,order_id,category,subject,details)
    values($1,$2,$3,$4,'payment_refund','Reconcile Stripe dashboard refund',$5)`,
  [uuid(),code("PAY-"),p.org_id,p.order_id,{payment_id:p.id,refund_id:added.id,provider_ref:refund.id,
    merchant_instance_id:p.merchant_instance_id,amount_cents:refund.amount,source:"provider_dashboard"}]);
  await recordRefundOutcome(db,added.id,p.id,state);
}

// The ordinary event journal is intentionally *not* a copy of the webhook.
// Keep the reference, date and status paths needed by dispute ordering, the
// finance timeline and the staff payment detail; never ingest expanded objects.
export function stripeEventSummary(e: Pick<Stripe.Event, "created" | "data">) {
  const obj = e.data?.object as unknown as Record<string, unknown> | undefined;
  const metadata = obj?.metadata as Record<string, unknown> | undefined;
  const pi = obj?.payment_intent;
  const identifier = (val: unknown) => typeof val === "string" && /^[A-Za-z0-9_-]{1,160}$/.test(val) ? val : undefined;
  const status = (val: unknown) => typeof val === "string" && /^[a-z_]{1,64}$/.test(val) ? val : undefined;
  return {
    summary_version: 1,
    created: Number.isSafeInteger(e.created) ? e.created : undefined,
    data: { object: {
      id: identifier(obj?.id),
      status: status(obj?.status),
      payment_status: status(obj?.payment_status),
      payment_intent: identifier(typeof pi === "object" && pi ? (pi as {id?:string}).id : pi),
      metadata: { payment_id: identifier(metadata?.payment_id), billing_intent_id: identifier(metadata?.billing_intent_id) },
    } },
  };
}

const adjustmentTypes=["refund.created","refund.updated","refund.failed",
  "charge.dispute.created","charge.dispute.updated","charge.dispute.closed"];

export function stripePaymentIntentId(value:unknown) {
  const id=typeof value==="object" && value ? (value as {id?:unknown}).id : value;
  return typeof id==="string" && /^pi_[A-Za-z0-9_-]{1,157}$/.test(id) ? id : null;
}

// Keep just enough signed facts to reconcile a late receipt even after the
// encrypted original expires. No provider descriptions, evidence or raw metadata.
function adjustmentFacts(e:Stripe.Event) {
  const obj=e.data.object as Stripe.Refund|Stripe.Dispute;
  const due=(obj as Stripe.Dispute).evidence_details?.due_by;
  const metadata:Record<string,string>={};
  for(const key of ["merchant_instance_id","legal_entity_id","payment_id","billing_intent_id","refund_id","billing_refund_id"]) {
    const value=obj.metadata?.[key];
    if(value==null)continue;
    if(!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value))return null;
    metadata[key]=value;
  }
  if(!Number.isSafeInteger(obj.amount)||obj.amount<=0 || !/^[a-z]{3}$/i.test(obj.currency) ||
    !Number.isSafeInteger(e.created)||e.created<=0 || e.created>253402300799 ||
    (due!=null && (!Number.isSafeInteger(due)||due<0||due>253402300799)))return null;
  return {version:1,amount:obj.amount,currency:obj.currency,metadata,due_by:due??null};
}

type StripeReceipt={
  id:string; secondary:boolean; org_id:string; merchant_instance_id:string|null; legal_entity_id:string|null;
  environment:string; account:string|null; amount_cents:number; currency:string;
  charge_item_id:string|null; inspection_quote_id:string|null; dispatch_quote_id:string|null;
};

// A provider intent is not a globally unique account identifier. Never
// dispatch to both ledgers, or treat the first row as authoritative.
async function stripeReceipts(db:DB,pi:string) {
  return (await db.query<StripeReceipt>(`
    SELECT p.id,false AS secondary,c.org_id,p.merchant_instance_id,p.legal_entity_id,p.environment,
      coalesce(p.provider_data->>'stripe_account_id',m.external_account_id) AS account,
      p.amount_cents,p.currency,p.charge_item_id,c.inspection_quote_id,c.dispatch_quote_id
    FROM payments p JOIN charge_items c ON c.id=p.charge_item_id
    LEFT JOIN merchant_instances m ON m.id=p.merchant_instance_id
    WHERE p.provider='stripe' AND p.state IN ('succeeded','partially_refunded','refunded')
      AND coalesce(p.provider_data#>>'{payment_intent,id}',p.provider_data->>'payment_intent')=$1
    UNION ALL
    SELECT b.id,true,b.org_id,b.merchant_instance_id,b.legal_entity_id,b.environment,
      coalesce(b.provider_data->>'account_id',m.external_account_id),b.amount_cents,b.currency,NULL,NULL,NULL
    FROM billing_payment_intents b JOIN merchant_instances m ON m.id=b.merchant_instance_id
    WHERE b.provider='stripe' AND b.confirmed_by_server AND b.state IN ('succeeded','partially_refunded','refunded')
      AND b.provider_payment_intent_id=$1`,[pi])).rows;
}

// Internal account-authenticated domain callers may predate the journal
// dispatcher. Resolve the same exact, confirmed target; no "first PI" fallback.
export async function secondaryAdjustmentTarget(db:DB,e:Stripe.Event,merchant?:string|null) {
  if(!merchant || !adjustmentTypes.includes(e.type))return;
  const pi=stripePaymentIntentId((e.data.object as Stripe.Refund|Stripe.Dispute).payment_intent);
  if(!pi)return;
  const matches=(await stripeReceipts(db,pi)).filter(row=>row.merchant_instance_id===merchant &&
    row.environment===(e.livemode?"live":"sandbox") && (!e.account || row.account===e.account));
  return matches.length===1 && matches[0].secondary ? matches[0].id : undefined;
}

// Cash writers already own the organization lock. Serialize the claim across
// organizations and both ledgers before any allocation / service release.
export async function claimStripeReceipt(db:DB,pi:string,secondary:boolean,
  target:{id:string;merchant_instance_id:string|null;environment:string}) {
  await lock(db,"stripe-receipt:"+pi);
  const existing=(await stripeReceipts(db,pi)).filter(row=>row.environment===target.environment &&
    row.merchant_instance_id===target.merchant_instance_id);
  guard(existing.every(row=>row.secondary===secondary && row.id===target.id),
    "PAYMENT_MISMATCH","This Stripe receipt is already bound to another payment.",409);
}

// Snapshot timestamps are accounting dates, not a sequence. Economic identity
// and an authenticated source decide the outcome, never delivery order.
const disputeStages=["warning_needs_response","warning_under_review","needs_response",
  "under_review","appeal_needs_response","appeal_under_review"];
function disputePhase(status:string) {
  return isProviderDisputeClosed(status) ? 10 : disputeStages.indexOf(status);
}

const pendingAdjustmentSql=`FROM payment_events pe
  JOIN audit_events a ON a.entity_type='payment_events' AND a.entity_id=pe.id AND a.action='stripe_adjustment_conflict'
  WHERE pe.provider='stripe' AND pe.processed_at IS NULL`;

const disputeProvenSql=`EXISTS (SELECT 1 FROM audit_events v WHERE v.action='stripe_dispute_verified'
  AND v.entity_type='tickets' AND v.entity_id::text=a.after->>'ticket_id'
  AND (v.after->'confirmed_events') ? pe.id::text
  AND v.after->>'status' IN ('won','warning_closed','prevented')
  AND v.after->>'receipt_id'=a.after->>'receipt_id' AND v.after->>'secondary'=a.after->>'secondary'
  AND v.after->>'provider_dispute_id'=a.after->>'object_id' AND v.after->>'merchant_instance_id'=pe.merchant_instance_id::text
  AND v.after->>'environment'=pe.environment AND v.after->>'amount_cents'=pe.payload#>>'{adjustment,amount}'
  AND v.after->>'currency'=upper(pe.payload#>>'{adjustment,currency}')
  AND v.after->>'account'=pe.external_account_id AND v.after->>'pi'=pe.payload#>>'{data,object,payment_intent}'
  AND NOT EXISTS(SELECT 1 FROM audit_events newer WHERE newer.entity_type=v.entity_type AND newer.entity_id=v.entity_id
    AND newer.action=v.action AND newer.id>v.id)
  AND CASE WHEN (a.after->>'secondary')::boolean THEN EXISTS(
    SELECT 1 FROM billing_disputes d JOIN billing_payment_intents p ON p.id=d.payment_intent_id
    WHERE d.provider_dispute_id=a.after->>'object_id' AND d.payment_intent_id::text=a.after->>'receipt_id'
      AND d.state=v.after->>'status' AND d.merchant_instance_id=pe.merchant_instance_id
      AND d.amount_cents::text=pe.payload#>>'{adjustment,amount}' AND d.currency=upper(pe.payload#>>'{adjustment,currency}')
      AND p.provider_payment_intent_id=pe.payload#>>'{data,object,payment_intent}' AND p.environment=pe.environment)
  ELSE EXISTS(
    SELECT 1 FROM payment_disputes d JOIN payments p ON p.id=d.payment_id WHERE d.provider_id=a.after->>'object_id'
      AND d.payment_id::text=a.after->>'receipt_id' AND d.state=v.after->>'status' AND d.merchant_instance_id=pe.merchant_instance_id
      AND coalesce(p.provider_data#>>'{payment_intent,id}',p.provider_data->>'payment_intent')=pe.payload#>>'{data,object,payment_intent}'
      AND p.environment=pe.environment) END)`;
const unresolvedAdjustmentSql=`${pendingAdjustmentSql} AND NOT ${disputeProvenSql}`;

// The initial Actor can predate a lock wait. The session owner, effective
// permission and statement-time MFA must still be current, even on a replay.
export async function requireCurrentFinance(db:DB,actor:Actor,sessionHash:string,allowCustom:boolean,protect=true) {
  guard(actor.kind==="staff","FORBIDDEN","A finance staff session is required.",403);
  if(protect) {
    await db.query("SELECT id FROM users WHERE id=$1 FOR SHARE",[actor.id]);
    await db.query("SELECT id FROM sessions WHERE token_hash=$1 AND user_id=$2 FOR SHARE",[sessionHash,actor.id]);
  }
  const roles=(await db.query<{role:string}>("SELECT role FROM staff_roles WHERE user_id=$1"+(protect?" FOR SHARE":""),[actor.id])).rows;
  const current={...actor,roles:roles.map(r=>r.role)};
  if(!allowCustom)role(current,"finance","super_admin");
  await (await import("./rbac-admin")).requireStaffPermission(db,current,"finance.dispute");
  await requireStaffMfa(db,current,sessionHash,15,"statement");
}

export async function lockDisputeDecision(db:DB,actor:Actor,sessionHash:string,id:string,secondary:boolean) {
  if(secondary)await (await import("./rbac-admin")).requireStaffPermission(db,actor,"finance.dispute");
  else role(actor,"finance","super_admin");
  const row=await one<{org_id:string;pi:string|null;ref:string}>(db,secondary
    ? `SELECT d.org_id,p.provider_payment_intent_id AS pi,d.provider_dispute_id AS ref
      FROM billing_disputes d JOIN billing_payment_intents p ON p.id=d.payment_intent_id
      AND p.org_id=d.org_id AND p.statement_id=d.statement_id AND p.merchant_instance_id=d.merchant_instance_id WHERE d.id=$1`
    : `SELECT c.org_id,coalesce(p.provider_data#>>'{payment_intent,id}',p.provider_data->>'payment_intent') AS pi,
        d.provider_id AS ref FROM payment_disputes d JOIN payments p ON p.id=d.payment_id
      JOIN charge_items c ON c.id=p.charge_item_id WHERE d.provider_id=$1`,[id]);
  await lock(db,"org:"+row.org_id);
  if(row.pi)await lock(db,"stripe-receipt:"+row.pi);
  await lock(db,"secondary-dispute:"+row.ref);
  await one(db,secondary ? "SELECT id FROM billing_disputes WHERE id=$1 FOR UPDATE" :
    "SELECT provider_id FROM payment_disputes WHERE provider_id=$1 FOR UPDATE",[id]);
  await requireCurrentFinance(db,actor,sessionHash,secondary);
}

export async function receiptHasConflict(db:DB,id:string,secondary:boolean) {
  const pending=await db.query(`SELECT 1 ${pendingAdjustmentSql}
    AND a.after->>'receipt_id'=$1 AND (a.after->>'secondary')::boolean=$2 LIMIT 1`,[id,secondary]);
  if(pending.rowCount)return true;
  // A won/closed dispute that first arrived closed did not necessarily
  // freeze secondary service. A case once opened requires explicit release.
  const disputes=await db.query(secondary ? `SELECT 1 FROM billing_disputes d
      WHERE d.payment_intent_id=$1 AND d.state<>'resolved_by_staff' AND (
        d.state NOT IN ('won','warning_closed','prevented') OR d.resolved_by IS NOT NULL OR
        EXISTS(SELECT 1 FROM tickets t WHERE t.org_id=d.org_id AND t.category='payment_refund'
          AND t.details->>'payment_intent_id'=d.payment_intent_id::text
          AND t.details->>'provider_dispute_id'=d.provider_dispute_id))
      LIMIT 1` : "SELECT 1 FROM payment_disputes WHERE payment_id=$1 AND state<>'resolved_by_staff' LIMIT 1",[id]);
  return Boolean(disputes.rowCount);
}

async function closeAdjustmentTickets(db:DB,actor:Actor|null,tickets:string[],receipt:string,secondary:boolean,ref:string) {
  const rows=await db.query<{id:string}>(`UPDATE tickets SET state='resolved',resolved_at=clock_timestamp(),
      next_action_at=NULL,revision=revision+1
    WHERE id=ANY($1::uuid[]) AND category='payment_refund' AND details->>'reason'='stripe_adjustment_conflict'
      AND details->>'provider_object_id'=$2 AND details->>($3::text)=$4
      AND state NOT IN ('resolved','closed') AND merged_into_ticket_id IS NULL RETURNING id`,
    [tickets,ref,secondary?"payment_intent_id":"payment_id",receipt]);
  for(const r of rows.rows)await audit(db,actor,"stripe_adjustment_case_resolved","tickets",r.id,
    {receipt_id:receipt,secondary,provider_object_id:ref});
}

export async function disputeDecisionOnce<T>(db:DB,actor:Actor,sessionHash:string,scope:string,key:string,
  data:unknown,id:string,secondary:boolean,run:()=>Promise<T>) {
  await lock(db,scope+":"+key);
  // Fresh requests authorize in the domain itself. Cached responses must
  // pass the same receipt locks and live authorization before being returned.
  if((await db.query("SELECT 1 FROM idempotency_keys WHERE scope=$1 AND key=$2",[scope,key])).rowCount)
    await lockDisputeDecision(db,actor,sessionHash,id,secondary);
  return idempotent(db,scope,key,data,run);
}

// Closing a support ticket is not evidence from the original merchant. Check
// the journal again after taking the same organization lock as settlement.
export async function assertAdjustmentClear(db:DB,id:string,secondary:boolean) {
  guard(!await receiptHasConflict(db,id,secondary),"REFUND_NOT_ALLOWED","Reconcile the conflicting adjustment with the original merchant first.",409);
}

// Only invoked inside the existing staff resolution transaction. Confirming
// the provider outcome alone cannot finalize events or release custody.
export async function finalizeDisputeReview(db:DB,actor:Actor,id:string,secondary:boolean,disputeId:string) {
  const held=await db.query<{id:string;ticket:string;verified:boolean}>(`SELECT pe.id,
      a.after->>'ticket_id' AS ticket,${disputeProvenSql} AS verified ${pendingAdjustmentSql}
    AND a.after->>'receipt_id'=$1 AND (a.after->>'secondary')::boolean=$2
    AND a.after->>'dispute'='true' AND a.after->>'object_id'=$3 FOR UPDATE OF pe`,[id,secondary,disputeId]);
  if(!held.rowCount)return;
  guard(held.rows.every(r=>r.verified),"DISPUTE_STILL_OPEN",
    "Reconcile this dispute with the original merchant first.",409);
  await closeAdjustmentTickets(db,actor,held.rows.map(r=>r.ticket),id,secondary,disputeId);
  const events=held.rows.map(r=>r.id);
  await db.query("UPDATE payment_events SET processed_at=clock_timestamp() WHERE id=ANY($1::uuid[])",[events]);
  await audit(db,actor,"stripe_dispute_review_released",secondary?"billing_payment_intent":"payments",id,
    {provider_dispute_id:disputeId,confirmed_events:events});
}

async function holdAdjustment(db:DB,e:Stripe.Event,p:StripeReceipt,dispute:boolean,priorTicket?:string) {
  const obj=e.data.object as Stripe.Dispute|Stripe.Refund;
  const ticket=priorTicket??uuid(), key=dispute ? obj.id : "stripe-refund-review:"+ticket;
  if(!priorTicket) {
    const orders=p.secondary
      ? await (await import("./unified-receivables")).holdSecondaryAdjustment(db,p.id,key)
      : await freezePrimaryOrders(db,p,key,"conflicting Stripe adjustment");
    await db.query(`INSERT INTO tickets(id,public_no,org_id,order_id,category,subject,details)
      VALUES($1,$2,$3,$4,'payment_refund',$5,$6)`,
      [ticket,code("PAY-"),p.org_id,orders[0]??null,
        dispute?"Verify dispute outcome with original merchant before releasing":
          "Verify refund and return balance transactions with original merchant before further refunds",
        {reason:"stripe_adjustment_conflict",priority:"urgent",merchant_instance_id:p.merchant_instance_id,
          provider_object_id:obj.id,event_id:e.id,linked_order_ids:orders,
          ...(p.secondary?{payment_intent_id:p.id}:{payment_id:p.id})}]);
  }
  const row=await one(db,`SELECT id FROM payment_events WHERE provider='stripe' AND event_id=$1`,[e.id]);
  await audit(db,null,"stripe_adjustment_conflict","payment_events",row.id,{
    receipt_id:p.id,secondary:p.secondary,object_id:obj.id,dispute,ticket_id:ticket,event_id:e.id});
  return "held" as const;
}

// Only an original, signed failure for the *same* economic object can
// resolve contradictory refund snapshots. A posted secondary allocation
// cannot be rewritten from a snapshot: it needs independent balance proof.
async function confirmRefundReturn(db:DB,e:Stripe.Event,p:StripeReceipt,ticket:string,
  approval:string|null,linkedApproval:string|null) {
  const r=e.data.object as Stripe.Refund;
  const pi=stripePaymentIntentId(r.payment_intent);
  const held=await db.query<{id:string;matches:boolean}>(`SELECT pe.id,
      (pe.merchant_instance_id IS NOT DISTINCT FROM $2::uuid AND pe.environment=$3
       AND pe.external_account_id IS NOT DISTINCT FROM $4 AND pe.payload#>>'{data,object,id}'=$5
       AND pe.payload#>>'{data,object,payment_intent}'=$6 AND pe.payload#>>'{adjustment,amount}'=$7
       AND upper(pe.payload#>>'{adjustment,currency}')=$8 AND a.after->>'receipt_id'=$9
       AND (a.after->>'secondary')::boolean=$10 AND a.after->>'dispute'='false'
       AND coalesce(CASE WHEN $10 THEN pe.payload#>>'{adjustment,metadata,billing_refund_id}'
                         ELSE pe.payload#>>'{adjustment,metadata,refund_id}' END,$12::text)
              IS NOT DISTINCT FROM $11::text) AS matches
      ${pendingAdjustmentSql} AND a.after->>'ticket_id'=$1 FOR UPDATE OF pe`,
    [ticket,p.merchant_instance_id,p.environment,p.account,r.id,pi,String(r.amount),p.currency,p.id,p.secondary,approval,linkedApproval]);
  guard(held.rowCount && held.rows.every(a=>a.matches) && adjustmentFacts(e),
    "REFUND_MISMATCH","Original refund evidence does not match this return.",409);
  if(p.secondary) {
    const current=(await db.query(`SELECT state FROM billing_refunds WHERE payment_intent_id=$1 AND provider_ref=$2
      AND merchant_instance_id=$3 FOR UPDATE`,[p.id,r.id,p.merchant_instance_id])).rows[0];
    if(current?.state==="succeeded") {
      await audit(db,null,"stripe_refund_return_pending_balance","tickets",ticket,{
        receipt_id:p.id,provider_ref:r.id,event_id:e.id,amount_cents:r.amount,currency:p.currency});
      return holdAdjustment(db,e,p,false,ticket);
    }
    const {reconcileStripeSecondaryBillingWebhook}=await import("./unified-receivables");
    const result=await reconcileStripeSecondaryBillingWebhook(db,e,p.merchant_instance_id,"webhook",undefined,p.id);
    if(!result.handled || (result.result as {state?:string})?.state!=="failed")return holdAdjustment(db,e,p,false,ticket);
  } else await reconcileStripeRefund(db,r,p,e.created);
  const ids=held.rows.map(h=>h.id);
  await db.query("UPDATE payment_events SET processed_at=clock_timestamp() WHERE id=ANY($1::uuid[])",[ids]);
  await closeAdjustmentTickets(db,null,[ticket],p.id,p.secondary,r.id);
  await audit(db,null,"stripe_refund_return_verified","tickets",ticket,{
    receipt_id:p.id,secondary:p.secondary,event_id:e.id,provider_ref:r.id,amount_cents:r.amount,
    currency:p.currency,confirmed_events:ids});
  const key="stripe-refund-review:"+ticket;
  if(p.secondary) {
    await db.query(`UPDATE order_blocks SET resolved_at=clock_timestamp() WHERE reason='payment_dispute'
      AND object_key=$1 AND resolved_at IS NULL AND order_id IN(SELECT id FROM orders WHERE org_id=$2)`,[key,p.org_id]);
    const row=await one(db,"SELECT statement_id FROM billing_payment_intents WHERE id=$1",[p.id]);
    await (await import("./unified-receivables")).restoreSecondaryIfUnblocked(db,p.id,row.statement_id);
  } else await releasePrimaryBlocks(db,key,p.org_id);
  return "superseded" as const; // already applied here; do not execute twice
}

// The primary dispute table predates money columns. Bind every later
// decision to the accepted, signed economic object rather than the charge
// ceiling. A pair of incompatible early notices must not choose a winner.
async function disputeEvidence(db:DB,p:StripeReceipt,d:Stripe.Dispute) {
  return one<{known:boolean;changed:boolean;pending_conflict:boolean}>(db,`WITH signed AS (
    SELECT pe.processed_at IS NOT NULL AS settled,
      pe.payload#>>'{adjustment,amount}'=$6 AND upper(pe.payload#>>'{adjustment,currency}')=$7 AS agrees
    FROM payment_events pe
    WHERE pe.provider='stripe' AND pe.type LIKE 'charge.dispute.%' AND pe.payload#>>'{data,object,id}'=$1
      AND pe.merchant_instance_id IS NOT DISTINCT FROM $2::uuid AND pe.environment=$3
      AND pe.external_account_id IS NOT DISTINCT FROM $4 AND pe.payload#>>'{data,object,payment_intent}'=$5
      AND pe.payload#>>'{adjustment,version}'='1'
      AND NOT EXISTS(SELECT 1 FROM audit_events a WHERE a.entity_type='payment_events'
        AND a.entity_id=pe.id AND a.action='stripe_adjustment_review')
  ) SELECT count(*) FILTER(WHERE settled AND agrees)>0 AS known,
      count(*) FILTER(WHERE settled AND NOT agrees)>0 AS changed,
      count(*) FILTER(WHERE NOT settled AND NOT agrees)>0 AS pending_conflict FROM signed`,
    [d.id,p.merchant_instance_id,p.environment,p.account,stripePaymentIntentId(d.payment_intent),String(d.amount),p.currency]);
}

// Look at all *already known* facts for this object BEFORE applying the
// first pending notification. An otherwise valid checkout must still settle
// exactly once. A conflict records risk, not a fabricated refund or dispute.
async function adjustmentDecision(db:DB,e:Stripe.Event,p:StripeReceipt) {
  const obj=e.data.object as Stripe.Refund|Stripe.Dispute;
  const dispute=e.type.startsWith("charge.dispute.");
  const prior=(await db.query<{ticket:string;amount:string;currency:string;approval:string|null}>(`SELECT a.after->>'ticket_id' AS ticket,
    pe.payload#>>'{adjustment,amount}' AS amount,upper(pe.payload#>>'{adjustment,currency}') AS currency,
    CASE WHEN $2::boolean THEN pe.payload#>>'{adjustment,metadata,billing_refund_id}'
         ELSE pe.payload#>>'{adjustment,metadata,refund_id}' END AS approval
    ${unresolvedAdjustmentSql}
    AND a.after->>'receipt_id'=$1 AND (a.after->>'secondary')::boolean=$2
    AND a.after->>'object_id'=$3 AND (a.after->>'dispute')::boolean=$4 LIMIT 1`,
    [p.id,p.secondary,obj.id,dispute])).rows[0];
  if(prior && !dispute)guard(prior.amount===String(obj.amount) && prior.currency===obj.currency?.toUpperCase(),
    "REFUND_MISMATCH","This event does not match the amount and currency already under review.",409);
  const existing=(await db.query<{id:string;state:string;owner:string;merchant_instance_id:string|null;amount_cents:number;source:string}>(dispute
    ? p.secondary ? "SELECT state,merchant_instance_id,amount_cents,payment_intent_id AS owner FROM billing_disputes WHERE provider_dispute_id=$1"
      : "SELECT state,merchant_instance_id,payment_id AS owner FROM payment_disputes WHERE provider_id=$1"
    : p.secondary ? "SELECT id,source,state,amount_cents,payment_intent_id AS owner FROM billing_refunds WHERE provider='stripe' AND provider_ref=$1 AND merchant_instance_id=$2"
      : "SELECT id,source,state,amount_cents,payment_id AS owner FROM refunds WHERE provider_ref=$1",
    !dispute&&p.secondary?[obj.id,p.merchant_instance_id]:[obj.id])).rows[0];
  if(dispute) {
    guard(!existing || (existing.owner===p.id && existing.merchant_instance_id===p.merchant_instance_id &&
      (!p.secondary || existing.amount_cents===obj.amount)),
      "PAYMENT_MISMATCH","The dispute belongs to a different receipt or amount.",409);
    const proof=await disputeEvidence(db,p,obj as Stripe.Dispute);
    guard(!proof.changed,"PAYMENT_MISMATCH","Signed dispute evidence has a different amount or currency.",409);
    if(!prior && ((!existing && proof.pending_conflict) || (existing && !p.secondary && !proof.known)))
      return holdAdjustment(db,e,p,true);
  } else {
    const localId=p.secondary?obj.metadata?.billing_refund_id:obj.metadata?.refund_id;
    guard(e.type!=="refund.failed" || obj.status==="failed","REFUND_MISMATCH","Invalid failure evidence.",409);
    if(localId) {
      const bound=await db.query(p.secondary
        ? `SELECT 1 FROM billing_refunds WHERE id::text=$1 AND payment_intent_id=$2
            AND source='platform' AND (provider_ref IS NULL OR provider_ref=$3)
            AND amount_cents=$4 AND state IN ('approved','succeeded','failed')`
        : `SELECT 1 FROM refunds WHERE id::text=$1 AND payment_id=$2 AND source='platform'
            AND (provider_ref IS NULL OR provider_ref=$3) AND amount_cents=$4 AND state IN ('approved','succeeded','failed')`,
        [localId,p.id,obj.id,obj.amount]);
      guard(bound.rowCount,"REFUND_MISMATCH","Refund metadata does not match the original approval.",409);
    }
    // Preserve the existing secondary mismatch ticket instead of converting
    // invalid money into an accepted duplicate, superseded status or hold.
    if((existing && (existing.owner!==p.id || existing.amount_cents!==obj.amount ||
       (localId && (existing.id!==localId || existing.source!=="platform")))) ||
       !Number.isSafeInteger(obj.amount) || obj.amount<=0 || obj.amount>p.amount_cents ||
       obj.currency?.toUpperCase()!==p.currency || !stripeRefundState(obj.status))return "apply";
    // Only an existing merchant refund reference can fill absent approval
    // metadata. Equal amounts on the same payment are not an identity.
    const linked=existing?.source==="platform" ? existing.id : null;
    const approval=localId??linked;
    if(prior)guard((prior.approval??linked)===approval,
      "REFUND_MISMATCH","The return does not match the original refund approval.",409);
    if(prior && e.type==="refund.failed")return confirmRefundReturn(db,e,p,prior.ticket,approval,linked);
    if(!existing && !prior && e.type==="refund.failed") {
      const conflicts=await db.query(`SELECT 1 FROM payment_events pe WHERE pe.provider='stripe'
        AND pe.processed_at IS NULL AND pe.type LIKE 'refund.%' AND pe.payload#>>'{data,object,id}'=$1
        AND pe.merchant_instance_id IS NOT DISTINCT FROM $2::uuid AND pe.environment=$3
        AND pe.external_account_id IS NOT DISTINCT FROM $4 AND pe.payload#>>'{data,object,payment_intent}'=$5
        AND pe.payload#>>'{adjustment,version}'='1'
        AND (CASE WHEN $6::boolean THEN pe.payload#>>'{adjustment,metadata,billing_refund_id}'
                  ELSE pe.payload#>>'{adjustment,metadata,refund_id}' END) IS DISTINCT FROM $7::text
        AND NOT EXISTS(SELECT 1 FROM audit_events a WHERE a.entity_type='payment_events' AND a.entity_id=pe.id
          AND a.action='stripe_adjustment_review') LIMIT 1`,
        [obj.id,p.merchant_instance_id,p.environment,p.account,stripePaymentIntentId(obj.payment_intent),p.secondary,approval]);
      if(conflicts.rowCount)return holdAdjustment(db,e,p,false);
    }
  }
  if(prior)return holdAdjustment(db,e,p,dispute,prior.ticket);
  const snapshots=(await db.query<{type:string;status:string;pending:boolean}>(`
    SELECT DISTINCT pe.type,pe.payload#>>'{data,object,status}' AS status,pe.processed_at IS NULL AS pending
    FROM payment_events pe WHERE pe.provider='stripe' AND pe.type=ANY($1::text[])
      AND pe.payload#>>'{data,object,id}'=$2 AND pe.payload#>>'{data,object,payment_intent}'=$3
      AND pe.merchant_instance_id IS NOT DISTINCT FROM $4::uuid AND pe.environment=$5
      AND pe.external_account_id IS NOT DISTINCT FROM $6
      AND (pe.event_id=$7 OR (pe.type='refund.failed' AND pe.processed_at IS NOT NULL
        AND pe.payload ? 'adjustment' AND pe.payload#>>'{data,object,status}'='failed' AND $15::boolean)
        OR (pe.payload->'adjustment'->>'version'='1'
        AND upper(pe.payload#>>'{adjustment,currency}')=$8
        AND pe.payload#>>'{adjustment,amount}'=$9
        AND (pe.payload#>>'{adjustment,metadata,merchant_instance_id}' IS NULL OR
             pe.payload#>>'{adjustment,metadata,merchant_instance_id}'=$4::uuid::text)
        AND (pe.payload#>>'{adjustment,metadata,legal_entity_id}' IS NULL OR
             pe.payload#>>'{adjustment,metadata,legal_entity_id}'=$10)
        AND (pe.payload#>>'{adjustment,metadata,payment_id}' IS NULL OR
             pe.payload#>>'{adjustment,metadata,payment_id}'=$11::text)
        AND (pe.payload#>>'{adjustment,metadata,billing_intent_id}' IS NULL OR
             pe.payload#>>'{adjustment,metadata,billing_intent_id}'=$12::text)
        AND (pe.payload#>>'{adjustment,metadata,refund_id}' IS NULL OR
             pe.payload#>>'{adjustment,metadata,refund_id}'=$13::text)
        AND (pe.payload#>>'{adjustment,metadata,billing_refund_id}' IS NULL OR
             pe.payload#>>'{adjustment,metadata,billing_refund_id}'=$14::text)
        AND NOT EXISTS(SELECT 1 FROM audit_events h WHERE h.entity_type='payment_events' AND h.entity_id=pe.id
          AND h.action IN ('stripe_adjustment_review','stripe_adjustment_conflict'))))
    `,[adjustmentTypes.filter(type=>type.startsWith(dispute?"charge.dispute.":"refund.")),
      obj.id,stripePaymentIntentId(obj.payment_intent),p.merchant_instance_id,p.environment,p.account,
      e.id,p.currency,String(obj.amount),p.legal_entity_id,p.secondary?null:p.id,p.secondary?p.id:null,
      p.secondary?null:(obj.metadata?.refund_id??existing?.id??null),
      p.secondary?(obj.metadata?.billing_refund_id??existing?.id??null):null,existing?.state==="failed"])).rows;
  if(!dispute) {
    const statuses=new Set(snapshots.map(s=>stripeRefundState(s.status)));
    if(existing?.state==="succeeded"||existing?.state==="failed")statuses.add(existing.state);
    if(statuses.has("succeeded") && statuses.has("failed")) {
      // The dedicated failure webhook describes a bank return. An ordinary
      // refund.updated snapshot alone cannot reverse success. The secondary
      // ledger cannot reverse posted allocations without separate evidence.
      if((!p.secondary || existing?.state!=="succeeded") && snapshots.some(s=>s.type==="refund.failed" && s.status==="failed"))
        return e.type==="refund.failed" && obj.status==="failed" ? "apply" : "superseded";
      return holdAdjustment(db,e,p,false);
    }
    return "apply";
  }
  const states=new Set(snapshots.filter(s=>s.pending).map(s=>s.status));
  if(existing?.state==="resolved_by_staff") {
    if(obj.status==="lost" || obj.status?.startsWith("appeal_") || (isProviderDisputeClosed(obj.status??"") &&
      snapshots.some(s=>!s.pending && isProviderDisputeClosed(s.status) && s.status!==obj.status)))
      return holdAdjustment(db,e,p,true);
    return "superseded";
  }
  if(existing)states.add(existing.state);
  const terminals=[...states].filter(isProviderDisputeClosed);
  if(terminals.length>1 || (terminals.length && [...states].some(s=>s.startsWith("appeal_"))))
    return holdAdjustment(db,e,p,true);
  return "apply";
}

type DisputeCheck={
  attempt:number;
  ticket:string; receipt:string; secondary:boolean; object_id:string; pi:string;
  merchant:string|null; account:string|null; environment:string; event_ids:string[]; amounts:string[]; currencies:string[];
};

// A queue is not exhausted just because the first page was checked. Each
// probe leaves an append-only attempt for this exact case, never raw errors.
async function pendingDisputeChecks(db:DB) {
  return (await db.query<DisputeCheck>(`WITH cases AS (
    SELECT a.after->>'ticket_id' AS ticket,a.after->>'receipt_id' AS receipt,
      (a.after->>'secondary')::boolean AS secondary,a.after->>'object_id' AS object_id,
      pe.payload#>>'{data,object,payment_intent}' AS pi,pe.merchant_instance_id AS merchant,
      pe.external_account_id AS account,pe.environment,min(a.id) AS ordinal,
      array_agg(pe.id) AS event_ids,array_agg(DISTINCT pe.payload#>>'{adjustment,amount}') AS amounts,
      array_agg(DISTINCT upper(pe.payload#>>'{adjustment,currency}')) AS currencies
    ${unresolvedAdjustmentSql} AND a.after->>'dispute'='true'
    GROUP BY 1,2,3,4,5,6,7,8
  )
  SELECT c.*,coalesce((prior.after->>'attempt')::int,0)+1 AS attempt
    FROM cases c LEFT JOIN LATERAL (
      SELECT h.id,h.after FROM audit_events h WHERE h.action='stripe_dispute_probe'
        AND h.entity_type='tickets' AND h.entity_id=c.ticket::uuid ORDER BY h.id DESC LIMIT 1
    ) prior ON TRUE
    WHERE prior.id IS NULL OR (prior.after->>'retry_at')::timestamptz<=clock_timestamp()
    ORDER BY prior.id ASC NULLS FIRST,c.ordinal,c.ticket LIMIT 5`)).rows;
}

export async function adjustmentBacklog(db:DB) {
  return one<{unverified:number;awaiting_release:number;refund_review:number}>(db,`WITH cases AS (
    SELECT a.after->>'ticket_id' AS ticket,(a.after->>'dispute')::boolean AS dispute,
      bool_and(${disputeProvenSql}) AS verified ${pendingAdjustmentSql} GROUP BY 1,2
  ) SELECT count(*) FILTER(WHERE dispute AND NOT verified)::int AS unverified,
      count(*) FILTER(WHERE dispute AND verified)::int AS awaiting_release,
      count(*) FILTER(WHERE NOT dispute)::int AS refund_review FROM cases`);
}

type ProbeResult="unmatched"|"credentials"|"transport"|"proof_mismatch"|"busy"|"changed"|"provider_pending"|"verified";
async function recordDisputeProbe(db:DB,actor:Actor,c:DisputeCheck,result:ProbeResult) {
  // One corrected snapshot can be checked immediately. Persistent mismatches
  // and unreachable merchants back off; untouched cases always go first.
  const delay=result==="verified" || (c.attempt===1 && result==="proof_mismatch")
    ? 0 : result==="provider_pending"
      ? Math.min(3600,2**Math.min(c.attempt,12))
      : Math.min(3600,30*2**Math.min(c.attempt-1,7));
  await db.query(`INSERT INTO audit_events(actor_type,actor_id,action,entity_type,entity_id,after)
    VALUES('staff',$1,'stripe_dispute_probe','tickets',$2,
      jsonb_build_object('attempt',$3::int,'result',$4::text,'backoff_seconds',$5::int,
        'retry_at',clock_timestamp()+make_interval(secs=>$5::int)))`,[actor.id,c.ticket,c.attempt,result,delay]);
}

// A late win is possible. Only a finance-triggered, MFA-protected read of
// the current dispute on the original account can supersede conflicting
// signed snapshots. This does not release a hold or mint a webhook receipt.
export async function prepareDisputeRecheck(db:DB,actor:Actor,sessionHash:string) {
  role(actor,"finance","super_admin");
  await requireStaffMfa(db,actor,sessionHash,15,"statement");
  if(isDemo())return async()=>({checked_now:0,verified_now:0});
  const pending=await pendingDisputeChecks(db);
  const results=new Map<DisputeCheck,ProbeResult>();
  const confirmed:{case:DisputeCheck;receipt:StripeReceipt;snapshot:Stripe.Dispute;version:number|null}[]=[];
  // Never call the provider while holding any org/PI/dispute locks.
  for(const c of pending) {
    results.set(c,"unmatched");
    const matches=(await stripeReceipts(db,c.pi)).filter(p=>p.merchant_instance_id===c.merchant &&
      p.environment===c.environment && p.account===c.account);
    const p=matches[0];
    if(!c.merchant || !c.account || matches.length!==1 || p.id!==c.receipt || p.secondary!==c.secondary ||
        c.amounts.length!==1 || c.currencies.length!==1 || c.currencies[0]!==p.currency)continue;
    results.set(c,"credentials");
    const creds=await resolveMerchantStripeCredentials(db,{merchantInstanceId:c.merchant,forNewCheckout:false});
    if(!creds.available || !creds.key || creds.source!=="merchant_vault" ||
      creds.merchantInstanceId!==c.merchant || creds.legalEntityId!==p.legal_entity_id ||
      creds.environment!==p.environment || creds.externalAccountId!==p.account)continue;
    try {
      const stripe=createStripeClient(creds.key,{timeout:3500,maxNetworkRetries:0});
      const [account,d]=await Promise.all([stripe.accounts.retrieve(null),stripe.disputes.retrieve(c.object_id)]);
      results.set(c,"proof_mismatch");
      if(account.id!==c.account || d.id!==c.object_id || d.livemode!==(c.environment==="live") ||
        stripePaymentIntentId(d.payment_intent)!==c.pi || d.currency?.toUpperCase()!==p.currency ||
        !Number.isSafeInteger(d.amount) || d.amount<=0 || d.amount>p.amount_cents || String(d.amount)!==c.amounts[0] ||
        (d.metadata?.merchant_instance_id && d.metadata.merchant_instance_id!==c.merchant) ||
        (d.metadata?.legal_entity_id && d.metadata.legal_entity_id!==p.legal_entity_id) ||
        (d.metadata?.payment_id && (p.secondary || d.metadata.payment_id!==p.id)) ||
        (d.metadata?.billing_intent_id && (!p.secondary || d.metadata.billing_intent_id!==p.id)) ||
        disputePhase(d.status)<0)continue;
      confirmed.push({case:c,receipt:p,snapshot:d,version:creds.credentialVersion});
    } catch {
      results.set(c,"transport");
    }
  }
  return async()=>{
    let verified=0;
    for(const {case:c,receipt:p,snapshot:d,version} of confirmed) {
      results.set(c,"busy");
      const take=async(key:string)=>(await db.query(
        "SELECT pg_try_advisory_xact_lock(hashtextextended($1,0)) AS ok",[key])).rows[0].ok;
      if(!await take("org:"+p.org_id) || !await take("stripe-receipt:"+c.pi) ||
        !await take("secondary-dispute:"+c.object_id))continue;
      // Pin the exact owner without waiting. In particular the secondary
      // writer re-reads org_id; its advisory locks must be re-entrant on
      // these same keys, never a new blocking lock on a different owner.
      const owner=await db.query(p.secondary
        ? `SELECT 1 FROM billing_payment_intents WHERE id=$1 AND org_id=$2 AND provider_payment_intent_id=$3
            FOR UPDATE SKIP LOCKED`
        : `SELECT 1 FROM payments p JOIN charge_items c ON c.id=p.charge_item_id
            WHERE p.id=$1 AND c.org_id=$2 AND coalesce(p.provider_data#>>'{payment_intent,id}',p.provider_data->>'payment_intent')=$3
            FOR SHARE OF p,c SKIP LOCKED`,[p.id,p.org_id,c.pi]);
      if(!owner.rowCount)continue;
      results.set(c,"changed");
      const matches=(await stripeReceipts(db,c.pi)).filter(r=>r.merchant_instance_id===c.merchant &&
        r.environment===c.environment && r.account===c.account);
      if(matches.length!==1 || matches[0].id!==p.id || matches[0].secondary!==p.secondary ||
         matches[0].org_id!==p.org_id || matches[0].legal_entity_id!==p.legal_entity_id ||
         matches[0].amount_cents!==p.amount_cents || matches[0].currency!==p.currency)continue;
      const occupied=await db.query(`SELECT 1 FROM payment_disputes
        WHERE provider_id=$1 AND ($2::boolean OR payment_id<>$3 OR merchant_instance_id IS DISTINCT FROM $4::uuid)
        UNION ALL SELECT 1 FROM billing_disputes WHERE provider_dispute_id=$1
          AND (NOT $2::boolean OR payment_intent_id<>$3 OR merchant_instance_id<>$4 OR amount_cents<>$5 OR currency<>$6)
        UNION ALL SELECT 1 ${pendingAdjustmentSql} AND a.after->>'dispute'='true' AND a.after->>'object_id'=$1
          AND ((a.after->>'secondary')::boolean<>$2 OR (a.after->>'receipt_id')::uuid<>$3)`,
        [c.object_id,p.secondary,p.id,c.merchant,d.amount,p.currency]);
      if(occupied.rowCount || (await disputeEvidence(db,p,d)).changed)continue;
      const open=(await db.query<{id:string}>(`SELECT pe.id ${unresolvedAdjustmentSql}
        AND a.after->>'ticket_id'=$1 FOR UPDATE OF pe SKIP LOCKED`,[c.ticket])).rows;
      if(open.length!==c.event_ids.length || open.some(x=>!c.event_ids.includes(x.id)))continue;
      if(!(await db.query(`SELECT 1 FROM merchant_instances m JOIN merchant_instance_secrets s
         ON s.merchant_instance_id=m.id AND s.secret_name='secret_key' AND s.status='active' AND s.revoked_at IS NULL
         WHERE m.id=$1 AND m.external_account_id=$2 AND m.environment=$3 AND m.legal_entity_id=$4 AND s.key_version=$5
         AND m.status IN ('accepting_new','legacy_only','paused') FOR SHARE OF m,s SKIP LOCKED`,
        [c.merchant,c.account,c.environment,p.legal_entity_id,version])).rowCount)continue;
      await requireCurrentFinance(db,actor,sessionHash,false);
      const due=d.evidence_details?.due_by ? new Date(d.evidence_details.due_by*1000) : null;
      if(p.secondary) {
        await (await import("./unified-receivables")).openOrUpdateSecondaryBillingDispute(db,null,p.id,{
          provider_dispute_id:d.id,amount_cents:d.amount,state:d.status,evidence_due_at:due?.toISOString(),
        },p.merchant_instance_id);
      } else {
        const updated=await db.query(`INSERT INTO payment_disputes(provider_id,payment_id,merchant_instance_id,
            state,evidence_due_at,updated_at) VALUES($1,$2,$3,$4,$5,now())
          ON CONFLICT(provider_id) DO UPDATE SET state=excluded.state,evidence_due_at=excluded.evidence_due_at,updated_at=now()
          WHERE payment_disputes.payment_id=excluded.payment_id AND payment_disputes.merchant_instance_id=excluded.merchant_instance_id`,
          [d.id,p.id,p.merchant_instance_id,d.status,due]);
        if(!updated.rowCount)continue;
      }
      await audit(db,actor,"stripe_dispute_verified","tickets",c.ticket,{
        receipt_id:p.id,secondary:p.secondary,provider_dispute_id:c.object_id,merchant_instance_id:c.merchant,
        status:d.status,confirmed_events:c.event_ids,release_authorized:false,
        amount_cents:d.amount,currency:p.currency,environment:p.environment,account:c.account,pi:c.pi});
      // Open, appealed and lost observations prove the risk, not a right
      // to release. New evidence must be obtainable after the probe delay.
      if(isProviderDisputeClosed(d.status) && d.status!=="lost") {
        results.set(c,"verified");
        verified++;
      } else results.set(c,"provider_pending");
    }
    for(const c of pending)await recordDisputeProbe(db,actor,c,results.get(c)??"changed");
    return {checked_now:pending.length,verified_now:verified};
  };
}

async function applyStripeAdjustment(db:DB,e:Stripe.Event,p:StripeReceipt) {
  const obj=e.data.object as Stripe.Refund|Stripe.Dispute;
  guard((!obj.metadata?.merchant_instance_id||obj.metadata.merchant_instance_id===p.merchant_instance_id) &&
    (!obj.metadata?.legal_entity_id||obj.metadata.legal_entity_id===p.legal_entity_id),
    "MERCHANT_INSTANCE_MISMATCH","The adjustment does not belong to the original merchant.",409);
  guard((!obj.metadata?.payment_id||(!p.secondary && obj.metadata.payment_id===p.id)) &&
    (!obj.metadata?.billing_intent_id||(p.secondary && obj.metadata.billing_intent_id===p.id)) &&
    !(p.secondary ? obj.metadata?.refund_id : obj.metadata?.billing_refund_id),
    "PAYMENT_MISMATCH","The adjustment references a different receipt.",409);
  if(e.type.startsWith("charge.dispute.")) {
    // Raw provider dispute IDs are also order-block keys. Never let the
    // same key acquire different owners in the two ledgers.
    guard(obj.id.length>=3 && obj.id.length<=128 && obj.status && disputePhase(obj.status)>=0 &&
      Number.isSafeInteger(obj.amount) && obj.amount>0 && obj.amount<=p.amount_cents &&
      typeof obj.currency==="string" && obj.currency.toUpperCase()===p.currency && adjustmentFacts(e) &&
      (!p.secondary || obj.amount<=50_000_000),
      "PAYMENT_MISMATCH","This dispute requires original merchant review.",409);
    await lock(db,"secondary-dispute:"+obj.id);
    const heldElsewhere=await db.query(`SELECT 1 ${pendingAdjustmentSql} AND a.after->>'dispute'='true'
      AND a.after->>'object_id'=$1 AND (a.after->>'receipt_id'<>$2 OR (a.after->>'secondary')::boolean<>$3)`,
      [obj.id,p.id,p.secondary]);
    guard(!heldElsewhere.rowCount,"PAYMENT_MISMATCH","Another receipt owns this dispute review.",409);
    const other=await db.query(p.secondary
      ? "SELECT 1 FROM payment_disputes WHERE provider_id=$1"
      : "SELECT 1 FROM billing_disputes WHERE provider_dispute_id=$1",[obj.id]);
    guard(!other.rowCount,"PAYMENT_MISMATCH","The dispute already belongs to another payment.",409);
  }
  const decision=await adjustmentDecision(db,e,p);
  if(decision==="held")return "held";
  if(decision==="superseded")return true;
  if(p.secondary) {
    const {reconcileStripeSecondaryBillingWebhook}=await import("./unified-receivables");
    const res=await reconcileStripeSecondaryBillingWebhook(db,e,p.merchant_instance_id,"webhook",undefined,p.id);
    guard(res.handled,"PAYMENT_MISMATCH","The adjustment could not be matched to confirmed funds.",409);
    // A discrepancy ticket is not a confirmed refund.
    return !(res.result as {reconciliation?:string})?.reconciliation;
  }
  if(e.type.startsWith("refund.")) {
    await reconcileStripeRefund(db,obj as Stripe.Refund,p,e.created);
  } else {
    await applyPrimaryDispute(db,e,p);
  }
  return true;
}

type AdjustmentRow={id:string;event_id:string;type:string;
  payload:ReturnType<typeof stripeEventSummary>&{adjustment?:ReturnType<typeof adjustmentFacts>}};

async function reviewStripeAdjustment(db:DB,row:Pick<AdjustmentRow,"id"|"event_id">,reason:string,p?:StripeReceipt) {
  await audit(db,null,"stripe_adjustment_review","payment_events",row.id,
    {event_id:row.event_id,reason,receipt_id:p?.id,secondary:p?.secondary});
  if(!p)return;
  await db.query(`INSERT INTO tickets(id,public_no,org_id,category,subject,details)
      VALUES($1,$2,$3,'payment_refund','Verify original merchant receipt and Stripe adjustment',$4)`,
    [uuid(),code("PAY-"),p.org_id,{reason:"stripe_adjustment_review",event_id:row.event_id,
      merchant_instance_id:p.merchant_instance_id,...(p.secondary?{payment_intent_id:p.id}:{payment_id:p.id})}]);
}

// Called by both signed checkout and authenticated finance lookup in the same
// transaction, after (and never instead of) real cash confirmation. No replay
// of old processed events, no second invocation of the cash allocator.
export async function resumeStripeAdjustments(db:DB,pi:string,id:string,secondary:boolean) {
  const receipts=await stripeReceipts(db,pi);
  const p=receipts.find(row=>row.id===id && row.secondary===secondary);
  if(!p)return;
  const pending=(await db.query<AdjustmentRow>(`SELECT id,event_id,type,payload FROM payment_events e
    WHERE provider='stripe' AND processed_at IS NULL AND type=ANY($1::text[])
      AND payload#>>'{data,object,payment_intent}'=$2 AND merchant_instance_id IS NOT DISTINCT FROM $3::uuid
      AND environment=$4 AND external_account_id IS NOT DISTINCT FROM $5
      AND NOT EXISTS(SELECT 1 FROM audit_events a WHERE a.entity_type='payment_events' AND a.entity_id=e.id
        AND a.action IN ('stripe_adjustment_review','stripe_adjustment_conflict'))
    ORDER BY payload#>>'{data,object,id}',
      CASE WHEN type='refund.failed' THEN 0 WHEN payload#>>'{data,object,status}' IN
        ('pending','requires_action','needs_response','warning_needs_response') THEN 1
        WHEN payload#>>'{data,object,status}' IN ('under_review','warning_under_review') THEN 2 ELSE 3 END
    FOR UPDATE`,[adjustmentTypes,pi,p.merchant_instance_id,p.environment,p.account])).rows;
  for(const row of pending) {
    const facts=row.payload.adjustment, obj=row.payload.data.object;
    if(facts?.version!==1 || !obj.id || !obj.status || !row.payload.created) {
      await reviewStripeAdjustment(db,row,"missing_signed_facts",p);
      continue;
    }
    const e={id:row.event_id,type:row.type,created:row.payload.created,livemode:p.environment==="live",
      data:{object:{...obj,amount:facts.amount,currency:facts.currency,
        metadata:{...obj.metadata,...facts.metadata},evidence_details:{due_by:facts.due_by}}}} as unknown as Stripe.Event;
    await db.query("SAVEPOINT stripe_adjustment");
    try {
      const applied=await applyStripeAdjustment(db,e,p);
      if(applied===true) {
        await db.query("UPDATE payment_events SET processed_at=clock_timestamp() WHERE id=$1 AND processed_at IS NULL",[row.id]);
        await audit(db,null,"stripe_adjustment_resumed","payment_events",row.id,{receipt_id:p.id,secondary,event_id:e.id});
      } else if(applied===false) {
        // The secondary refund handler has already filed the reconciliation ticket.
        await audit(db,null,"stripe_adjustment_review","payment_events",row.id,{event_id:e.id,reason:"refund_review"});
      }
    } catch(err) {
      // A conflicting adjustment must not lose a valid receipt. Database or
      // unexpected errors still roll back the whole transaction for retry.
      if(!(err instanceof Problem) || !["PAYMENT_MISMATCH","REFUND_MISMATCH","MERCHANT_INSTANCE_MISMATCH"].includes(err.code))throw err;
      await db.query("ROLLBACK TO SAVEPOINT stripe_adjustment");
      await reviewStripeAdjustment(db,row,err.code,p);
    }
    await db.query("RELEASE SAVEPOINT stripe_adjustment");
  }
}

async function receiveStripeAdjustment(db:DB,e:Stripe.Event,eventId:string,merchant:string|null,environment:string,account:string|null) {
  const obj=e.data.object as Stripe.Refund|Stripe.Dispute;
  const pi=stripePaymentIntentId(obj.payment_intent);
  const row={id:eventId,event_id:e.id};
  if(!pi || !obj.id || !obj.status) {
    await reviewStripeAdjustment(db,row,"missing_reference_or_status");
    return {received:true};
  }
  const scoped=(rows:StripeReceipt[])=>rows.filter(p=>p.merchant_instance_id===merchant &&
    p.environment===environment && p.account===account);
  let receipts=await stripeReceipts(db,pi);
  if(!receipts.length) {
    // Close the race with an uncommitted receipt. If one just committed,
    // release this probe lock before acquiring org -> PI in normal order.
    await db.query("SAVEPOINT stripe_receipt_probe");
    await lock(db,"stripe-receipt:"+pi);
    receipts=await stripeReceipts(db,pi);
    if(receipts.length)await db.query("ROLLBACK TO SAVEPOINT stripe_receipt_probe");
    await db.query("RELEASE SAVEPOINT stripe_receipt_probe");
    if(!receipts.length) {
      await audit(db,null,"stripe_adjustment_awaiting_receipt","payment_events",eventId,{event_id:e.id,type:e.type});
      return {received:true};
    }
  }
  const matches=scoped(receipts);
  if(!matches.length) {
    await audit(db,null,"webhook_merchant_mismatch","payments",null,{event_id:e.id,received_merchant_id:merchant});
    await reviewStripeAdjustment(db,row,"merchant_mismatch");
    return rejectedMerchantMismatch();
  }
  if(matches.length!==1) {
    await reviewStripeAdjustment(db,row,"ambiguous_receipt");
    return {received:true};
  }
  const p=matches[0];
  await lock(db,"org:"+p.org_id);
  await lock(db,"stripe-receipt:"+pi);
  const locked=scoped(await stripeReceipts(db,pi));
  guard(locked.length===1 && locked[0].id===p.id && locked[0].secondary===p.secondary,
    "PAYMENT_MISMATCH","The original receipt changed during adjustment processing.",409);
  const applied=await applyStripeAdjustment(db,e,p);
  if(applied===true) {
    await db.query("UPDATE payment_events SET processed_at=clock_timestamp() WHERE id=$1",[eventId]);
  } else if(applied===false) {
    await audit(db,null,"stripe_adjustment_review","payment_events",eventId,{event_id:e.id,reason:"refund_review"});
  }
  return {received:true};
}

async function freezePrimaryOrders(db:DB,p:StripeReceipt,key:string,state:string) {
  // Real but unallocated cash never owns the successful competing order.
  if(!(await db.query("SELECT 1 FROM charge_items WHERE id=$1 AND applied_payment_id=$2",[p.charge_item_id,p.id])).rowCount)
    return [];
  const linkedOrders=(await db.query<{order_id:string}>(
    `select order_id from inspection_quotes where id=$1
     union
     select order_id from charge_allocations where charge_id=$2
     union
     select distinct l.order_id from dispatch_quote_versions dq
     join dispatch_batch_items bi on bi.batch_id=dq.batch_id
     join order_line_item_links a on a.item_id=bi.item_id and a.unlinked_at is null
     join order_lines l on l.id=a.order_line_id
     where dq.id=$3`,
    [p.inspection_quote_id,p.charge_item_id,p.dispatch_quote_id]
  )).rows.map(r=>r.order_id);
  for(const ordId of linkedOrders) {
    const ord=await one(db,"select id,state from orders where id=$1 for update",[ordId]);
    if(["awaiting_payment","awaiting_samples","queued","inspecting","qa_review","report_ready","action_pending"].includes(ord.state)) {
      await db.query(
        "update orders set state='on_hold',held_at=now(),held_from_state=state,hold_reason='payment_dispute',revision=revision+1 where id=$1",
        [ordId]
      );
    }
    await db.query(
      `insert into order_blocks(id,order_id,reason,object_key,opened_at)
       values($1,$2,'payment_dispute',$3,now())
       on conflict(order_id,reason,object_key) where resolved_at is null do nothing`,
      [uuid(),ordId,key]
    );
    if(ord.state==="closed") {
      await recordPostClosureEventInternal(db,{
        orderId:ordId,
        orgId:p.org_id,
        eventKind:"payment_dispute",
        affectedDimensions:["financial","after_sales"],
        sourceEntityType:"legacy_payment_dispute",
        sourceEntityId:p.id,
        reopenedScope:"financial_only",
        summary:`Post-closure legacy payment dispute '${key}' (${state}) opened.`,
      });
    }
  }
  return linkedOrders;
}

async function applyPrimaryDispute(db:DB,e:Stripe.Event,p:StripeReceipt) {
  const dispute=e.data.object as Stripe.Dispute;
  const transition=await acceptDisputeEvent(db,e,dispute,p.id);
  if(!transition.accepted)return;
  await db.query(`insert into payment_disputes(provider_id,payment_id,merchant_instance_id,state,evidence_due_at,updated_at) values($1,$2,$3,$4,$5,now())
    on conflict(provider_id) do update set state=excluded.state,merchant_instance_id=coalesce(payment_disputes.merchant_instance_id,excluded.merchant_instance_id),evidence_due_at=excluded.evidence_due_at,updated_at=now()`,
    [dispute.id,p.id,p.merchant_instance_id,dispute.status,dispute.evidence_details?.due_by?new Date(dispute.evidence_details.due_by*1000):null]);
  if(transition.freeze) {
    const linkedOrders=await freezePrimaryOrders(db,p,dispute.id,dispute.status);
    const existingTicket=(await db.query(
      "select 1 from tickets where org_id=$1 and category='payment_refund' and details->>'dispute_id'=$2",
      [p.org_id,dispute.id]
    )).rowCount;
    if(!existingTicket) {
      await db.query(
        `insert into tickets(id,public_no,org_id,order_id,category,subject,details)
         values($1,$2,$3,$4,'payment_refund','Payment dispute opened',$5)`,
        [
          uuid(),
          code("DSP-"),
          p.org_id,
          linkedOrders[0]??null,
          {dispute_id:dispute.id,payment_id:p.id,charge_item_id:p.charge_item_id,merchant_instance_id:p.merchant_instance_id,linked_order_ids:linkedOrders,priority:"urgent"},
        ]
      );
    }
  }
}

export async function stripeEvent(db:DB,e:Stripe.Event,ctx?:Partial<VerifiedStripeWebhookContext>) {
  const rawEncrypted=encryptSecret(ctx?.raw??JSON.stringify(e));
  const envLabel=ctx?.environment??(e.livemode?"live":"sandbox");
  const eventId=uuid(), account=ctx?.externalAccountId??e.account??null;
  const adjustment=adjustmentTypes.includes(e.type);
  const payload={...stripeEventSummary(e),...(adjustment?{adjustment:adjustmentFacts(e)}:{})};
  const inserted=await db.query(
    `insert into payment_events(id,provider,event_id,type,payload,merchant_instance_id,environment,external_account_id,encrypted_raw_payload,raw_payload_expires_at,matched_via_grace_secret)
     values($1,'stripe',$2,$3,$4,$5,$6,$7,$8,now()+interval '30 days',$9)
     on conflict(provider,event_id) do nothing`,
    [eventId,e.id,e.type,payload,ctx?.merchantInstanceId??null,envLabel,account,rawEncrypted,Boolean(ctx?.matchedViaGraceSecret)],
  );
  if(!inserted.rowCount) {
    if(adjustment) {
      const prior=(await db.query<AdjustmentRow&{identical:boolean}>(`
        SELECT id,event_id,type,payload,payload=$6::jsonb AS identical FROM payment_events
        WHERE provider='stripe' AND event_id=$1 AND type=$2 AND merchant_instance_id IS NOT DISTINCT FROM $3::uuid
          AND environment=$4 AND external_account_id IS NOT DISTINCT FROM $5`,
        [e.id,e.type,ctx?.merchantInstanceId??null,envLabel,account,payload])).rows[0];
      guard(prior,"MERCHANT_INSTANCE_MISMATCH","This event is bound to another merchant or environment.",409);
      if(!("adjustment" in prior.payload)) {
        // Prior releases could acknowledge a webhook without matching funds.
        // Never reconstruct or post a historical adjustment on redelivery.
        if(!(await db.query(`SELECT 1 FROM audit_events WHERE action='stripe_adjustment_review'
            AND entity_type='payment_events' AND entity_id=$1`,[prior.id])).rowCount)
          await reviewStripeAdjustment(db,prior,"legacy_event_verify_original_merchant");
        return {received:true};
      }
      guard(prior.identical,"PAYMENT_MISMATCH","This event conflicts with the original adjustment.",409);
    }
    const rejectedAmount=await db.query(`select 1 from audit_events where action='payment_amount_mismatch'
      and entity_type='payments' and after->>'event_id'=$1 limit 1`,[e.id]);
    if(rejectedAmount.rowCount) {
      // A repeat can supply missing independent evidence (e.g. after a
      // temporary credential outage). Keep the original rejection and audit.
      if(ctx?.secondaryCapture && (await db.query(`SELECT 1 FROM payment_events
          WHERE provider='stripe' AND event_id=$1 AND merchant_instance_id=$2 AND environment=$3
            AND payload=$4::jsonb AND type=$5`,
        [e.id,ctx.merchantInstanceId,envLabel,stripeEventSummary(e),e.type])).rowCount) {
        await (await import("./unified-receivables")).reconcileStripeSecondaryBillingWebhook(
          db,e,ctx.merchantInstanceId??null,"webhook",ctx.secondaryCapture);
      }
      return rejectedPaymentAmount();
    }
    const rejectedMerchant=await db.query(`select 1 from audit_events where action='webhook_merchant_mismatch'
      and entity_type='payments' and after->>'event_id'=$1 limit 1`,[e.id]);
    if(rejectedMerchant.rowCount) return rejectedMerchantMismatch();
    return {received:true};
  }
  if(ctx?.merchantInstanceId) {
    await db.query(`update merchant_instances set webhook_verified_at=coalesce(webhook_verified_at,now()) where id=$1`,[ctx.merchantInstanceId]);
    if(ctx.matchedViaGraceSecret) {
      await audit(db,null,"webhook_verified_via_grace_secret","merchant_instances",ctx.merchantInstanceId,{event_id:e.id,type:e.type});
    }
  }
  if(["checkout.session.completed","checkout.session.async_payment_succeeded",
    "checkout.session.async_payment_failed","checkout.session.expired"].includes(e.type)) {
    const s=e.data.object as Stripe.Checkout.Session;
    const pid=s.metadata?.payment_id;
    if(!pid && s.metadata?.billing_intent_id) {
      const {reconcileStripeSecondaryBillingWebhook}=await import("./unified-receivables");
      try {
        const secondary = await reconcileStripeSecondaryBillingWebhook(db,e,ctx?.merchantInstanceId??null,"webhook",ctx?.secondaryCapture);
        guard(secondary.handled,"PAYMENT_MISMATCH","The secondary checkout could not be matched to a payment attempt.",409);
        if ((secondary.result as {mismatch?:string})?.mismatch==="amount") {
          await db.query("update payment_events set processed_at=now() where provider='stripe' and event_id=$1",[e.id]);
          return rejectedPaymentAmount();
        }
      } catch(err) {
        if(err instanceof Error && err.message==="MERCHANT_INSTANCE_MISMATCH_WEBHOOK") {
          await audit(db,null,"webhook_merchant_mismatch","payments",s.metadata.billing_intent_id,{
            event_id:e.id,received_merchant_id:ctx?.merchantInstanceId??s.metadata?.merchant_instance_id??null,
          });
          await db.query("update payment_events set processed_at=now() where provider='stripe' and event_id=$1",[e.id]);
          return rejectedMerchantMismatch();
        }
        throw err;
      }
    }
    if(pid && /^[0-9a-f-]{36}$/i.test(pid)) {
      const p=await one(db,`select p.*,c.org_id,c.inspection_quote_id from payments p join charge_items c on c.id=p.charge_item_id where p.id=$1`,[pid]);
      if(p.merchant_instance_id!==(ctx?.merchantInstanceId??null) ||
         (s.metadata?.merchant_instance_id && s.metadata.merchant_instance_id!==p.merchant_instance_id) ||
         (s.metadata?.legal_entity_id && s.metadata.legal_entity_id!==p.legal_entity_id)) {
        await audit(db,null,"webhook_merchant_mismatch","payments",pid,{
          event_id:e.id,expected_merchant_id:p.merchant_instance_id,received_merchant_id:ctx?.merchantInstanceId??s.metadata?.merchant_instance_id??null,
        });
        await db.query("update payment_events set processed_at=now() where provider='stripe' and event_id=$1",[e.id]);
        return rejectedMerchantMismatch();
      }
      const mode=stripeCheckoutMode(s.id);
      guard(p.provider==="stripe"&&mode&&(mode==="live")===e.livemode&&p.environment===envLabel&&
        (!p.provider_data?.checkout_mode||p.provider_data.checkout_mode===mode),
        "PAYMENT_MODE_MISMATCH","Payment does not match the Stripe attempt environment.",400);
      guard(!s.metadata?.billing_intent_id && p.charge_item_id===s.metadata?.charge_item_id && p.org_id===s.metadata?.org_id && (!p.provider_ref || p.provider_ref===s.id),
        "PAYMENT_MISMATCH","Payment does not match the accepted charge.");
      if(p.amount_cents!==s.amount_total || s.currency!=="usd") {
        const orderId=p.inspection_quote_id
          ?(await db.query<{order_id:string}>("select order_id from inspection_quotes where id=$1",[p.inspection_quote_id])).rows[0]?.order_id??null
          :null;
        await db.query("insert into tickets(id,public_no,org_id,order_id,category,subject,details) values($1,$2,$3,$4,'payment_refund',$5,$6)",
          [uuid(),code("PAY-"),p.org_id,orderId,"Reconcile payment amount or currency mismatch",{
            payment_id:pid,expected_cents:p.amount_cents,actual_cents:s.amount_total??null,currency:s.currency??null,event_id:e.id,
          }]);
        await audit(db,null,"payment_amount_mismatch","payments",pid,{event_id:e.id,expected_cents:p.amount_cents,actual_cents:s.amount_total??null,currency:s.currency??null});
        await db.query("update payment_events set processed_at=now() where provider='stripe' and event_id=$1",[e.id]);
        return rejectedPaymentAmount();
      }
      if((e.type==="checkout.session.completed" || e.type==="checkout.session.async_payment_succeeded") && s.payment_status==="paid") {
        const pi=stripePaymentIntentId(s.payment_intent);
        guard(pi,"PAYMENT_MISMATCH","The paid checkout lacks its original Stripe payment intent.",409);
        await applyPayment(db,pid,s.id,{payment_intent:pi,stripe_account_id:account},e.created);
      } else {
        await lock(db,"org:"+p.org_id);
        const state=e.type==="checkout.session.expired"?"canceled":e.type==="checkout.session.async_payment_failed"?"failed":"processing";
        await db.query(`update payments set state=$2,provider_ref=$3 where id=$1 and state in ('requires_payment','processing')`,[pid,state,s.id]);
      }
    }
  } else if(adjustment) {
    return receiveStripeAdjustment(db,e,eventId,ctx?.merchantInstanceId??null,envLabel,account);
  }
  await db.query("update payment_events set processed_at=now() where provider='stripe' and event_id=$1",[e.id]);
  return {received:true};
}
async function releasePrimaryBlocks(db:DB,key:string,org:string) {
  const blocks=(await db.query<{order_id:string}>(
    "update order_blocks set resolved_at=now() where reason='payment_dispute' and object_key=$1 and resolved_at is null and order_id in (select id from orders where org_id=$2) returning order_id",
    [key,org]
  )).rows;
  for(const b of blocks) {
    const rem=(await db.query("select 1 from order_blocks where order_id=$1 and resolved_at is null",[b.order_id])).rowCount;
    if(!rem) {
      const ord=await one(db,"select * from orders where id=$1 for update",[b.order_id]);
      if(ord.state==="on_hold" && ord.hold_reason==="payment_dispute" && ord.held_from_state) {
        await db.query(
          `update orders set state=$2,
             sla_due_at=case when sla_due_at is not null and held_at is not null then sla_due_at+greatest(now()-held_at,interval '0 seconds') else sla_due_at end,
             held_at=null,held_from_state=null,hold_reason=null,revision=revision+1
           where id=$1`,
          [b.order_id,ord.held_from_state]
        );
      }
    }
  }
}

export async function resolvePaymentDispute(
  db:DB,
  actor:Actor,
  providerId:string,
  input:{decision:"release_freeze"|"maintain_hold";reason:string},
  sessionHash:string,
) {
  await lockDisputeDecision(db,actor,sessionHash,providerId,false);
  const d=await one<{provider_id:string;payment_id:string;state:string;org_id:string}>(
    db,
    `select d.provider_id,d.payment_id,d.state,c.org_id
     from payment_disputes d join payments p on p.id=d.payment_id join charge_items c on c.id=p.charge_item_id
     where d.provider_id=$1 for update of d`,
    [providerId]
  );
  guard(
    isProviderDisputeClosed(d.state)||d.state==="resolved_by_staff",
    "DISPUTE_STILL_OPEN",
    "Wait for the provider dispute to close before resolving the freeze."
  );
  if(input.decision==="release_freeze") {
    guard(d.state!=="lost","DISPUTE_STILL_OPEN","A lost chargeback requires original merchant confirmation.",409);
    await finalizeDisputeReview(db,actor,d.payment_id,false,providerId);
    await db.query("update payment_disputes set state='resolved_by_staff',updated_at=now() where provider_id=$1",[providerId]);
    await db.query(
      `update tickets
       set state='resolved',
           resolved_at=coalesce(resolved_at,now()),
           next_action_at=null,
           revision=revision+1
       where org_id=$1
         and category='payment_refund'
         and details->>'dispute_id'=$2
         and state not in ('resolved','closed')`,
      [d.org_id,providerId]
    );
    await releasePrimaryBlocks(db,providerId,d.org_id);
  }
  await audit(db,actor,"resolve_payment_dispute","payments",d.payment_id,{
    provider_id:providerId,
    decision:input.decision,
    reason:input.reason.trim(),
  });
  return {provider_id:providerId,state:input.decision==="release_freeze"?"resolved_by_staff":d.state};
}
const refundableStates=["succeeded","partially_refunded","refunded"];
const committedRefunds=`select coalesce(sum(r.amount_cents),0)::int from refunds r
  where r.payment_id=p.id and r.state in ('approved','succeeded')`;
export async function orderRefundPayments(db:DB,actor:Actor,number:string) {
  role(actor,"support","super_admin");
  const order=await one(db,"select id,public_no from orders where replace(upper(public_no),'-','')=replace(upper($1),'-','')",[number]);
  const rows=(await db.query(`select p.id,${paymentGrossCents} amount_cents,p.state,p.created_at,(${paymentGrossCents})-(${committedRefunds}) refundable_cents
    from inspection_quotes q join charge_items c on c.inspection_quote_id=q.id join payments p on p.charge_item_id=c.id
    where q.order_id=$1 and p.state=any($2::text[])
      and (p.state<>'refunded' or (${paymentGrossCents})>(${committedRefunds})) order by p.created_at desc`,[order.id,refundableStates])).rows;
  const stage_preview=await computeOrderRefundStage(db,order.id);
  return {order,rows,stage_preview};
}
export async function refundRequest(db:DB,actor:Actor,pid:string,cents:number,reason:string,orderId?:string) {
  role(actor,"support","super_admin");
  const first=await one(db,`select c.org_id from payments p join charge_items c on c.id=p.charge_item_id where p.id=$1`,[pid]);
  await lock(db,"org:"+first.org_id);
  const p=await one(db,`select p.id,p.provider,p.merchant_instance_id,p.state,c.inspection_quote_id,(${paymentGrossCents})-(${committedRefunds}) refundable_cents
    from payments p join charge_items c on c.id=p.charge_item_id where p.id=$1 for update of p`,[pid]);
  if(orderId) await one(db,`select id from inspection_quotes where id=$1 and order_id=$2`,[p.inspection_quote_id,orderId]);
  await assertAdjustmentClear(db,p.id,false);
  guard(refundableStates.includes(p.state) && cents>0 && cents<=p.refundable_cents,"REFUND_NOT_ALLOWED","Refund exceeds the available paid balance.");
  const r=await one(db,`insert into refunds(id,payment_id,merchant_instance_id,source,channel,amount_cents,reason,requested_by) values($1,$2,$3,'platform',$4,$5,$6,$7)
    returning id as refund_id,state`,[uuid(),pid,p.merchant_instance_id??null,p.provider,cents,reason,actor.id]);
  await audit(db,actor,"request_refund","refunds",r.refund_id);
  return r;
}
async function syncPaymentRefundState(db:DB,paymentId:string) {
  const row=(await db.query<{amount_cents:number;state:string;refunded_cents:number}>(
    `select ${paymentGrossCents} amount_cents,p.state,
       coalesce((select sum(r.amount_cents)::int from refunds r where r.payment_id=p.id and r.state='succeeded'),0) refunded_cents
     from payments p where p.id=$1 for update of p`,
    [paymentId]
  )).rows[0];
  if(!row||!refundableStates.includes(row.state))return;
  const nextState=row.refunded_cents===0?"succeeded":row.refunded_cents>=row.amount_cents?"refunded":"partially_refunded";
  if(nextState!==row.state) {
    await db.query("update payments set state=$2,updated_at=now() where id=$1",[paymentId,nextState]);
  }
}

export async function recordRefundOutcome(db:DB,refundId:string,paymentId:string,state:string) {
  if(state!=="succeeded"&&state!=="failed")return;
  await syncPaymentRefundState(db,paymentId);
  if(state==="failed") {
    await db.query(`insert into tickets(id,public_no,org_id,order_id,category,subject,details)
      select $2,$3,c.org_id,q.order_id,'payment_refund','Review failed payment refund',
        jsonb_build_object('refund_id',r.id,'payment_id',p.id,'provider_ref',r.provider_ref)
      from refunds r join payments p on p.id=r.payment_id join charge_items c on c.id=p.charge_item_id
      left join inspection_quotes q on q.id=c.inspection_quote_id
      where r.id=$1 and not exists(select 1 from tickets k where k.org_id=c.org_id and k.category='payment_refund'
        and k.state not in ('resolved','closed') and k.details->>'refund_id'=r.id::text)`,[refundId,uuid(),code("PAY-")]);
  }
  await event(db,"refund."+state,{refund_id:refundId});
}

export async function refundApprove(db:DB,actor:Actor,id:string,rev:number,sessionHash:string,note?:string) {
  role(actor,"super_admin");
  await requireStaffMfa(db,actor,sessionHash,refundApprovalMfaMinutes);
  const first=await one(db,`select c.org_id from refunds r join payments p on p.id=r.payment_id join charge_items c on c.id=p.charge_item_id where r.id=$1`,[id]);
  await lock(db,"org:"+first.org_id);
  const r=await one(db,"select * from refunds where id=$1 for update",[id]);
  guard(r.revision===rev && r.state==="requested" && r.requested_by!==actor.id,"REFUND_NOT_ALLOWED","An independent approval and current request are required.");
  const p=await one(db,`select p.state,(${paymentGrossCents})-(${committedRefunds}) refundable_cents from payments p where p.id=$1 for update`,[r.payment_id]);
  await assertAdjustmentClear(db,r.payment_id,false);
  guard(r.amount_cents<=p.refundable_cents && refundableStates.includes(p.state),"REFUND_NOT_ALLOWED","The refundable balance has changed.");
  await db.query("update refunds set state='approved',approved_by=$2,revision=revision+1 where id=$1",[id,actor.id]);
  await event(db,"refund.approved",{refund_id:id});
  await audit(db,actor,"approve_refund","refunds",id,{
    payment_id:r.payment_id,
    amount_cents:r.amount_cents,
    ...(note?.trim()?{reason:note.trim()}:{}),
  });
  return {refund_id:id,state:"approved"};
}
export async function refundReject(db:DB,actor:Actor,id:string,rev:number,reason:string,sessionHash:string) {
  role(actor,"super_admin");
  const cleanReason=reason.trim();
  guard(cleanReason.length>=4,"INVALID_REASON","请填写至少 4 个字的驳回理由与审核结论。",422);
  await requireStaffMfa(db,actor,sessionHash,refundApprovalMfaMinutes);
  const first=await one(db,`select c.org_id from refunds r join payments p on p.id=r.payment_id join charge_items c on c.id=p.charge_item_id where r.id=$1`,[id]);
  await lock(db,"org:"+first.org_id);
  const r=await one(db,"select * from refunds where id=$1 for update",[id]);
  guard(r.revision===rev && r.state==="requested" && r.requested_by!==actor.id,"REFUND_NOT_ALLOWED","An independent reviewer and current request are required.");
  await db.query("update refunds set state='rejected',approved_by=$2,revision=revision+1 where id=$1",[id,actor.id]);
  await audit(db,actor,"reject_refund","refunds",id,{
    payment_id:r.payment_id,
    amount_cents:r.amount_cents,
    reason:cleanReason,
  });
  return {refund_id:id,state:"rejected"};
}
export async function executeRefund(db:DB,id:string) {
  const pre=await one<{provider:string;org_id:string}>(db,`select p.provider,c.org_id from refunds r
    join payments p on p.id=r.payment_id join charge_items c on c.id=p.charge_item_id where r.id=$1`,[id]);
  await lock(db,"org:"+pre.org_id);
  if(pre.provider!=="stripe") {
    await db.query("update refunds set notes=coalesce(notes,'Approved for manual finance execution') where id=$1",[id]);
    return;
  }
  const r=await one(db,`select r.*,p.provider_data,p.currency,p.provider_ref payment_reference,p.merchant_instance_id payment_merchant_instance_id,c.org_id,q.order_id
    from refunds r join payments p on p.id=r.payment_id join charge_items c on c.id=p.charge_item_id left join inspection_quotes q on q.id=c.inspection_quote_id where r.id=$1 for update of r`,[id]);
  if(r.state!=="approved" || r.provider_ref || r.manual_followup_required) return;
  await assertAdjustmentClear(db,r.payment_id,false);
  const boundMerchantId=r.merchant_instance_id??r.payment_merchant_instance_id??null;
  if(isDemo() && r.provider_data.demo) {
    await db.query("update refunds set state='succeeded',succeeded_at=now(),provider_ref=$2,merchant_instance_id=coalesce(merchant_instance_id,$3),revision=revision+1 where id=$1",[id,"demo_refund_"+id,boundMerchantId]);
    await recordRefundOutcome(db,id,r.payment_id,"succeeded");
    await audit(db,null,"refund_executed","refunds",id,{payment_id:r.payment_id,amount_cents:r.amount_cents,provider_ref:"demo_refund_"+id,merchant_instance_id:boundMerchantId});
    return;
  }
  const mode=stripeCheckoutMode(r.payment_reference);
  guard(mode&&!isDemo(),"PAYMENT_MODE_MISMATCH","The original Stripe payment environment could not be verified.",503);
  const creds=await resolveMerchantStripeCredentials(db,{merchantInstanceId:boundMerchantId,mode,forNewCheckout:false});
  if(boundMerchantId && (!creds.available || !creds.key)) {
    const reasonText=creds.reason??"ORIGINAL_MERCHANT_UNAVAILABLE";
    await db.query(
      `update refunds
       set merchant_instance_id=coalesce(merchant_instance_id,$2),
           manual_followup_required=true,
           manual_followup_reason=$3,
           revision=revision+1
       where id=$1`,
      [id,boundMerchantId,reasonText],
    );
    await db.query(
      `insert into tickets(id,public_no,org_id,order_id,category,subject,details)
       select $1,$2,$3,$4,'payment_refund','Manual refund follow-up: original merchant unavailable',$5
       where not exists(select 1 from tickets where org_id=$3 and category='payment_refund' and state not in ('resolved','closed') and details->>'refund_id'=$6)`,
      [
        uuid(),
        code("PAY-"),
        r.org_id,
        r.order_id??null,
        {refund_id:id,payment_id:r.payment_id,merchant_instance_id:boundMerchantId,reason:reasonText,priority:"urgent"},
        id,
      ],
    );
    await audit(db,null,"refund_manual_followup_required","refunds",id,{payment_id:r.payment_id,merchant_instance_id:boundMerchantId,reason:reasonText});
    return;
  }
  guard(creds.available&&creds.key,"STRIPE_UNAVAILABLE","Credentials for the original Stripe payment environment are unavailable.",503);
  const intent=r.provider_data?.payment_intent;
  guard(typeof intent==="string"&&intent.startsWith("pi_"),"PAYMENT_REFERENCE_MISSING","The original Stripe payment reference is unavailable.",409);
  const result=await createStripeClient(creds.key,{timeout:10000,maxNetworkRetries:1}).refunds.create({payment_intent:intent,amount:r.amount_cents,metadata:{refund_id:id,...(boundMerchantId?{merchant_instance_id:String(boundMerchantId)}:{})}},{idempotencyKey:id});
  const nextState=stripeRefundState(result.status);
  guard(result.id&&nextState&&result.amount===r.amount_cents&&result.currency===r.currency.toLowerCase()&&
    (typeof result.payment_intent==="string"?result.payment_intent:result.payment_intent?.id)===intent,
    "REFUND_MISMATCH","The provider response does not match the approved refund.",409);
  await db.query("update refunds set provider_ref=$2,state=$3,merchant_instance_id=coalesce(merchant_instance_id,$4),revision=revision+1,succeeded_at=case when $3='succeeded' then now() end where id=$1",[id,result.id,nextState,boundMerchantId]);
  await recordRefundOutcome(db,id,r.payment_id,nextState);
  if(nextState==="succeeded") {
    await audit(db,null,"refund_executed","refunds",id,{payment_id:r.payment_id,amount_cents:r.amount_cents,provider_ref:result.id,merchant_instance_id:boundMerchantId});
  }
}
