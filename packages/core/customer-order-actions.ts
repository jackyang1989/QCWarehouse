import { paymentAwaitingResolution, unresolvedQuotePayment } from "./common";
import { declaredItemTracking, inboundParcelOrders } from "./fulfillment-reads";

// o, ao, t, p and attributed are the same active order / inbound / parcel
// association as the intake reconciliation. A free-text ticket, an old
// advice-only note or a ticket about a different box cannot answer this one.
// QTY and parcel-level EXC are matched independently. A new response records
// the exact pending reason. Legacy responses lack that field: prefer quantity
// for receipt_mismatch if both are present; never cover both by inference.
export function receiptDecisionSql() {
  return `cross join lateral (
      select count(*)::int cnt from order_lines l join expected_items e on e.order_line_id=l.id and e.in_scope
      where l.order_id=o.id and l.org_id=o.org_id
        and (${declaredItemTracking}=t.tracking_norm or (${declaredItemTracking}='' and
          (select count(*) from advice_orders ao2 where ao2.order_id=o.id and ao2.org_id=o.org_id)=1))
    ) declared
    cross join lateral (
      select (declared.cnt>0 and (attributed.logged>declared.cnt or
        (${inboundParcelOrders}=1 and attributed.logged>0 and attributed.logged<declared.cnt))) quantity_issue,
        coalesce(p.condition_note ~ '^\\[outer:(crushed|torn|wet)\\]',false) outer_issue
    ) detected
    cross join lateral (
      select case when attributed.logged<declared.cnt then 'shortage' else 'overage' end quantity_kind
    ) kind
    cross join lateral (
      select bool_or(m.quantity) quantity_covered, bool_or(m.outer_carton) outer_covered,
        (array_agg(m.id order by m.answered desc, m.created_at desc, m.id desc)
          filter (where m.quantity or m.outer_carton or m.answered))[1] ticket_id
      from (
        select k.id,k.created_at,answer.exact answered,
          detected.quantity_issue and (
            (answer.exact and ((k.details->>'discrepancy_kind'=kind.quantity_kind
              and k.details->>'expected_qty'=declared.cnt::text and k.details->>'actual_qty'=attributed.logged::text) or
              (not (k.details ? 'discrepancy_kind') and k.category='receipt_mismatch')))
            or (warehouse.covered and k.public_no like 'QTY-%' and k.details->>'discrepancy_type'=kind.quantity_kind
              and k.details->>'expected_qty'=declared.cnt::text and k.details->>'actual_qty'=attributed.logged::text)
            or (warehouse.covered and ex.exception_type=case kind.quantity_kind
                when 'shortage' then 'shortage_confirmed' else 'overage_uncommissioned' end
              and ex.expected_qty=declared.cnt and ex.actual_qty=attributed.logged)
          ) quantity,
          detected.outer_issue and (
            (answer.exact and (k.details->>'discrepancy_kind'='damaged_outer' or
              (not (k.details ? 'discrepancy_kind') and (k.category='damage_or_loss' or not detected.quantity_issue))))
            or (warehouse.covered and ex.exception_type='damaged_outer')
          ) outer_carton
        from tickets k
        left join receiving_exceptions ex on ex.ticket_id=k.id and ex.org_id=o.org_id and ex.order_id=o.id
          and ex.package_id=p.id and ex.scope_level='parcel_level' and ex.item_id is null
          and (ex.status in ('open','waiting_customer','waiting_internal')
            or (ex.status='resolved' and ex.resolved_at is not null and ex.resolved_by is not null))
          and k.public_no like 'EXC-%'
          and k.details->>'exception_type'=ex.exception_type and k.details->>'scope_level'=ex.scope_level
        cross join lateral (select coalesce(k.details->>'parcel_advice_id'=ao.advice_id::text and
          k.details->>'discrepancy_resolution' in ('proceed_with_received','wait_remaining','replace_or_dispute'),false) exact) answer
        cross join lateral (select k.category='receipt_mismatch' and (
          k.state in ('open','waiting_customer','waiting_internal') or
          (k.state in ('resolved','closed') and k.resolved_at is not null and (
            (ex.status='resolved' and ex.resolved_at is not null) or exists (
              select 1 from ticket_events e where e.ticket_id=k.id and e.actor_type='customer'
                and e.kind='message' and e.created_at<=k.resolved_at
            )
          ))
        ) covered) warehouse
        where k.org_id=o.org_id and k.order_id=o.id and k.category in ('receipt_mismatch','damage_or_loss')
          and k.details->>'package_id'=p.id::text
      ) m
    ) covered
    cross join lateral (
      select detected.quantity_issue and not coalesce(covered.quantity_covered,false) quantity_issue,
        detected.outer_issue and not coalesce(covered.outer_covered,false) outer_issue
    ) receipt_issue
    left join lateral (
      select k.id,k.public_no,k.state,k.created_at,k.details->>'discrepancy_resolution' resolution
      from tickets k where k.id=covered.ticket_id and k.org_id=o.org_id and k.order_id=o.id
        and not (receipt_issue.quantity_issue or receipt_issue.outer_issue)
    ) receipt_case on true
    cross join lateral (
      select case when receipt_issue.quantity_issue then kind.quantity_kind
          when receipt_issue.outer_issue then 'damaged_outer' end pending_kind,
        o.state in ('awaiting_samples','samples_ready','queued','on_hold') and p.id is not null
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
