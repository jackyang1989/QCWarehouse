import type { DB } from "../db";

/** Shared SQL fragment checking whether a legacy charge_item links to ANY test order. */
const LEGACY_CHARGE_HAS_TEST_ORDER_SQL = `(
  EXISTS (SELECT 1 FROM inspection_quotes iq JOIN orders o ON o.id = iq.order_id WHERE iq.id = ci.inspection_quote_id AND o.is_test = true)
  OR EXISTS (SELECT 1 FROM charge_allocations ca JOIN orders o ON o.id = ca.order_id WHERE ca.charge_id = ci.id AND o.is_test = true)
  OR EXISTS (
    SELECT 1 FROM dispatch_quote_versions dqv
    JOIN dispatch_batch_items dbi ON dbi.batch_id = dqv.batch_id
    JOIN order_line_item_links l ON l.item_id = dbi.item_id
    JOIN order_lines ol ON ol.id = l.order_line_id
    JOIN orders o ON o.id = ol.order_id
    WHERE dqv.id = ci.dispatch_quote_id AND o.is_test = true
  )
  OR EXISTS (
    SELECT 1 FROM storage_quotes sqv
    JOIN disposition_requests dr ON dr.id = sqv.disposition_id
    JOIN order_line_item_links l ON l.item_id = dr.item_id
    JOIN order_lines ol ON ol.id = l.order_line_id
    JOIN orders o ON o.id = ol.order_id
    WHERE sqv.id = ci.storage_quote_id AND o.is_test = true
  )
)`;

export function financePeriodBounds(from?: string, to?: string) {
  const start = from ? `${from}T00:00:00.000Z` : null;
  const end = to ? new Date(Date.parse(`${to}T00:00:00.000Z`) + 86_400_000).toISOString() : null;
  return [start, end] as const;
}

// $1: include test, $2: organization, $3: inclusive UTC start, $4: exclusive UTC end.
export const FINANCE_PERIOD_CTES = `
  eligible_charges AS (
    SELECT ci.id, ci.inspection_quote_id, ci.amount_cents
    FROM charge_items ci
    WHERE ($1::boolean OR NOT ${LEGACY_CHARGE_HAS_TEST_ORDER_SQL})
      AND ($2::uuid IS NULL OR ci.org_id = $2)
  ),
  obligations AS (
    SELECT ro.*,
      CASE WHEN pg_input_is_valid(ro.free_authorization->>'authorized_at', 'timestamp with time zone')
        THEN (ro.free_authorization->>'authorized_at')::timestamptz END AS waived_at
    FROM receivable_obligations ro
    LEFT JOIN orders o ON o.id = ro.order_id
    WHERE ($1::boolean OR NOT coalesce(o.is_test, false)) AND ($2::uuid IS NULL OR ro.org_id = $2)
  ),
  secondary_intents AS (
    SELECT p.*,
      CASE WHEN p.provider = 'paypal_manual' THEN
        CASE WHEN pg_input_is_valid(p.provider_data->>'verified_received_at', 'timestamp with time zone')
          THEN (p.provider_data->>'verified_received_at')::timestamptz END
      ELSE p.confirmed_at END AS received_at
    FROM billing_payment_intents p
    WHERE p.confirmed_by_server AND p.state IN ('succeeded', 'partially_refunded', 'refunded')
      AND ($2::uuid IS NULL OR p.org_id = $2)
      AND ($1::boolean OR NOT EXISTS (
        SELECT 1 FROM billing_statement_items si
        JOIN receivable_obligations ob ON ob.id = si.obligation_id
        JOIN orders o ON o.id = ob.order_id
        WHERE si.statement_id = p.statement_id AND o.is_test
      ))
  ),
  legacy_events AS (
    SELECT 'receipt' AS kind, c.id AS charge_id, p.funds_received_at AS event_at, upper(p.currency) AS currency,
      coalesce(p.received_amount_cents, p.amount_cents)::bigint AS cents,
      CASE
        WHEN s.fee_minor IS NOT NULL AND upper(s.currency) = upper(p.currency) THEN s.fee_minor::bigint
        WHEN s.fee_minor IS NOT NULL AND s.exchange_rate > 0 THEN round(s.fee_minor / s.exchange_rate)::bigint
        WHEN p.provider = 'paypal_manual' AND p.verified_at IS NOT NULL THEN p.fee_amount_cents::bigint
        WHEN p.provider = 'demo' THEN 0::bigint
      END AS fee_cents
    FROM payments p JOIN eligible_charges c ON c.id = p.charge_item_id
    LEFT JOIN LATERAL (
      SELECT ps.fee_minor, ps.currency, ps.exchange_rate FROM payment_settlements ps
      WHERE ps.payment_id = p.id ORDER BY ps.settled_at DESC NULLS LAST, ps.provider_transaction_id LIMIT 1
    ) s ON true
    WHERE p.state IN ('succeeded', 'partially_refunded', 'refunded')
    UNION ALL
    SELECT 'refund', c.id, r.succeeded_at, upper(p.currency), r.amount_cents, NULL
    FROM refunds r JOIN payments p ON p.id = r.payment_id
    JOIN eligible_charges c ON c.id = p.charge_item_id
    WHERE r.state = 'succeeded'
  ),
  secondary_refunds AS (
    SELECT r.* FROM billing_refunds r JOIN secondary_intents p ON p.id = r.payment_intent_id
    WHERE r.state = 'succeeded'
  ),
  secondary_legs AS (
    SELECT 'receipt' AS kind, a.obligation_id, p.received_at AS event_at, a.allocated_cents AS cents
    FROM billing_payment_allocations a JOIN secondary_intents p ON p.id = a.payment_intent_id
    UNION ALL
    SELECT 'refund', a.obligation_id, r.succeeded_at, a.allocated_cents
    FROM billing_refund_allocations a JOIN secondary_refunds r ON r.id = a.refund_id
  ),
  residuals AS (
    -- Old obligation totals without an allocation retain their lifetime amounts, with no invented event date.
    SELECT ob.id AS obligation_id, coalesce(pa.allocated, 0) AS allocated,
      coalesce(pa.dated, 0) AS dated,
      coalesce(pa.posted_before_end, 0) AS posted_before_end,
      greatest(0, ob.paid_cents - coalesce(pa.allocated, 0)) AS undated_paid,
      greatest(0, ob.refunded_cents - coalesce(rf.allocated, 0)) AS undated_refunds
    FROM obligations ob
    LEFT JOIN LATERAL (
      SELECT sum(a.allocated_cents) AS allocated,
        sum(a.allocated_cents) FILTER (WHERE p.received_at IS NOT NULL) AS dated,
        sum(a.allocated_cents) FILTER (WHERE p.received_at < $4::timestamptz) AS posted_before_end
      FROM billing_payment_allocations a
      LEFT JOIN secondary_intents p ON p.id = a.payment_intent_id
      WHERE a.obligation_id = ob.id
    ) pa ON true
    LEFT JOIN LATERAL (
      SELECT sum(a.allocated_cents) AS allocated
      FROM billing_refund_allocations a JOIN billing_refunds r ON r.id = a.refund_id AND r.state = 'succeeded'
      WHERE a.obligation_id = ob.id
    ) rf ON true
  ),
  historical_legs AS (
    SELECT 'legacy_receipt' AS kind, obligation_id, NULL::timestamptz AS event_at, undated_paid AS cents
    FROM residuals WHERE undated_paid > 0
    UNION ALL
    SELECT 'refund', obligation_id, NULL, undated_refunds FROM residuals WHERE undated_refunds > 0
  ),
  cash_events AS (
    SELECT kind, event_at, currency, cents, fee_cents FROM legacy_events
    UNION ALL
    SELECT 'receipt', p.received_at, upper(p.currency), coalesce(p.received_amount_cents, p.amount_cents), NULL
    FROM secondary_intents p
    UNION ALL
    SELECT 'refund', r.succeeded_at, upper(r.currency), r.amount_cents, NULL FROM secondary_refunds r
    UNION ALL
    SELECT h.kind, h.event_at, upper(ob.currency), h.cents, NULL
    FROM historical_legs h JOIN obligations ob ON ob.id = h.obligation_id
    UNION ALL
    SELECT 'waiver', ob.waived_at, upper(ob.currency), ob.waived_cents, NULL
    FROM obligations ob WHERE ob.waived_cents > 0
  )`;

export function inFinancePeriod(timestamp: string) {
  return `($3::timestamptz IS NULL OR ${timestamp} >= $3)
      AND ($4::timestamptz IS NULL OR ${timestamp} < $4)`;
}

export async function getPeriodFinanceFacts(db: DB, args: readonly [boolean, string | null, string | null, string | null]) {
  const { rows: [facts] } = await db.query<{
    cash: Array<{ kind: string; currency: string; cents: number; fees: number; unknown_fees: number }>;
    purposes: Array<{ purpose: string; currency: string; cents: number }>;
    balances: Array<{ currency: string; cents: number; unknown_count: number }>;
    undated_cash: number;
    cutoff: Date;
  }>(
    `WITH ${FINANCE_PERIOD_CTES},
    cash_summary AS (
      SELECT kind, currency, sum(cents) AS cents, coalesce(sum(fee_cents), 0) AS fees,
        count(*) FILTER (WHERE kind = 'receipt' AND fee_cents IS NULL) AS unknown_fees
      FROM cash_events WHERE ${inFinancePeriod("event_at")} GROUP BY kind, currency
    ),
    purpose_summary AS (
      SELECT ob.purpose, ob.currency, sum(l.cents) AS cents
      FROM (
        SELECT * FROM secondary_legs WHERE kind = 'receipt'
        UNION ALL SELECT * FROM historical_legs WHERE kind = 'legacy_receipt'
      ) l JOIN obligations ob ON ob.id = l.obligation_id
      WHERE ${inFinancePeriod("l.event_at")}
      GROUP BY ob.purpose, ob.currency
    ),
    close_of_period AS (
      SELECT coalesce($4::timestamptz, now()) AS cutoff
    ),
    obligations_at_end AS (
      SELECT ob.currency,
        CASE WHEN ($4::timestamptz IS NOT NULL AND (
                ob.paid_cents <> r.dated OR ob.waived_cents > 0 AND ob.waived_at IS NULL
                OR ob.state IN ('cancelled', 'superseded') AND ob.voided_at IS NULL
              )) THEN NULL
          ELSE greatest(0, ob.amount_cents
            - CASE WHEN $4::timestamptz IS NULL THEN ob.paid_cents ELSE r.posted_before_end END
            - CASE WHEN $4::timestamptz IS NULL OR ob.waived_at < e.cutoff THEN ob.waived_cents ELSE 0 END)
        END AS balance
      FROM obligations ob JOIN residuals r ON r.obligation_id = ob.id CROSS JOIN close_of_period e
      WHERE ob.created_at < e.cutoff AND (ob.voided_at IS NULL OR ob.voided_at >= e.cutoff)
        AND ob.state <> 'estimated'
        AND ($4::timestamptz IS NOT NULL OR ob.state NOT IN ('cancelled', 'superseded'))

    ),
    balance_summary AS (
      SELECT currency, coalesce(sum(balance), 0) AS cents, count(*) FILTER (WHERE balance IS NULL) AS unknown_count
      FROM obligations_at_end GROUP BY currency
    )
    SELECT
      (SELECT coalesce(jsonb_agg(s), '[]') FROM cash_summary s) AS cash,
      (SELECT coalesce(jsonb_agg(s), '[]') FROM purpose_summary s) AS purposes,
      (SELECT coalesce(jsonb_agg(s), '[]') FROM balance_summary s) AS balances,
      (SELECT count(*)::int FROM cash_events WHERE event_at IS NULL) AS undated_cash,
      cutoff
    FROM close_of_period`, [...args],
  );
  return facts!;
}
