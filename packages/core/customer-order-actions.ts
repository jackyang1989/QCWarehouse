import { paymentAwaitingResolution, unresolvedQuotePayment } from "./common";
import { declaredItemTracking, inboundParcelOrders } from "./fulfillment-reads";

// o, ao, t, p and attributed are the same active order / inbound / parcel
// association as the intake reconciliation. A free-text ticket, an old
// advice-only note or a ticket about a different box cannot answer this one.
export function receiptDecisionSql() {
  return `cross join lateral (
      select count(*)::int cnt from order_lines l join expected_items e on e.order_line_id=l.id and e.in_scope
      where l.order_id=o.id and l.org_id=o.org_id
        and (${declaredItemTracking}=t.tracking_norm or (${declaredItemTracking}='' and
          (select count(*) from advice_orders ao2 where ao2.order_id=o.id and ao2.org_id=o.org_id)=1))
    ) declared
    left join lateral (
      select k.id,k.public_no,k.state,k.created_at,k.details->>'discrepancy_resolution' resolution
      from tickets k where k.org_id=o.org_id and k.order_id=o.id and k.category in ('receipt_mismatch','damage_or_loss')
        and k.details->>'package_id'=p.id::text
        and (not (k.details ? 'discrepancy_resolution') or k.details->>'parcel_advice_id'=ao.advice_id::text)
      order by (k.details ? 'discrepancy_resolution') desc,k.created_at desc,k.id desc limit 1
    ) receipt_case on true
    cross join lateral (
      select (declared.cnt>0 and (attributed.logged>declared.cnt or
        (${inboundParcelOrders}=1 and attributed.logged>0 and attributed.logged<declared.cnt))) quantity_issue,
        coalesce(p.condition_note ~ '^\\[outer:(crushed|torn|wet)\\]',false) outer_issue
    ) receipt_issue
    cross join lateral (
      select o.state in ('awaiting_samples','samples_ready','queued','on_hold') and p.id is not null
        and (p.advice_id is null or p.advice_id=ao.advice_id) and receipt_case.id is null
        and (receipt_issue.quantity_issue or receipt_issue.outer_issue) needs_response
    ) receipt`;
}

// Used both in /actions and the customer-facing instruction card. Only the
// current supplemental inspection charge may offer checkout. Payment evidence
// under review is never a reason to collect again, even past quote expiry.
export function instructionPaymentSql() {
  return `case
    when i.status<>'awaiting_payment' then null
    when c.id is null or iq.id is null or c.voided_at is not null or iq.revision is null
      or c.amount_cents is distinct from i.fee_delta_cents or c.amount_cents<=0
      or c.currency is distinct from iq.currency or c.currency<>'USD' or iq.amount_cents<>c.amount_cents then 'unavailable'
    when c.applied_payment_id is not null or c.free_authorization is not null or i.payment_confirmed_at is not null then 'settled'
    when exists(select 1 from payments p where p.charge_item_id=c.id and ${paymentAwaitingResolution})
      or (iq.expires_at<=now() and ${unresolvedQuotePayment}) then 'processing'
    when iq.expires_at<=now() then 'expired'
    when iq.expires_at>now() then 'open'
    else 'unavailable' end`;
}

export const instructionChargeJoins=`left join charge_items c on c.id=i.supplemental_charge_item_id
    and c.instruction_id=i.id and c.org_id=i.org_id and c.purpose='inspection'
    and c.snapshot->>'order_id'=i.order_id::text and c.snapshot->>'instruction_id'=i.id::text
    and c.snapshot->>'instruction_version'=i.version::text
  left join inspection_quotes iq on iq.id=c.inspection_quote_id and iq.order_id=i.order_id
    and iq.terms_snapshot->>'instruction_id'=i.id::text
    and iq.terms_snapshot->>'instruction_version'=i.version::text`;

export const openMismatchSql=`(w.identity_state='mismatch' or exists(
    select 1 from order_blocks mismatch_block
    where mismatch_block.order_id=l.order_id and mismatch_block.reason='identity_mismatch'
      and mismatch_block.object_key=e.id::text and mismatch_block.resolved_at is null
  ))`;
