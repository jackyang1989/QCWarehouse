import Stripe from "stripe";
import { pool, transaction, type DB } from "../db";
import { audit, guard, isDemo, lock, one } from "./common";
import { stripeCheckoutMode } from "./integrations";
import { createStripeClient, listActiveCheckoutModesWithCredentials, resolveMerchantStripeCredentials } from "./payment-merchants";
import { verifiedStripeCharge } from "./payments";

export const stripeSettlementJob="payment.stripe_settlement";
const scheduledBatch=50;
const pollIntervalMs=15*60_000;
const pendingWindowMs=30*24*60*60_000;
const chargeTransactionTypes=new Set(["charge","payment"]);

export async function scheduleStripeSettlements() {
  if(isDemo())return false;
  const activeCreds=await listActiveCheckoutModesWithCredentials(pool);
  const prefixes=[...new Set(activeCreds.map(c=>`cs_${c.mode}_`))];
  const merchantIds=activeCreds.map(c=>c.merchantInstanceId).filter((v):v is string=>Boolean(v));
  if(!prefixes.length)return false;
  return transaction(async db=>{
    await lock(db,stripeSettlementJob);
    const queued=await db.query(`insert into outbox_events(type,payload)
      select $1,jsonb_build_object(c.source_kind,c.source_id)
      from payment_cash_movements c
      where c.provider='stripe' and not c.is_demo and c.settled_at is null
        and left(c.checkout_ref,8)=any($2::text[]) and left(c.intent_ref,3)='pi_'
        and (c.movement_cents>0 or left(c.provider_ref,3)='re_')
        and (c.merchant_instance_id is null or c.merchant_instance_id=any($4::uuid[]))
        and not exists(select 1 from outbox_events j where j.type=$1 and j.payload->>c.source_kind=c.source_id::text)
      order by c.movement_at,c.source_kind,c.source_id limit $3`,[stripeSettlementJob,prefixes,scheduledBatch,merchantIds]);
    return Boolean(queued.rowCount);
  });
}

function nextPoll(jobCreated:Date,availableOn?:number) {
  const until=jobCreated.valueOf()+pendingWindowMs;
  guard(Date.now()<until,"STRIPE_SETTLEMENT_STILL_PENDING","The provider has not made the charge balance available in the polling window.",503);
  return new Date(Math.min(until,Math.max(Date.now()+pollIntervalMs,(availableOn??0)*1000)));
}

const sourceColumns = ["payment_id","refund_id","billing_payment_intent_id","billing_refund_id"] as const;
type SettlementSource = typeof sourceColumns[number];

export async function importStripeSettlementJob(db: DB, payload: Record<string, unknown>, jobCreated: Date) {
  const fields = sourceColumns.filter((name) => typeof payload[name] === "string");
  guard(fields.length === 1, "STRIPE_SETTLEMENT_MISMATCH", "Expected one cash movement.", 409);
  return importStripeSettlement(db, String(payload[fields[0]]), jobCreated, fields[0]);
}

export async function importStripeSettlement(db:DB,paymentId:string,jobCreated:Date,kind:SettlementSource="payment_id") {
  guard(sourceColumns.includes(kind),"STRIPE_SETTLEMENT_MISMATCH","Unknown cash movement.",409);
  const payment=await one<{
    id:string;anchor_id:string;org_id:string;checkout_ref:string|null;intent_ref:string|null;provider_ref:string;
    amount_cents:number;movement_cents:number;currency:string;is_demo:boolean;merchant_instance_id:string|null;
    legal_entity_id:string|null;secondary:boolean;environment:string;
    discrepant_checkout_id:string|null;verified_charge_id:string|null;verified_account_id:string|null;
  }>(db,`select c.*,p.discrepant_checkout_id,p.provider_data->>'charge_id' as verified_charge_id,
      p.provider_data->>'account_id' as verified_account_id
    from payment_cash_movements c left join billing_payment_intents p on c.secondary and p.id=c.id
    where c.provider='stripe' and c.source_kind=$1 and c.source_id=$2`,
    [kind,paymentId]);
  const mode=stripeCheckoutMode(payment.checkout_ref);
  const intentId=payment.intent_ref;
  const isRefund=payment.movement_cents<0;
  guard(!isDemo()&&!payment.is_demo&&mode&&intentId&&intentId.startsWith("pi_")&&
    (!payment.environment || (payment.environment==="live")===(mode==="live")) &&
    (!payment.secondary || (payment.merchant_instance_id && payment.legal_entity_id)),
    "STRIPE_SETTLEMENT_MODE","The original Stripe payment environment could not be verified.",409);
  const creds=await resolveMerchantStripeCredentials(db,{merchantInstanceId:payment.merchant_instance_id,mode,forNewCheckout:false});
  guard(creds.available&&creds.key&&creds.mode===mode&&(!payment.merchant_instance_id ||
    (creds.merchantInstanceId===payment.merchant_instance_id&&(!payment.legal_entity_id || creds.legalEntityId===payment.legal_entity_id))),
    payment.merchant_instance_id?"ORIGINAL_MERCHANT_UNAVAILABLE":"STRIPE_UNAVAILABLE",
    "The Stripe key for the original merchant instance or environment is unavailable.",503);
  const api=createStripeClient(creds.key,{timeout:10_000,maxNetworkRetries:1});
  if(payment.discrepant_checkout_id) {
    guard(payment.verified_account_id && payment.verified_account_id===creds.externalAccountId &&
      (await api.accounts.retrieve(null)).id===payment.verified_account_id,
      "STRIPE_SETTLEMENT_MISMATCH","The original capture account does not match.",409);
  }
  let balance: Stripe.BalanceTransaction | string | null;
  let sourceId: string;
  if (isRefund) {
    const refund = await api.refunds.retrieve(payment.provider_ref,{expand:["balance_transaction"]});
    const pi = typeof refund.payment_intent==="string" ? refund.payment_intent : refund.payment_intent?.id;
    guard(refund.id===payment.provider_ref && pi===intentId && refund.status==="succeeded" &&
      refund.currency===payment.currency.toLowerCase() && refund.amount===-payment.movement_cents &&
      (!refund.metadata?.merchant_instance_id || refund.metadata.merchant_instance_id===payment.merchant_instance_id),
      "STRIPE_SETTLEMENT_MISMATCH","The refund does not match the original receipt.",409);
    balance=refund.balance_transaction;
    sourceId=refund.id;
  } else {
    const intent=await api.paymentIntents.retrieve(intentId,{expand:["latest_charge.balance_transaction"]});
    const charge=verifiedStripeCharge(intent,{
      intentId,paymentId:payment.discrepant_checkout_id??payment.id,chargeId:payment.anchor_id,
      orgId:payment.org_id,amountCents:payment.amount_cents,currency:payment.currency,mode,
      secondaryMerchantId:payment.secondary ? payment.merchant_instance_id! : undefined,
      verifiedSecondaryCaptureId:payment.discrepant_checkout_id ? payment.verified_charge_id! : undefined,
    });
    guard(charge && (!payment.discrepant_checkout_id || (charge.id===payment.verified_charge_id &&
        intent.metadata.legal_entity_id===payment.legal_entity_id)),
      "STRIPE_SETTLEMENT_MISMATCH","The Stripe charge does not match the verified payment.",409);
    balance=charge.balance_transaction;
    sourceId=charge.id;
  }
  if(!balance)return nextPoll(jobCreated);
  const tx=typeof balance==="string" ? await api.balanceTransactions.retrieve(balance) : balance;
  const source=typeof tx.source==="string"?tx.source:tx.source?.id;
  const currency=tx.currency.toUpperCase();
  const sameCurrency=currency===payment.currency.toUpperCase();
  const validRate=tx.exchange_rate!=null&&Number.isFinite(tx.exchange_rate)&&tx.exchange_rate>0;
  guard(tx.id.startsWith("txn_")&&source===sourceId&&(isRefund?["refund","payment_refund"].includes(tx.type):chargeTransactionTypes.has(tx.type))&&
    ["available","pending"].includes(tx.status)&&Number.isSafeInteger(tx.available_on)&&tx.available_on>0&&
    Number.isSafeInteger(tx.amount)&&Number.isSafeInteger(tx.fee)&&Number.isSafeInteger(tx.net)&&
    (isRefund ? tx.amount<0 : tx.amount>0)&&tx.amount-tx.fee===tx.net&&/^[A-Z]{3}$/.test(currency)&&
    (tx.exchange_rate==null||validRate)&&(sameCurrency?tx.amount===payment.movement_cents:validRate && Math.abs(tx.amount-payment.movement_cents*tx.exchange_rate!)<=1),
    "STRIPE_SETTLEMENT_MISMATCH","The Stripe balance transaction does not match the charge or its settlement currency.",409);
  if(typeof balance==="string")
    guard(tx.id===balance,"STRIPE_SETTLEMENT_MISMATCH","The balance transaction reference has changed.",409);
  await lock(db,`${stripeSettlementJob}:${kind}:${paymentId}`);
  const prior=(await db.query<{provider_transaction_id:string;settled_at:Date|null}>(
    `select provider_transaction_id,settled_at from payment_settlements where ${kind}=$1 limit 1`,[paymentId])).rows[0];
  guard(!prior||prior.provider_transaction_id===tx.id,
    "STRIPE_SETTLEMENT_CONFLICT","The payment already has a different balance transaction.",409);
  const settledAt=tx.status==="available"?new Date(tx.available_on*1000):null;
  const stored=await db.query(`insert into payment_settlements(provider_transaction_id,${kind},merchant_instance_id,legal_entity_id,gross_minor,fee_minor,net_minor,currency,exchange_rate,settled_at)
    values($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)
    on conflict(provider_transaction_id) do update set settled_at=coalesce(payment_settlements.settled_at,excluded.settled_at),
      merchant_instance_id=coalesce(payment_settlements.merchant_instance_id,excluded.merchant_instance_id),
      legal_entity_id=coalesce(payment_settlements.legal_entity_id,excluded.legal_entity_id)
    where payment_settlements.${kind}=excluded.${kind} and payment_settlements.gross_minor=excluded.gross_minor
      and (payment_settlements.merchant_instance_id is null or payment_settlements.merchant_instance_id=excluded.merchant_instance_id)
      and (payment_settlements.legal_entity_id is null or payment_settlements.legal_entity_id=excluded.legal_entity_id)
      and payment_settlements.fee_minor=excluded.fee_minor and payment_settlements.net_minor=excluded.net_minor
      and payment_settlements.currency=excluded.currency and payment_settlements.exchange_rate is not distinct from excluded.exchange_rate
    returning settled_at`,[tx.id,paymentId,payment.merchant_instance_id,payment.legal_entity_id??creds.legalEntityId,tx.amount,tx.fee,tx.net,currency,tx.exchange_rate??null,settledAt]);
  guard(stored.rowCount,"STRIPE_SETTLEMENT_CONFLICT","The existing balance transaction differs from the provider record.",409);
  if(!stored.rows[0].settled_at)return nextPoll(jobCreated,tx.available_on);
  if(!prior?.settled_at)
    await audit(db,null,"stripe_balance_available",kind==="payment_id"?"payments":kind.replace(/_id$/, "s"),paymentId,{balance_transaction_id:tx.id,available_at:stored.rows[0].settled_at,merchant_instance_id:payment.merchant_instance_id});
  return null;
}
