import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import type { Pool } from "pg";

async function isolated(db:Pool) {
  assert.equal(process.env.NODE_ENV,"test");
  assert.match((await db.query("SELECT current_database() AS db")).rows[0].db,/^qcw_test(?:-[a-z0-9-]+)?$/);
}

// Only for the pre-upgrade import scenarios. Derive both historical schedules
// from actual immutable SoD publications in this disposable test database.
// Do not alter a publication, skip a trigger or write any storage fee.
export async function historicalWaitingVersions(db:Pool) {
  await isolated(db);
  const rows=await db.query(`INSERT INTO storage_policy_versions (
    policy_code,version_no,semantic_version,status,timezone,ordinary_free_days,bulk_free_days,
    waiting_default_days,statement_cycle_days,rate_schedule,reminder_schedule,config_hash,
    simulation_summary,created_by,submitted_by,submitted_at,published_by,published_at,superseded_at,created_at)
    SELECT policy_code,version_no+100,'TEST-HISTORY-'||waiting_default_days,'superseded',timezone,ordinary_free_days,bulk_free_days,
      waiting_default_days,statement_cycle_days,rate_schedule,reminder_schedule,config_hash,simulation_summary,
      created_by,submitted_by,now()-interval '45 days',published_by,
      now() - CASE waiting_default_days WHEN 30 THEN interval '40 days' ELSE interval '25 days' END,
      now() - CASE waiting_default_days WHEN 30 THEN interval '25 days' ELSE interval '1 day' END,now()-interval '46 days'
    FROM storage_policy_versions WHERE policy_code='ORDINARY-DEFAULT' AND status IN ('published','superseded')
      AND published_by<>created_by AND published_by<>submitted_by AND submitted_at<=published_at`);
  assert.equal(rows.rowCount,2);
}

// Synthetic previously accepted agreement. The customer-facing checkbox for
// post-report storage alone cannot produce a pre-report waiting authorization.
export async function waitingOrder(db:Pool, args:{
  orderId:string; orgId:string; userId:string; publicNo:string; state:string; price:number;
  historyDays?:15|30; acceptance?:"post_only"|"today_for_old"|"wrong_version";
}) {
  await isolated(db);
  const p=(await db.query(`SELECT * FROM storage_policy_versions WHERE policy_code='ORDINARY-DEFAULT'
    AND CASE WHEN $1::int IS NULL THEN status='published' ELSE semantic_version='TEST-HISTORY-'||$1::int END`,
    [args.historyDays??null])).rows[0];
  assert(p && p.published_at && p.published_by!==p.created_by);
  const storage={
    policy_version_id:p.id,policy_version:p.semantic_version,timezone:p.timezone,
    free_days:p.ordinary_free_days,bulk_free_days:p.bulk_free_days,waiting_default_days:p.waiting_default_days,
    rate_schedule:p.rate_schedule,reminder_schedule:p.reminder_schedule,statement_cycle_days:p.statement_cycle_days,
  };
  const at=(await db.query(`SELECT (now()-make_interval(days=>$1))::text AS t`,
    [args.historyDays && args.acceptance!=="today_for_old" ? args.historyDays+2 : 0])).rows[0].t;
  const termsId=randomUUID();
  const disclosure="Synthetic independent customer-caused waiting terms before report: "+JSON.stringify(storage);
  await db.query(`INSERT INTO terms_versions (id,kind,version,effective_at,content_md,content_hash)
    VALUES ($1,'terms',$2,$3::timestamptz-interval '1 minute',$4,$5)`,
    [termsId,"TestWaiting-"+termsId,at,disclosure,createHash("sha256").update(disclosure).digest("hex")]);
  const acknowledgements={
    terms_accepted:true,storage_policy_accepted:true,
    ...(args.acceptance==="post_only"?{}:{waiting_policy_version_id:args.acceptance==="wrong_version"?randomUUID():p.id}),
  };
  await db.query(`INSERT INTO orders (id,org_id,created_by,public_no,state,revision,price_cents,currency,paid_at,created_at,commercial_snapshot)
    VALUES ($1,$2,$3,$4,$5,1,$6,'USD',$7,$7,$8)`,[args.orderId,args.orgId,args.userId,args.publicNo,args.state,args.price,at,{
      terms_version_id:termsId,terms_version_ids:[termsId],acknowledgements,storage_policy_snapshot:storage,
      report_locale_set:["en-US"],primary_report_locale:"en-US",
    }]);
  await db.query(`INSERT INTO consents(id,order_id,user_id,terms_version_ids,acknowledgements,created_at)
    VALUES ($1,$2,$3,$4,$5,$6)`,[randomUUID(),args.orderId,args.userId,[termsId],acknowledgements,at]);
  return {at,storage};
}
