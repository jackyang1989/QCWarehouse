// SHP-04 / TASK-225. Run *this same test file* with node --import tsx in two
// cold processes: prep from the pinned pre-122 checkout, check from the candidate.
// The orchestrator supplies an empty disposable PG16 database, TEST_DATABASE_URL,
// QCW_PICKUP_UPGRADE_OID, and, for check only, QCW_PICKUP_UPGRADE_SHA256 from prep.
// It owns disposal. Never truncate, roll back a migration, or reload .env here.
import { strict as assert, AssertionError } from "node:assert";
import { execFileSync } from "node:child_process";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { readFileSync, readdirSync } from "node:fs";
import type { Pool } from "pg";
import { channels, client, database, prepareW66 } from "./_helpers/pickup-upgrade-121.mts";

const oldHead = "e0e35aaae9372a3b02437e9e8d997b9c75f7ab42";
const oldDigest = "e6cf767aa43c527404157d7815d8fd60004a23f2f05b4852c268f75a9ebb1d01";
const hash = (s: string | Buffer) => createHash("sha256").update(s).digest("hex");
const git = (...args: string[]) => execFileSync("git",args,{encoding:"utf8",stdio:"pipe"}).trim();
const mode = process.argv[2];
const oid = process.env.QCW_PICKUP_UPGRADE_OID;
const prior = process.env.QCW_PICKUP_UPGRADE_SHA256;
let step = "guard";
let fetchAttempts = 0;

function guard() {
  assert(process.argv.length === 3 && (mode === "prep" || mode === "check"), "Expected prep or check");
  assert(oid && /^[1-9][0-9]{0,9}$/.test(oid), "Expected a disposable database OID");
  assert(mode === "prep" ? !prior : prior && /^[0-9a-f]{64}$/.test(prior), "Missing or misplaced prep digest");
  const target = process.env.TEST_DATABASE_URL;
  assert(target && /^postgres(?:ql)?:\/\/[a-zA-Z0-9_-]+(?::[^/@?#\s]*)?@127\.0\.0\.1:\d+\/qcw_test-pickup-upgrade-[a-f0-9]{16}$/.test(target),
    "Only an explicitly named loopback upgrade database is permitted");
  const url = URL.parse(target);
  assert(url && url.port && url.username && !url.search && !url.hash, "Invalid local PostgreSQL URL");
  const other = process.env.DATABASE_URL;
  assert(!other || (URL.parse(other) && decodeURIComponent(new URL(other).pathname) !== url.pathname),
    "Never use the configured application database");
  const head = git("rev-parse","HEAD");
  assert(mode === "prep" ? head === oldHead : head !== oldHead, "Wrong source checkout");
  assert(!git("status","--porcelain","--untracked-files=normal"), "Use a clean frozen checkout");
  // Dedicated process: supply a strict allowlist to both the app and its CLIs.
  for (const key of Object.keys(process.env)) {
    if (!["PATH","HOME","TMPDIR","LANG","LC_ALL"].includes(key)) delete process.env[key];
  }
  Object.assign(process.env, {
    NODE_ENV:"test", APP_URL:"http://localhost:3000", DATABASE_URL:target, QCW_DEMO:"1",
    STRIPE_LIVE_ENABLED:"0", REPORT_SHARING_ENABLED:"0", AUTH_OTP_PEPPER:randomBytes(32).toString("hex"), TZ:"UTC",
  });
  globalThis.fetch = async () => { fetchAttempts++; throw new Error("Network fetch forbidden in upgrade fixture"); };
  return { url, head };
}

async function identity(pool: Pool, url: URL) {
  const { rows } = await pool.query(`SELECT d.oid::text AS oid,d.datname AS db,current_user AS actor,
    pg_get_userbyid(d.datdba) AS owner,host(inet_server_addr()) AS host,inet_server_port() AS port,
    current_setting('server_version_num')::integer/10000 AS major
    FROM pg_database d WHERE d.datname=current_database()`);
  const r = rows[0];
  assert(rows.length === 1 && r.oid === oid && r.db === url.pathname.slice(1) && r.actor === url.username &&
    r.owner === r.actor && r.host === "127.0.0.1" && r.port === Number(url.port) && r.major === 16,
    "Not the designated local database / owner / OID / PG16");
}

const dir = "packages/db/migrations/";
function catalog() {
  const names = readdirSync(dir).filter(n => /^\d+_.+\.sql$/.test(n)).sort();
  assert.deepEqual(names.slice(119),mode === "prep" ? [] :
    ["122_authorized_pickup_custody.sql","123_pickup_signature_upload_bindings.sql"],"Unexpected migration range");
  const rows = names.map(name => name + "|" + hash(readFileSync(dir + name)));
  assert.equal(hash(rows.slice(0,119).join("\n")), oldDigest,"Unexpected legacy migration catalog");
  return rows;
}
async function applied(pool: Pool, expected: string[]) {
  const { rows } = await pool.query('SELECT name,sha256 FROM qc_migrations ORDER BY name COLLATE "C"');
  assert.deepEqual(rows.map(r => r.name + "|" + r.sha256),expected,"Migration receipts do not match tracked SQL");
}
function run(...args: string[]) {
  const log = execFileSync(process.execPath,args,{stdio:"pipe",timeout:180000});
  return hash(log);
}

// Compare actual rows, including IDs, cents, quote snapshots, timestamps and
// original audit proofs. Never write snapshot data or customer fields to disk.
const preserved = ["warehouse_items","packages","orders","order_lines","order_line_item_links",
  "dispatch_quote_versions","charge_items","receivable_obligations","billing_statements","billing_statement_items",
  "billing_payment_intents","billing_payment_allocations","billing_refunds","billing_disputes","payments","refunds",
  "shipment_items","shipments","outbound_carton_dispatches"];
const lifecycle = ["outbound_pick_pack_jobs","outbound_pick_pack_cartons","dispatch_batches","dispatch_batch_items",
  "disposition_requests","tickets","storage_custody_clocks","storage_billing_segments"];
async function snapshot(pool: Pool, includeLifecycle = true) {
  const tables = includeLifecycle ? [...preserved,...lifecycle] : preserved;
  const selects = tables.map(table => `SELECT '${table}' AS table_name,to_jsonb(t)::text AS datum FROM ${table} t`);
  selects.push(`SELECT 'audit_events',to_jsonb(t)::text FROM audit_events t WHERE action IN
    ('create_cross_order_consolidation_plan','issue_actual_pack_formal_quote','outbound_dispatch_financially_unlocked',
     'outbound_dispatch_relocked','billing_statement_paid','authorize_pickup')`);
  const { rows } = await pool.query(`SELECT encode(sha256(convert_to(
    jsonb_agg(jsonb_build_array(table_name,datum) ORDER BY table_name COLLATE "C",datum COLLATE "C")::text,
    'UTF8')),'hex') AS digest FROM (${selects.join(" UNION ALL ")}) AS facts`);
  return hash(oid + ":" + oldDigest + ":" + rows[0].digest);
}

type Job = { job_id: string; batch_id: string; warehouse_id: string; org_id: string; created_by: string;
  exit_channel: string; batch_state: string; revision: number; quote_id: string; item_id: string; carton_id: string;
  internal_label_code: string; amount_cents: number; paid: boolean };
async function legacyJobs(pool: Pool) {
  const { rows } = await pool.query<Job>(`SELECT j.id job_id,b.id batch_id,j.warehouse_id,j.org_id,j.created_by,j.exit_channel,
      b.state batch_state,b.revision,q.id quote_id,w.id item_id,c.id carton_id,c.internal_label_code,
      p.amount_cents,p.state='succeeded' AS paid
    FROM outbound_pick_pack_jobs j JOIN dispatch_batches b ON b.id=j.dispatch_batch_id AND b.org_id=j.org_id
    JOIN dispatch_quote_versions q ON q.id=j.active_quote_version_id AND q.batch_id=b.id
    JOIN dispatch_batch_items i ON i.batch_id=b.id AND i.released_at IS NULL
    JOIN disposition_requests d ON d.id=i.disposition_id AND d.state='requested' AND d.created_by=j.created_by
    JOIN warehouse_items w ON w.id=i.item_id AND w.org_id=j.org_id AND w.custody_state='stored'
    JOIN outbound_pick_pack_cartons c ON c.job_id=j.id AND c.status='sealed' AND c.item_ids=ARRAY[w.id]
    JOIN billing_statements s ON s.org_id=j.org_id AND EXISTS (SELECT FROM billing_statement_items t
      WHERE t.statement_id=s.id AND t.obligation_id=ANY(j.active_receivable_ids))
    JOIN billing_payment_intents p ON p.statement_id=s.id AND p.org_id=s.org_id AND p.amount_cents=s.total_cents
    WHERE j.status='quoted_pending_payment' AND j.address_snapshot_id=b.address_snapshot_id AND j.address_snapshot_id IS NOT NULL
      AND q.amount_cents>0 AND p.environment='sandbox' AND p.provider='stripe' AND p.provider_data->>'demo'='true'
      AND p.provider_ref='demo_bill_'||p.id::text AND p.amount_cents>0 AND p.currency='USD'
      AND ((b.state='paid' AND s.state='paid' AND s.paid_at IS NOT NULL AND s.applied_payment_intent_id=p.id
        AND p.state='succeeded' AND p.confirmed_by_server AND p.confirmed_at IS NOT NULL
        AND (SELECT sum(a.allocated_cents) FROM billing_payment_allocations a WHERE a.payment_intent_id=p.id)=p.amount_cents
        AND (SELECT count(*) FROM billing_payment_allocations a JOIN receivable_obligations o ON o.id=a.obligation_id
          WHERE a.payment_intent_id=p.id AND a.statement_id=s.id AND o.id=ANY(j.active_receivable_ids)
            AND o.applied_payment_intent_id=p.id AND o.quote_version_id=q.id AND o.dispatch_batch_id=b.id
            AND o.paid_cents=o.amount_cents AND o.refunded_cents=0 AND o.paid_cents=a.allocated_cents AND o.state='paid')
          =cardinality(j.active_receivable_ids))
       OR (b.state='quoted' AND s.state='open' AND p.state='requires_payment' AND NOT p.confirmed_by_server
        AND NOT EXISTS (SELECT FROM billing_payment_allocations WHERE payment_intent_id=p.id)))
    ORDER BY j.id`);
  assert.equal(rows.length,4,"Expected 3 fully allocated jobs and one pending demo checkout");
  assert.deepEqual(rows.filter(r => r.paid).map(r => r.exit_channel).sort(),[...channels].sort(),"Paid channels incomplete");
  assert.equal(rows.find(r => !r.paid)?.exit_channel,channels[0],"Uncertain history must be a real pending checkout");
  assert(new Set(rows.map(r => r.created_by)).size === 1 && new Set(rows.map(r => r.batch_id)).size === 4,
    "Legacy customer or batch identity mismatch");
  return rows;
}

async function preflight(pool: Pool, jobs: Job[]) {
  const tx = await pool.connect();
  try {
    await tx.query("BEGIN READ ONLY");
    const { rows } = await tx.query(readFileSync("scripts/preflight-pickup-upgrade.sql","utf8"));
    const expected = jobs.map(({job_id,batch_id,warehouse_id,batch_state,paid}) => ({
      job_id,batch_id,warehouse_id,batch_state,pending_count:1,handed_count:0,
      risk: paid ? "paid_review_required" : "financial_hold",
    }));
    assert.deepEqual(rows,expected,"Preflight must return exactly the unresolved jobs and classifications");
  } finally {
    try { await tx.query("ROLLBACK"); } finally { tx.release(); }
  }
}

async function noRelease(pool: Pool, upgraded: boolean, tickets: number) {
  const empty = ["refunds","billing_refunds","shipments","shipment_items","outbound_carton_dispatches"];
  if (upgraded) empty.push("outbound_pickup_appointments","outbound_pickup_passes","outbound_pickup_handoffs",
    "outbound_pickup_uploads","outbound_pickup_signatures");
  const { rows } = await pool.query(`SELECT (${empty.map(t => "NOT EXISTS (SELECT FROM " + t + ")").join(" AND ")}
      AND NOT EXISTS (SELECT FROM storage_events WHERE action='handover')
      AND NOT EXISTS (SELECT FROM audit_events WHERE action='authorize_pickup')
      AND NOT EXISTS (SELECT FROM outbox_events WHERE type ILIKE '%refund%')) AS safe,
    (SELECT count(*)::int FROM tickets WHERE category='payment_refund') AS tickets,
    (SELECT count(*)::int FROM audit_events WHERE action='cancel_remaining_pickup') AS cancellations`);
  assert.deepEqual(rows,[{safe:true,tickets,cancellations:tickets}],"Implicit release, authorization, refund or unreviewed ticket");
}

type Review = { job:{id:string; dispatch_batch_id:string}; pickup: unknown;
  legacy_pickup: { status:string; batch_state:string; batch_revision:number; item_ids:string[] } };
type Problem = { error: { code: string } };
type Receipt = { batch_id:string; revision:number; state:string; refund_ticket_no:string };
async function exercise(db: Awaited<ReturnType<typeof database>>, jobs: Job[], before: string) {
  const { pool } = db;
  const financial = await snapshot(pool,false);
  const original = await client(db,jobs[0]!.created_by,"customer");
  const other = (await pool.query(`SELECT user_id FROM customer_receiving_profiles
    WHERE receiving_code='QCW56084' AND org_id<>$1`,[jobs[0]!.org_id])).rows;
  const staff = (await pool.query("SELECT id FROM users WHERE display_name='W66 Upgrade warehouse_admin'")).rows;
  assert(other.length === 1 && staff.length === 1,"Missing isolated fixture users");
  const stranger = await client(db,other[0].user_id,"customer");
  const warehouse = await client(db,staff[0].id,"staff");
  const list = "/me/outbound-shipments?tab=pickup&page=1";
  const { items } = await original<{items:Review[]}>(list);
  assert.equal(items.length,4,"Owner cannot review all legacy pickups");
  assert.deepEqual((await stranger<{items:Review[]}>(list)).items,[],"Legacy list leaked across organizations");
  const reviews = [];
  for (const j of jobs) {
    const row = items.find(i => i.job.id === j.job_id);
    assert(row && row.job.dispatch_batch_id === j.batch_id && row.pickup === null,"Legacy order became a pickup pass");
    assert.deepEqual(row.legacy_pickup,{ status:"review_required",batch_state:j.batch_state,
      batch_revision:j.revision,item_ids:[j.item_id] },"Legacy review facts differ from the actual order");
    const path = "/dispatch-batches/" + j.batch_id;
    const body = { revision:row.legacy_pickup.batch_revision,remove_item_ids:row.legacy_pickup.item_ids,
      reason:"Cancel uncollected legacy items; reconcile original payment manually" };
    const amend = path + "/amend";
    assert.equal((await stranger<Problem>(path,undefined,404)).error.code,"NOT_FOUND","Foreign batch disclosure");
    assert.equal((await stranger<Problem>(amend,body,404)).error.code,"NOT_FOUND","Foreign cancellation accepted");
    assert.equal((await original<Problem>(amend,{...body,revision:body.revision+1},409)).error.code,
      "VERSION_CONFLICT","Incorrect legacy revision accepted");
    if (!j.paid) {
      assert.equal((await original<Problem>(amend,body,409)).error.code,
        "DISPATCH_PAYMENT_IN_PROGRESS_OR_PAID","Uncertain checkout did not remain locked");
      continue;
    }
    const handover = await warehouse<Problem>(`/staff/packing/jobs/${j.job_id}/cartons/${j.carton_id}/handover`,
      {scanned_carton_code:j.internal_label_code,evidence_ids:[randomUUID()]},409);
    assert.equal(handover.error.code,"OUTBOUND_RELEASE_BLOCKED","Unapproved legacy pickup escaped custody review");
    reviews.push({j,amend,body});
  }
  await noRelease(pool,true,0);
  assert.equal(await snapshot(pool),before,"Read or rejected action rewrote legacy facts");
  await preflight(pool,jobs);
  step = "customer-review";
  for (const [index,{j,amend,body}] of reviews.entries()) {
    const key = randomUUID();
    const receipt = await original<Receipt>(amend,body,200,"POST",key);
    assert(receipt.batch_id === j.batch_id && receipt.state === "cancelled" && receipt.revision === j.revision+1 &&
      /^PAY-[A-Z0-9]+$/.test(receipt.refund_ticket_no),"Cancellation did not return a review-only finance ticket");
    assert.deepEqual(await original<Receipt>(amend,body,200,"POST",key),receipt,"Retry produced a different receipt");
    const proof = await pool.query(`SELECT 1 FROM tickets t
      JOIN audit_events e ON e.action='cancel_remaining_pickup' AND e.actor_type='customer'
        AND e.actor_id=$1 AND e.entity_id=$2 AND e.after->>'refund_ticket_no'=t.public_no
        AND e.after @> t.details AND e.after->>'next_state'='cancelled'
      JOIN outbound_pick_pack_jobs j ON j.id=$2 AND j.org_id=t.org_id AND j.status='cancelled'
      JOIN dispatch_batches b ON b.id=j.dispatch_batch_id AND b.state='cancelled' AND b.revision=$3
      JOIN dispatch_batch_items i ON i.batch_id=b.id AND i.item_id=$4 AND i.released_at IS NOT NULL
      JOIN disposition_requests d ON d.id=i.disposition_id AND d.state='cancelled'
      JOIN outbound_pick_pack_cartons c ON c.id=$5 AND c.job_id=j.id AND c.status='voided'
      WHERE t.public_no=$6 AND t.category='payment_refund' AND t.state='open' AND t.org_id=$7 AND b.id=$8
        AND t.details->>'batch_id'=b.id::text AND t.details->>'job_id'=j.id::text
        AND t.details->>'quote_id'=$9 AND t.details->'legacy'='true'::jsonb
        AND t.details->'removed_item_ids'=to_jsonb(ARRAY[i.item_id]) AND t.details->'handed_shipment_ids'='[]'::jsonb
        AND t.details->>'reason'=$10 AND t.details->>'kind'='pickup_cancellation_review'
        AND t.details->'allocations'=(SELECT jsonb_agg(to_jsonb(a) ORDER BY a.obligation_id) FROM (
          SELECT x.id AS allocation_id,x.obligation_id,x.payment_intent_id,x.statement_id,x.allocated_cents,
            x.currency,x.merchant_instance_id,x.legal_entity_id FROM billing_payment_allocations x
          JOIN receivable_obligations o ON o.id=x.obligation_id WHERE o.dispatch_batch_id=b.id
        ) a)`,[j.created_by,j.job_id,receipt.revision,j.item_id,j.carton_id,receipt.refund_ticket_no,j.org_id,
          j.batch_id,j.quote_id,body.reason]);
    assert.equal(proof.rowCount,1,"Finance review did not bind exact original allocations, actor, items and quote");
    await noRelease(pool,true,index+1);
    assert.equal(await snapshot(pool,false),financial,"Cancellation changed settled money, quote, custody or shipment");
  }
  const pending = jobs.filter(j => !j.paid);
  await preflight(pool,pending);
  const remaining = (await original<{items:Review[]}>(list)).items;
  assert.equal(remaining.length,1,"Expected only unresolved checkout in customer review");
  assert.equal(remaining[0]!.job.id,pending[0]!.job_id,"Unresolved checkout was lost");
  return financial;
}

async function main() {
  const {url,head} = guard();
  const tracked = catalog();
  const db = await database();
  const { pool } = db;
  try {
    step = "identity";
    await identity(pool,url);
    if (mode === "prep") {
      assert(!(await pool.query(`SELECT FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
        WHERE n.nspname NOT IN ('pg_catalog','information_schema') AND n.nspname NOT LIKE 'pg_%' LIMIT 1`)).rowCount,
        "Refuse to seed a non-empty database");
      step = "legacy-migrate";
      const migrationLog = run("scripts/migrate.mjs");
      await identity(pool,url);
      await applied(pool,tracked);
      step = "legacy-demo";
      const demoLog = run("--import","tsx","scripts/demo.ts");
      step = "legacy-fixtures";
      await prepareW66(db);
      await identity(pool,url);
      const jobs = await legacyJobs(pool);
      await noRelease(pool,false,0);
      assert.equal(fetchAttempts,0,"Network fetch attempted");
      return {mode,head,oid,migrations:tracked.length,catalog:oldDigest,migrationLog,demoLog,
        sha256:await snapshot(pool),paid:jobs.filter(j => j.paid).length,held:1,channels};
    }
    step = "legacy-same-database";
    await applied(pool,tracked.slice(0,119));
    const before = await snapshot(pool);
    assert.equal(before,prior,"This is not the original legacy receipt/custody snapshot");
    const jobs = await legacyJobs(pool);
    await noRelease(pool,false,0);
    step = "legacy-read-only-preflight";
    await preflight(pool,jobs);
    step = "candidate-migrate";
    const migrationLog = run("scripts/migrate.mjs");
    await identity(pool,url);
    await applied(pool,tracked);
    assert.equal(await snapshot(pool),before,"Migration changed original payments or physical facts");
    await noRelease(pool,true,0);
    step = "candidate-read-only-preflight";
    await preflight(pool,jobs);
    step = "candidate-refusals";
    const preservedSha256 = await exercise(db,jobs,before);
    await identity(pool,url);
    await applied(pool,tracked);
    assert.equal(fetchAttempts,0,"Network fetch attempted");
    return {mode,head,oid,migrations:tracked.length,catalog:hash(tracked.join("\n")),migrationLog,sha256:before,
      preservedSha256,paidReviews:3,isolatedForeignJobs:4,blockedHandovers:3,financeTickets:3,
      shipments:0,refunds:0,unresolvedFinancialHolds:1};
  } finally {
    await pool.end();
  }
}

try {
  console.log(JSON.stringify(await main()));
} catch (error) {
  // No raw SQL, child stderr, cookies, URLs, request data or DB record dumps.
  const code = error instanceof Error && "code" in error ? String(error.code) : "";
  const diagnostic = error instanceof AssertionError && !error.generatedMessage ? error.message.split("\n")[0] : undefined;
  const line = error instanceof Error ? error.stack?.match(/pickup-upgrade-[\d-]+\.mts:\d+:\d+/)?.[0] : undefined;
  console.error(JSON.stringify({step,code:/^[A-Z0-9_]+$/.test(code) ? code : "FAILED",diagnostic,line}));
  process.exitCode = 1;
}
