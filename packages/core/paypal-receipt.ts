import type { DB } from "../db";
import { guard, lock } from "./common";

export function paypalReference(value: string) {
  const raw = value.trim();
  guard(/^[!-~]{3,128}$/.test(raw), "INVALID_TRANSACTION_ID", "Use the original PayPal transaction ID.", 422);
  return raw.toUpperCase();
}

// The same receipt can be presented by customers in different organizations.
// Serialize on the provider reference, not the payer or the statement. Read
// after acquiring the lock so a competing committed claim is visible.
export async function reservePaypalReference(db: DB, source: "primary" | "secondary", id: string, reference: string) {
  const tx = paypalReference(reference);
  await lock(db, "paypal_manual:transaction:" + tx);
  const claims = await db.query<{ source: string; id: string; environment: string | null; payee: string | null }>(`
    WITH claims AS (
      SELECT 'primary' AS source, p.id, p.environment, p.merchant_instance_id::text AS recipient
        FROM payments p WHERE p.provider='paypal_manual'
          AND (($1='primary' AND p.id=$2) OR upper(btrim(p.external_transaction_id))=$3)
      UNION ALL
      SELECT 'secondary', p.id, p.environment, coalesce(p.provider_data->>'paypal_merchant_id',p.merchant_instance_id::text)
        FROM billing_payment_intents p WHERE p.provider='paypal_manual'
          AND (($1='secondary' AND p.id=$2) OR upper(btrim(p.external_transaction_id))=$3)
    )
    SELECT c.source,c.id,m.environment,nullif(upper(btrim(m.external_account_id)),'') AS payee
      FROM claims c LEFT JOIN merchant_instances m ON m.id::text=c.recipient
        AND m.provider='paypal_manual' AND m.environment=c.environment`, [source,id,tx]);
  const mine = claims.rows.find(r => r.source === source && r.id === id.toLowerCase());
  guard(mine, "NOT_FOUND", "PayPal payment not found.", 404);
  for (const other of claims.rows) {
    if (other === mine) continue;
    // Primary payments retain the original 010 uniqueness constraint. Only
    // positive proof of distinct accounts/environments separates other claims.
    const separate = mine.payee && other.payee &&
      (mine.environment !== other.environment || mine.payee !== other.payee);
    guard(separate && !(source === "primary" && other.source === "primary"),
      "DUPLICATE_EXTERNAL_TRANSACTION", "This PayPal reference is already in use. Review the original receipt.", 409);
  }
  return tx;
}
