import type { DB } from "../db";
import { guard, paypalCanceledReceiptAwaitingReview } from "./common";

export const manualQuotePredecessorCode = "MANUAL_QUOTE_PREVIOUS_ORDER_UNRESOLVED";

// Lock only the parent in this statement. A joined lock on both tables does
// not establish parent-first order. Callers re-read the bound quote for update
// in a separate statement, including the original selector and these identities.
export async function lockManualQuoteParent(
  db: DB,
  selector: {quoteId: string} | {tokenHash: string},
  missing = "Record not found.",
) {
  const byToken = "tokenHash" in selector;
  const {rows: [parent]} = await db.query<{inquiry_id: string; ticket_id: string; quote_id: string}>(
    `select ir.id as inquiry_id, ir.ticket_id, q.id as quote_id
       from inquiry_requests ir
       join structured_manual_quotes q on q.inquiry_id = ir.id and q.ticket_id = ir.ticket_id
      where ${byToken ? "q.access_token_hash" : "q.id"} = $1
      for update of ir`,
    [byToken ? selector.tokenHash : selector.quoteId],
  );
  guard(parent, "NOT_FOUND", missing, 404);
  return parent;
}

// Replacement is not cancellation. Preserve the old order, its provider evidence
// and its original charge. Only a confirmed unpaid cancellation releases the
// inquiry for a replacement. Do not infer this from inquiry.status or expiry.
export async function requireClearedManualQuotePredecessor(db: DB, inquiryId: string) {
  const { rows: [result] } = await db.query<{blocked: boolean}>(
    `select exists (
       select 1
         from structured_manual_quote_claims claim
         left join orders o on o.id=claim.converted_order_id and o.org_id=claim.org_id
         left join charge_items original
           on original.id=claim.initial_charge_item_id and original.org_id=claim.org_id
        where claim.inquiry_id=$1
          and (
            (claim.payment_status='cancelled' and claim.paid_at is null
              and o.state='cancelled' and o.paid_at is null
              and original.voided_at is not null and original.applied_payment_id is null) is not true
            or exists (
              select 1
                from charge_items c
                left join inspection_quotes i on i.id=c.inspection_quote_id
               where c.org_id=claim.org_id
                 and (c.id=claim.initial_charge_item_id or i.order_id=claim.converted_order_id)
                 and (c.applied_payment_id is not null or exists (
                   select 1 from payments p
                    where p.charge_item_id=c.id and (
                      p.state not in ('failed','canceled') or ${paypalCanceledReceiptAwaitingReview}
                    )
                 ))
            )
          )
     ) as blocked`,
    [inquiryId],
  );
  guard(result?.blocked === false, manualQuotePredecessorCode,
    "Settle or cancel the earlier order and verify that it has no pending payment before replacing this quote.", 409);
}
