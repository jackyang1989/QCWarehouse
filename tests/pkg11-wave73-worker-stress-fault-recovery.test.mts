import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { after, before, test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { resetTestPublicSchema } from "./_helpers/reset-public-schema";

const target = process.env.TEST_DATABASE_URL;
assert(target, "Set TEST_DATABASE_URL to an isolated qcw_test database.");
const targetUrl = URL.parse(target);
assert(targetUrl && ["postgres:", "postgresql:"].includes(targetUrl.protocol), "Expected a PostgreSQL test URL.");
const databaseName = decodeURIComponent(targetUrl.pathname.slice(1));
assert(/^qcw_test(?:-[a-z0-9-]+)?$/.test(databaseName), "Use a dedicated qcw_test database.");
const appDatabase = process.env.DATABASE_URL ? URL.parse(process.env.DATABASE_URL) : null;
assert.notEqual(
  databaseName,
  appDatabase && decodeURIComponent(appDatabase.pathname.slice(1)),
  "The test database must be separate from the application database.",
);

process.env.DATABASE_URL = target;
process.env.QCW_DEMO = "1";
process.env.NODE_ENV = "test";

const { pool } = await import("../packages/db");
const { appOrigin } = await import("../packages/core/auth");
const { handle } = await import("../packages/core/http");
const { localizeErrorCode } = await import("../packages/core/i18n/messages");
const { QUEUE_EXECUTION_POOLS } = await import("../packages/core/queue-contract");
const { classifyOutboxWorkerErrorCode, trackingTick, workOnce, workPoolOnce } = await import("../packages/core/worker");
const {
  claimNextOutboxJobForPool,
  completeOutboxJobFenced,
  failOutboxJobFenced,
  recordWorkerHeartbeat,
  renewOutboxLease,
  runScheduledJobCheckpoints,
} = await import("../packages/core/worker-runtime");

function sha256(v: string) {
  return createHash("sha256").update(v).digest("hex");
}

const origin = appOrigin();

class Client {
  jar = new Map<string, string>();

  async fetch(reqPath: string, body?: unknown, method = body === undefined ? "GET" : "POST", expected = 200, key = randomUUID()) {
    const csrf = this.jar.get("qcw_csrf");
    const req = new Request(`${origin}/api/v1${reqPath}`, {
      method,
      headers: {
        ...(body !== undefined ? { "content-type": "application/json" } : {}),
        ...(this.jar.size ? { cookie: [...this.jar].map(([k, v]) => `${k}=${v}`).join("; ") } : {}),
        ...(method !== "GET" && csrf ? { "x-csrf-token": csrf } : {}),
        ...(method !== "GET" ? { "idempotency-key": key } : {}),
        origin,
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const res = await handle(req, reqPath.split("?")[0]);
    for (const h of res.headers.getSetCookie?.() ?? []) {
      const [kv] = h.split(";");
      const i = kv.indexOf("=");
      const k = kv.slice(0, i);
      const v = kv.slice(i + 1);
      if (v) this.jar.set(k, v);
      else this.jar.delete(k);
    }
    const text = await res.text();
    const data = text ? JSON.parse(text) : {};
    assert.equal(res.status, expected, `${method} ${reqPath}: expected ${expected}, got ${res.status} (${text.slice(0, 600)})`);
    return { status: res.status, headers: res.headers, body: data };
  }

  async loginEmail(email: string, withMfa = true) {
    const start = await this.fetch("/auth/otp/request", { email }, "POST", 202);
    await this.fetch("/auth/otp/verify", { challenge_id: start.body.challenge_id, code: start.body.demo_code });
    const cookie = this.jar.get("session");
    if (cookie) {
      await pool.query(`UPDATE sessions SET mfa_at = ${withMfa ? "now()" : "NULL"} WHERE token_hash = $1`, [sha256(cookie)]);
    }
  }
}

async function createEmailLogin(userId: string, email: string) {
  const emailId = randomUUID();
  await pool.query(
    `INSERT INTO user_emails (id, user_id, original_email, normalized_email, is_primary, login_enabled, verified_at)
     VALUES ($1, $2, $3::text, $4::citext, true, true, now())`,
    [emailId, userId, email, email],
  );
  await pool.query(
    `INSERT INTO auth_identities (id, user_id, email_id, provider, issuer, subject, status, linked_at)
     VALUES ($1, $2, $3, 'email_otp', 'qcwarehouse', $4, 'active', now())`,
    [randomUUID(), userId, emailId, emailId],
  );
}

async function createStaff(roles: string[], prefix: string, withMfa = true) {
  const userId = randomUUID();
  const email = `${prefix}-${userId.slice(0, 8)}@qcw.test`;
  await pool.query(`INSERT INTO users (id, display_name, locale, status) VALUES ($1, $2, 'zh-CN', 'active')`, [userId, `${prefix} Staff`]);
  await createEmailLogin(userId, email);
  for (const r of roles) {
    await pool.query(`INSERT INTO staff_roles (user_id, role) VALUES ($1, $2)`, [userId, r]);
  }
  const client = new Client();
  await client.loginEmail(email, withMfa);
  return { client, userId, email };
}

async function createCustomer(prefix: string) {
  const userId = randomUUID();
  const orgId = randomUUID();
  const email = `${prefix}-${userId.slice(0, 8)}@qcw.test`;
  const rCode = `RCW73${userId.slice(0, 6).toUpperCase()}`;
  await pool.query(`INSERT INTO users (id, display_name, locale, status) VALUES ($1, $2, 'en-US', 'active')`, [userId, `Cust ${prefix}`]);
  await pool.query(`INSERT INTO organizations (id, name, kind) VALUES ($1, $2, 'personal')`, [orgId, `Org ${prefix}`]);
  await pool.query(`INSERT INTO memberships (user_id, org_id, role) VALUES ($1, $2, 'owner')`, [userId, orgId]);
  await pool.query(
    `INSERT INTO customer_receiving_profiles (org_id, user_id, receiving_code) VALUES ($1, $2, $3) ON CONFLICT (user_id) DO NOTHING`,
    [orgId, userId, rCode],
  );
  await createEmailLogin(userId, email);
  const client = new Client();
  await client.loginEmail(email, false);
  return { client, userId, orgId, email };
}

let superAdmin: Awaited<ReturnType<typeof createStaff>>;
let superAdmin2: Awaited<ReturnType<typeof createStaff>>;
let noMfaSuperAdmin: Awaited<ReturnType<typeof createStaff>>;
let financeStaff: Awaited<ReturnType<typeof createStaff>>;

before(async () => {
  await resetTestPublicSchema(pool);
  for (const args of [
    ["--env-file-if-exists=.env", "scripts/migrate.mjs"],
    ["--env-file-if-exists=.env", "--import", "tsx", "scripts/demo.ts"],
  ]) {
    execFileSync(process.execPath, args, { env: process.env, stdio: "pipe" });
  }
  superAdmin = await createStaff(["super_admin"], "sa1-238", true);
  superAdmin2 = await createStaff(["super_admin"], "sa2-238", true);
  noMfaSuperAdmin = await createStaff(["super_admin"], "sa2-nomfa-238", false);
  financeStaff = await createStaff(["finance"], "fin-238", true);
});

after(async () => {
  await pool.end();
});

test("T73-1 (JOB-01 / §70): Concurrent multi-pool stress & maxConcurrency saturation never starves payment/notification pools", async () => {
  const cust = await createCustomer("stress-73");

  // Saturate low-priority translation_batch pool (maxConcurrency=1) and report_render pool (maxConcurrency=2) with active leases
  const busyAiIds: string[] = [];
  for (let i = 0; i < 6; i++) {
    const res = await pool.query<{ id: string }>(
      `INSERT INTO outbox_events (type, payload) VALUES ('ai.translate', $1::jsonb) RETURNING id`,
      [JSON.stringify({ job_id: randomUUID(), batch: i })],
    );
    busyAiIds.push(res.rows[0].id);
  }
  // Concurrent claim serialization under lock('pool-claim:translation_batch'): ONLY 1 out of 4 simultaneous claims succeeds
  const concurrentAiClaims = await Promise.all([
    claimNextOutboxJobForPool("translation_batch", "worker-ai-heavy-1"),
    claimNextOutboxJobForPool("translation_batch", "worker-ai-heavy-2"),
    claimNextOutboxJobForPool("translation_batch", "worker-ai-heavy-3"),
    claimNextOutboxJobForPool("translation_batch", "worker-ai-heavy-4"),
  ]);
  const acquiredAiClaims = concurrentAiClaims.filter((c): c is NonNullable<typeof c> => c !== null);
  assert.equal(acquiredAiClaims.length, 1, "Pool advisory lock must prevent concurrent maxConcurrency=1 breach");
  const blockedSecondAi = await claimNextOutboxJobForPool("translation_batch", "worker-ai-heavy-5");
  assert.equal(blockedSecondAi, null, "translation_batch maxConcurrency=1 enforced");

  // Saturate media_processing pool (maxConcurrency=2) with heavy video/OCR backlog
  const mediaJobIds: string[] = [];
  for (let i = 0; i < 4; i++) {
    const res = await pool.query<{ id: string }>(
      `INSERT INTO outbox_events (type, payload) VALUES ('media.process', $1::jsonb) RETURNING id`,
      [JSON.stringify({ job_id: randomUUID(), large_video: true })],
    );
    mediaJobIds.push(res.rows[0].id);
  }
  assert(await claimNextOutboxJobForPool("media_processing", "worker-media-1"));
  assert(await claimNextOutboxJobForPool("media_processing", "worker-media-2"));
  assert.equal(await claimNextOutboxJobForPool("media_processing", "worker-media-3"), null, "media_processing maxConcurrency=2 enforced");

  // Inject critical payment_settlement & delivery_notification jobs (even with default pool column!)
  const payRes = await pool.query<{ id: string }>(
    `INSERT INTO outbox_events (type, payload) VALUES ('payment.confirmed', $1::jsonb) RETURNING id`,
    [JSON.stringify({ charge_id: randomUUID(), org_id: cust.orgId })],
  );
  const notifRes = await pool.query<{ id: string }>(
    `INSERT INTO outbox_events (type, payload) VALUES ('order.ready', $1::jsonb) RETURNING id`,
    [JSON.stringify({ org_id: cust.orgId, dedupe_key: `t73-order-ready-${randomUUID()}` })],
  );

  // Run workOnce() under full saturation -> priority pools payment_settlement & delivery_notification drain immediately!
  try {
    const workedFirst = await workOnce();
    assert.equal(workedFirst, true);
    const workedSecond = await workOnce();
    assert.equal(workedSecond, true);

    const checkStates = await pool.query<{ id: string; processed_at: Date | null; pool: string }>(
      `SELECT id::text, processed_at, pool FROM outbox_events WHERE id = ANY($1::bigint[])`,
      [[payRes.rows[0].id, notifRes.rows[0].id]],
    );
    for (const r of checkStates.rows) {
      assert(r.processed_at, `Critical job ${r.id} in pool ${r.pool} must NOT be starved by AI/media`);
    }

    // Heartbeats record real RSS / heap telemetry
    await recordWorkerHeartbeat("payment_settlement", "worker:t73-stress", { status: "running", activeJobs: 0, eventLoopLagMs: 1.5 });
    const ov = await superAdmin.client.fetch("/staff/admin/jobs/overview");
    assert.equal(ov.body.pools.length, 5);
    const hb = ov.body.heartbeats.find((h: { worker_id: string }) => h.worker_id === "worker:t73-stress");
    assert(hb && Number(hb.rss_mb) > 0 && Number(hb.heap_used_mb) > 0);
    assert.equal(QUEUE_EXECUTION_POOLS.payment_settlement.priority, 100);
  } finally {
    // Release synthetic stress leases cleanly so subsequent tests start fresh
    await pool.query(
      `UPDATE outbox_events SET processed_at = now(), lease_token = NULL, lease_owner = NULL, lease_expires_at = NULL
       WHERE id = ANY($1::bigint[])`,
      [[...busyAiIds, ...mediaJobIds]],
    );
  }
});

test("T73-2 (JOB-02 / §70): Expired lease reclamation, heartbeat renewal, fenced stale worker rollback & 55000 immutable logs", async () => {
  const cust = await createCustomer("lease-73");
  const ins = await pool.query<{ id: string }>(
    `INSERT INTO outbox_events (type, payload) VALUES ('order.held', $1::jsonb) RETURNING id`,
    [JSON.stringify({ org_id: cust.orgId, dedupe_key: `t73-held-${randomUUID()}` })],
  );
  const jobId = ins.rows[0].id;

  // Worker A acquires lease, renews once, then crashes/stalls until lease expires
  const leaseA = await claimNextOutboxJobForPool("delivery_notification", "worker-crashed-A", { leaseSecondsOverride: 30 });
  assert(leaseA && leaseA.id === String(jobId));
  assert.equal(leaseA.reclaimed, false);
  const renewed = await renewOutboxLease(jobId, leaseA.lease_token, 5);
  assert.equal(renewed, true);

  // Force lease expiration in DB to simulate stalled Worker A
  await pool.query(`UPDATE outbox_events SET lease_expires_at = now() - interval '10 seconds' WHERE id = $1`, [jobId]);

  // Worker B reclaims expired lease cleanly and sees reclaimed = true
  const leaseB = await claimNextOutboxJobForPool("delivery_notification", "worker-healthy-B");
  assert(leaseB && leaseB.id === String(jobId));
  assert.equal(leaseB.reclaimed, true);
  assert.notEqual(leaseB.lease_token, leaseA.lease_token);

  // Worker A wakes up late with stale lease token -> MUST be fenced off without overwriting!
  const staleRenew = await renewOutboxLease(jobId, leaseA.lease_token, 30);
  assert.equal(staleRenew, false);
  const staleComplete = await completeOutboxJobFenced(jobId, leaseA.lease_token, "delivery_notification", "worker-crashed-A", 100);
  assert.equal(staleComplete.committed, false, "Stale worker A MUST NOT commit completion");
  const staleFail = await failOutboxJobFenced(jobId, leaseA.lease_token, "delivery_notification", "worker-crashed-A", "TIMEOUT", 100, 0.5);
  assert.equal(staleFail.recorded, false);
  assert.equal(staleFail.outcome, "stale_lease");

  // Worker B commits cleanly
  const validComplete = await completeOutboxJobFenced(jobId, leaseB.lease_token, "delivery_notification", "worker-healthy-B", 42);
  assert.equal(validComplete.committed, true);

  // Verify worker_execution_audit_logs trail & strict 55000 append-only trigger
  const logsRes = await pool.query<{ id: string; event_type: string; worker_id: string }>(
    `SELECT id, event_type, worker_id FROM worker_execution_audit_logs WHERE outbox_event_id = $1 ORDER BY created_at ASC`,
    [jobId],
  );
  assert.deepEqual(
    logsRes.rows.map((l) => l.event_type),
    ["leased", "lease_reclaimed", "completed"],
  );
  await assert.rejects(
    () => pool.query(`UPDATE worker_execution_audit_logs SET worker_id = 'tampered' WHERE id = $1`, [logsRes.rows[0].id]),
    (e: { code?: string }) => e.code === "55000",
  );
  await assert.rejects(
    () => pool.query(`DELETE FROM worker_execution_audit_logs WHERE id = $1`, [logsRes.rows[0].id]),
    (e: { code?: string }) => e.code === "55000",
  );
});

test("T73-3 (JOB-02 / §70): Permanent error immediate dead-letter, irreversible external unknown_outcome reconciliation & MFA cancel", async () => {
  // 1) Permanent error dead-letters immediately without wasting 10 retries
  const permIns = await pool.query<{ id: string }>(
    `INSERT INTO outbox_events (type, payload) VALUES ('ticket.reply', $1::jsonb) RETURNING id`,
    [JSON.stringify({ ticket_id: randomUUID(), secret: "should-not-leak" })],
  );
  const permId = String(permIns.rows[0].id);
  const permClaim = await claimNextOutboxJobForPool("delivery_notification", "worker-perm-1");
  assert(permClaim && permClaim.id === permId);
  const permFail = await failOutboxJobFenced(permId, permClaim.lease_token, "delivery_notification", "worker-perm-1", "RECORD_NOT_FOUND", 12, 0.5);
  assert.equal(permFail.outcome, "dead_lettered");

  // Operator cancels dead-letter job -> excluded from future claims & retry returns 409 JOB_ALREADY_CANCELLED
  await superAdmin.client.fetch(
    `/staff/admin/jobs/${permId}/cancel`,
    { reason: "Record permanently deleted; safe cancel", expected_attempts: QUEUE_EXECUTION_POOLS.delivery_notification.maxAttempts },
    "POST",
    200,
  );
  const retryCancelled = await superAdmin.client.fetch(
    `/staff/admin/jobs/${permId}/retry`,
    { attempts: QUEUE_EXECUTION_POOLS.delivery_notification.maxAttempts, reason: "Try retry after cancel" },
    "POST",
    409,
  );
  assert.equal(retryCancelled.body.error.code, "JOB_ALREADY_CANCELLED");

  // 2) Irreversible external unknown_outcome blocks auto-replay, blind retry, and blind cancel
  const refundInsA = await pool.query<{ id: string }>(
    `INSERT INTO outbox_events (type, payload) VALUES ('refund.approved', $1::jsonb) RETURNING id`,
    [JSON.stringify({ refund_id: randomUUID(), payment_id: randomUUID(), client_secret: "sk_live_secret_hidden" })],
  );
  const unkIdA = String(refundInsA.rows[0].id);
  const claimA = await claimNextOutboxJobForPool("payment_settlement", "worker-pay-1");
  assert(claimA && claimA.id === unkIdA);
  const failA = await failOutboxJobFenced(unkIdA, claimA.lease_token, "payment_settlement", "worker-pay-1", "STRIPE_TIMEOUT", 3001, 0.5);
  assert.equal(failA.outcome, "unknown_outcome");

  // Pool worker MUST NOT blindly reclaim unknown_outcome!
  assert.equal(await claimNextOutboxJobForPool("payment_settlement", "worker-pay-2"), null);

  // Blind retry & blind cancel both blocked with 409 UNKNOWN_OUTCOME_REQUIRES_RECONCILE
  const blindRetry = await superAdmin.client.fetch(
    `/staff/admin/jobs/${unkIdA}/retry`,
    { attempts: 1, reason: "Blind retry should fail" },
    "POST",
    409,
  );
  assert.equal(blindRetry.body.error.code, "UNKNOWN_OUTCOME_REQUIRES_RECONCILE");
  const blindCancel = await superAdmin.client.fetch(
    `/staff/admin/jobs/${unkIdA}/cancel`,
    { reason: "Blind cancel should fail" },
    "POST",
    409,
  );
  assert.equal(blindCancel.body.error.code, "UNKNOWN_OUTCOME_REQUIRES_RECONCILE");

  // Reconcile with still_unknown without override -> 409
  const stillUnk = await superAdmin.client.fetch(
    `/staff/admin/jobs/${unkIdA}/reconcile-unknown`,
    { external_status: "still_unknown", operator_approved_replay: false, evidence_note: "Stripe dashboard still pending" },
    "POST",
    409,
  );
  assert.equal(stillUnk.body.error.code, "UNKNOWN_OUTCOME_REQUIRES_RECONCILE");

  // Confirmed applied externally -> completed cleanly with ZERO duplicate replay!
  const confirmedApplied = await superAdmin.client.fetch(
    `/staff/admin/jobs/${unkIdA}/reconcile-unknown`,
    { external_status: "confirmed_applied", evidence_note: "Verified Stripe refund re_123 succeeded" },
    "POST",
    200,
  );
  assert.equal(confirmedApplied.body.outcome_state, "reconciled");
  assert.equal(confirmedApplied.body.state, "completed");

  // 3) confirmed_not_sent on another unknown_outcome safely re-queues original job id
  const refundInsB = await pool.query<{ id: string }>(
    `INSERT INTO outbox_events (type, payload) VALUES ('billing.refund_execute', $1::jsonb) RETURNING id`,
    [JSON.stringify({ billing_refund_id: randomUUID() })],
  );
  const unkIdB = String(refundInsB.rows[0].id);
  const claimB = await claimNextOutboxJobForPool("payment_settlement", "worker-pay-1");
  assert(claimB && claimB.id === unkIdB);
  await failOutboxJobFenced(unkIdB, claimB.lease_token, "payment_settlement", "worker-pay-1", "UPSTREAM_AMBIGUOUS_TIMEOUT", 2500, 0.5);

  const confirmedNotSent = await superAdmin.client.fetch(
    `/staff/admin/jobs/${unkIdB}/reconcile-unknown`,
    { external_status: "confirmed_not_sent", evidence_note: "Verified zero outbound call reached Stripe" },
    "POST",
    200,
  );
  assert.equal(confirmedNotSent.body.state, "pending");
  const requeuedClaim = await claimNextOutboxJobForPool("payment_settlement", "worker-pay-3");
  assert(requeuedClaim && requeuedClaim.id === unkIdB);
  await completeOutboxJobFenced(unkIdB, requeuedClaim.lease_token, "payment_settlement", "worker-pay-3", 10);
});

test("T73-4 (§70): Scheduled job single-instance lease, missed-run catchup, pause/resume & maintenance_mode safety", async () => {
  // Simulate missed runs on a real scheduled job checkpoint (overdue by ~3 intervals = 180s+)
  await pool.query(
    `UPDATE scheduled_job_checkpoints
     SET next_due_at = now() - interval '195 seconds',
         missed_runs_detected = 0,
         paused = false
     WHERE job_key = 'checkout_expiration'`,
  );

  let concurrentExecutions = 0;
  const mockHandlers = {
    checkout_expiration: async () => {
      concurrentExecutions += 1;
      await new Promise((r) => setTimeout(r, 60));
      return { affected: 2 };
    },
  };

  // Run two scheduler ticks concurrently -> single-instance lease guarantees ONLY ONE executes!
  const [r1, r2] = await Promise.all([
    runScheduledJobCheckpoints("sched-node-1", mockHandlers, { onlyJobKey: "checkout_expiration" }),
    runScheduledJobCheckpoints("sched-node-2", mockHandlers, { onlyJobKey: "checkout_expiration" }),
  ]);
  assert.equal(concurrentExecutions, 1, "Single-instance lease must prevent concurrent duplicate schedule execution");
  assert.equal(r1.executed.length + r2.executed.length, 1);

  const cpRes = await pool.query<{ missed_runs_detected: number; last_status: string; last_affected_count: number }>(
    `SELECT missed_runs_detected, last_status, last_affected_count FROM scheduled_job_checkpoints WHERE job_key = 'checkout_expiration'`,
  );
  assert.equal(cpRes.rows[0].last_status, "ok");
  assert(cpRes.rows[0].missed_runs_detected >= 3, "Overdue missed runs must be detected & logged on catchup");

  // Pause -> manual trigger blocked with 409 SCHEDULE_JOB_PAUSED -> Resume -> manual run-now succeeds!
  await superAdmin.client.fetch("/staff/admin/jobs/schedules/stale_media_cleanup/pause", { reason: "Pause during cleanup check" }, "POST", 200);
  const pausedRun = await superAdmin.client.fetch("/staff/admin/jobs/schedules/stale_media_cleanup/run-now", { reason: "Try run while paused" }, "POST", 409);
  assert.equal(pausedRun.body.error.code, "SCHEDULE_JOB_PAUSED");

  await superAdmin.client.fetch("/staff/admin/jobs/schedules/stale_media_cleanup/resume", { reason: "Resume cleanup" }, "POST", 200);
  const resumedRun = await superAdmin.client.fetch("/staff/admin/jobs/schedules/stale_media_cleanup/run-now", { reason: "Manual trigger verification" }, "POST", 200);
  assert(resumedRun.body.checkpoint && resumedRun.body.checkpoint.paused === false);

  // Global site.maintenance_mode governed via Config Inventory SoD API skips scheduled side effects cleanly
  const maintOn = await superAdmin.client.fetch(
    "/staff/admin/config/site.maintenance_mode",
    { value: true, change_reason: "Enable maintenance window" },
    "PUT",
    200,
  );
  assert.equal(maintOn.body.published_immediately, false);
  await superAdmin2.client.fetch(
    `/staff/admin/config/site.maintenance_mode/versions/${maintOn.body.version.id}/approve`,
    { note: "Approved maintenance mode" },
    "POST",
    200,
  );
  const pausedTick = await trackingTick();
  assert.equal(pausedTick, false, "Maintenance mode must skip scheduled side effects without executing jobs");
  const heldJob = (await pool.query<{ id: string }>(
    `INSERT INTO outbox_events (type, payload, next_attempt_at) VALUES ('order.held', '{}'::jsonb, now() - interval '1 day') RETURNING id`,
  )).rows[0];
  assert.equal(await workPoolOnce("delivery_notification", { workerId: "maintenance-delivery" }), false);
  assert.equal(await claimNextOutboxJobForPool("delivery_notification", "maintenance-claim"), null);
  const held = (await pool.query(
    `SELECT processed_at, lease_token, attempts FROM outbox_events WHERE id = $1`, [heldJob.id],
  )).rows[0];
  assert.deepEqual(held, { processed_at: null, lease_token: null, attempts: 0 });

  const maintOff = await superAdmin.client.fetch(
    "/staff/admin/config/site.maintenance_mode",
    { value: false, change_reason: "Disable maintenance window" },
    "PUT",
    200,
  );
  await superAdmin2.client.fetch(
    `/staff/admin/config/site.maintenance_mode/versions/${maintOff.body.version.id}/approve`,
    { note: "Resume normal schedules" },
    "POST",
    200,
  );

  const liveTick = await trackingTick();
  assert.equal(typeof liveTick, "boolean");
  const resumed = await claimNextOutboxJobForPool("delivery_notification", "maintenance-claim");
  assert.equal(resumed?.id, String(heldJob.id));
  assert.deepEqual(await completeOutboxJobFenced(heldJob.id, resumed!.lease_token, "delivery_notification", "maintenance-claim", 0), { committed: true });
});

test("JOB-02: a running scheduled job renews its lease and a stale result cannot move its checkpoint", async () => {
  const onlyJobKey = "checkout_expiration";
  const options = { onlyJobKey, forceDue: true, leaseSecondsOverride: 2 };
  const entered = Promise.withResolvers<void>();
  const finish = Promise.withResolvers<void>();
  const handlers = { checkout_expiration: async () => {
    entered.resolve();
    await finish.promise;
    return { affected: 10 };
  } };
  const run = runScheduledJobCheckpoints("renewing-scheduler", handlers, options);
  try {
    await Promise.race([entered.promise, run.then(() => assert.fail("First scheduler did not claim"))]);
    await sleep(2200);
    const duplicate = await runScheduledJobCheckpoints("competing-scheduler", {
      checkout_expiration: async () => assert.fail("Second scheduler ran despite a renewed lease"),
    }, options);
    assert.deepEqual(duplicate.executed, []);
    assert.deepEqual(duplicate.failed, []);

    await pool.query(`UPDATE scheduled_job_checkpoints SET lease_expires_at = now() - interval '1 second' WHERE job_key = $1`, [onlyJobKey]);
    const replacement = await runScheduledJobCheckpoints("replacement-scheduler", {
      checkout_expiration: async () => ({ affected: 3 }),
    }, options);
    assert.deepEqual(replacement.executed, [onlyJobKey]);
  } finally {
    finish.resolve();
  }
  const stale = await run;
  assert.deepEqual(stale.executed, []);
  assert.deepEqual(stale.failed, [{ job_key: onlyJobKey, error: "STALE_QUEUE_LEASE" }]);
  const checkpoint = (await pool.query(`SELECT last_status, last_affected_count FROM scheduled_job_checkpoints WHERE job_key = $1`, [onlyJobKey])).rows[0];
  assert.deepEqual(checkpoint, { last_status: "ok", last_affected_count: 3 });
});

test("T73-5 (AI17 / PAGE-M15): AI translation fault isolation, secret/PII redaction, RBAC/MFA & bilingual errors", async () => {
  const cust = await createCustomer("ai17-73");

  // AI translation failure stays isolated in translation_batch pool while payment_settlement still runs smoothly
  const badAi = await pool.query<{ id: string }>(
    `INSERT INTO outbox_events (type, payload) VALUES ('ai.translate', $1::jsonb) RETURNING id`,
    [JSON.stringify({ job_id: randomUUID(), secret: "ai_secret_token_never_expose", recipient_email: "hidden@customer.com" })],
  );
  const aiClaim = await claimNextOutboxJobForPool("translation_batch", "worker-ai-1");
  assert(aiClaim && aiClaim.id === String(badAi.rows[0].id));
  await failOutboxJobFenced(aiClaim.id, aiClaim.lease_token, "translation_batch", "worker-ai-1", "AI_RATE_LIMITED", 210, 0.5);

  const payOkIns = await pool.query<{ id: string }>(
    `INSERT INTO outbox_events (type, payload) VALUES ('payment.confirmed', $1::jsonb) RETURNING id`,
    [JSON.stringify({ charge_id: randomUUID(), org_id: cust.orgId })],
  );
  const workedPay = await workPoolOnce("payment_settlement", { workerId: "worker-pay-iso" });
  assert.equal(workedPay, true);
  const payDone = await pool.query<{ processed_at: Date | null }>(`SELECT processed_at FROM outbox_events WHERE id = $1`, [payOkIns.rows[0].id]);
  assert(payDone.rows[0].processed_at, "Payment pool must run independently while AI pool is degraded");

  assert.equal(
    classifyOutboxWorkerErrorCode({ type: "StripeConnectionError", detail: { code: "ETIMEDOUT" } }, "refund.approved"),
    "STRIPE_TIMEOUT",
    "StripeConnectionError must map to STRIPE_TIMEOUT rather than generic JOB_FAILED",
  );
  assert.equal(
    classifyOutboxWorkerErrorCode({ name: "TimeoutError" }, "billing.payment_reminder"),
    "EMAIL_PROVIDER_TIMEOUT",
  );

  // /staff/admin/jobs returns per-pool max_attempts (5 for ai.translate), and /overview strips secrets/PII & lease_token
  const failedList = await superAdmin.client.fetch("/staff/admin/jobs");
  const failedAi = failedList.body.rows.find((j: { id: string }) => j.id === String(badAi.rows[0].id));
  assert(failedAi && failedAi.max_attempts === 5, "translation_batch row must expose pool max_attempts = 5");

  const jobsRes = await superAdmin.client.fetch("/staff/admin/jobs/overview");
  const aiEntry = jobsRes.body.actionable_jobs.find((j: { id: string }) => j.id === String(badAi.rows[0].id));
  assert(aiEntry);
  assert.equal(aiEntry.payload_summary.secret, undefined, "Secret token must be stripped from payload_summary");
  assert.equal(aiEntry.payload_summary.recipient_email, undefined, "Customer email PII must be stripped from payload_summary");
  assert(aiEntry.payload_summary.job_id);
  assert.deepEqual(jobsRes.body.scheduled_jobs.map((job: { job_key: string }) => job.job_key).sort(), [
    "checkout_expiration", "controlled_backup_schedule", "expired_ocr_cleanup", "expired_upload_cleanup", "golden_custody_sweep",
    "monitoring_alert_dispatch", "monitoring_daily_check", "monitoring_monthly_check", "monitoring_probe_sweep", "monitoring_weekly_check",
    "ordinary_storage_cycle", "scheduled_campaigns", "stale_media_cleanup", "stripe_settlement", "tracking_subscribe", "tracking_sync",
  ]);
  for (const sj of jobsRes.body.scheduled_jobs) {
    assert.equal(sj.lease_token, undefined, "scheduled_jobs overview must never expose internal lease_token");
  }

  // OCR outbox job fenced completion: worker.ts owns outbox completion & clears lease_token + writes audit log
  const ocrOutboxIns = await pool.query<{ id: string }>(
    `INSERT INTO outbox_events (type, payload) VALUES ('ocr.extract', $1::jsonb) RETURNING id`,
    [JSON.stringify({ job_id: null })],
  );
  const workedOcr = await workPoolOnce("media_processing", { workerId: "worker-ocr-fence" });
  assert.equal(workedOcr, true);
  const ocrAfter = await pool.query<{ processed_at: Date | null; lease_token: string | null; duration_ms: number | null }>(
    `SELECT processed_at, lease_token, duration_ms FROM outbox_events WHERE id = $1`,
    [ocrOutboxIns.rows[0].id],
  );
  assert(ocrAfter.rows[0].processed_at && ocrAfter.rows[0].lease_token === null && ocrAfter.rows[0].duration_ms !== null);
  const ocrAudit = await pool.query<{ event_type: string }>(
    `SELECT event_type FROM worker_execution_audit_logs WHERE outbox_event_id = $1 ORDER BY created_at ASC`,
    [ocrOutboxIns.rows[0].id],
  );
  assert.deepEqual(ocrAudit.rows.map((r) => r.event_type), ["leased", "completed"]);

  // RBAC: customer & non-super_admin finance blocked 403; no-MFA super_admin blocked 403 STAFF_REAUTH_REQUIRED
  await cust.client.fetch("/staff/admin/jobs/overview", undefined, "GET", 403);
  await financeStaff.client.fetch("/staff/admin/jobs/overview", undefined, "GET", 403);
  const noMfaPause = await noMfaSuperAdmin.client.fetch(
    "/staff/admin/jobs/schedules/stale_media_cleanup/pause",
    { reason: "Missing MFA check" },
    "POST",
    403,
  );
  assert.equal(noMfaPause.body.error.code, "STAFF_REAUTH_REQUIRED");

  // All 5 new bilingual error codes complete in en-US and zh-CN
  for (const errCode of [
    "UNKNOWN_OUTCOME_REQUIRES_RECONCILE",
    "JOB_ALREADY_CANCELLED",
    "SCHEDULE_JOB_PAUSED",
    "SCHEDULE_JOB_NOT_FOUND",
    "STALE_QUEUE_LEASE",
  ]) {
    const en = localizeErrorCode(errCode, "en-US");
    const zh = localizeErrorCode(errCode, "zh-CN");
    assert(en && en !== errCode && en !== localizeErrorCode("SERVER_ERROR", "en-US"), `Missing en-US for ${errCode}`);
    assert(zh && zh !== errCode && zh !== localizeErrorCode("SERVER_ERROR", "zh-CN"), `Missing zh-CN for ${errCode}`);
    assert.notEqual(en, zh);
  }
});
