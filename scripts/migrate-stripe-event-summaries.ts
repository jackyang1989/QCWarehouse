// TASK-207A/233: controlled forward migration after 097, outside ordinary
// startup/worker paths. Default is a counts-only preview. Apply only after an
// approved backup/restore drill and review of the exact target and preview.
// Example for a disposable database: --apply --database=qcw_test-funds --approval=QC-AUD-006-test
import { pool, transaction } from "../packages/db";
import { audit, lock } from "../packages/core/common";
import { decryptSecret, encryptSecret } from "../packages/core/crypto";
import { stripeEventSummary } from "../packages/core/payments";

const selector = "provider='stripe' AND payload->>'summary_version' IS DISTINCT FROM '1'";
async function main() {
  if (!process.env.DATABASE_URL) throw new Error("An explicit database is required.");
  const args = process.argv.slice(2);
  const apply = args.includes("--apply");
  const option = (name: string) => args.find((arg) => arg.startsWith("--" + name + "="))?.slice(name.length + 3);
  const approval = option("approval");
  if (args.some((a) => !/^(--apply|--database=.+|--approval=.+)$/.test(a))) throw new Error("Unknown option.");
  const result = await transaction(async (db) => {
    if (apply) await lock(db, "stripe_event_summary_migration");
    const scope = (await db.query(
      `SELECT current_database() AS target, count(*) FILTER (WHERE NOT legal_hold)::int AS eligible,
        count(*) FILTER (WHERE legal_hold)::int AS frozen FROM payment_events WHERE ${selector}`)).rows[0];
    if (!apply) return { ...scope, preview: true };
    if (scope.target !== option("database") || !approval || !/^[a-zA-Z0-9_-]{6,96}$/.test(approval)) {
      throw new Error("An exact database name and a recorded approval reference are required.");
    }
    const rows = (await db.query(
      `SELECT id,event_id,payload,encrypted_raw_payload,
              coalesce(raw_payload_expires_at,received_at+interval '30 days') AS expires,
              coalesce(raw_payload_expires_at,received_at+interval '30 days') > clock_timestamp() AS active
       FROM payment_events WHERE ${selector} AND NOT legal_hold ORDER BY id LIMIT 250 FOR UPDATE`)).rows;
    for (const event of rows) {
      let sealed = event.encrypted_raw_payload;
      let evidence = "preserved_ciphertext";
      if (sealed) {
        // Verify readability and identity before replacing the redundant JSON.
        const body = JSON.parse(decryptSecret(sealed));
        if (body.id !== event.event_id || body.id !== event.payload.id) throw new Error("Evidence mismatch.");
      } else if (event.active) {
        // This is normalized JSON, not an original signed byte stream.
        sealed = encryptSecret(JSON.stringify(event.payload));
        evidence = "sealed_legacy_json";
      } else {
        evidence = "expired_no_recreation";
      }
      await db.query(
        `UPDATE payment_events SET payload=$2, encrypted_raw_payload=$3,
           raw_payload_expires_at=coalesce(raw_payload_expires_at,$4) WHERE id=$1 AND NOT legal_hold`,
        [event.id, stripeEventSummary(event.payload), sealed, event.expires]);
      await audit(db,null,"stripe_event_summary_migrated","payment_events",event.id,{ approval,evidence });
    }
    return { ...scope, preview: false, migrated: rows.length, remaining: scope.eligible - rows.length };
  });
  console.log(JSON.stringify(result));
}
main().catch(() => {
  // Never expose provider bodies, signing material, connection strings or SQL parameters.
  console.error("Stripe summary migration stopped. Verify the target, approval, evidence, key and migration version.");
  process.exitCode = 1;
}).finally(() => pool.end());
