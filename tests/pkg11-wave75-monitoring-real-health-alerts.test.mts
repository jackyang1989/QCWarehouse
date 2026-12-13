import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { after, before, test } from "node:test";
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
const { resolvePortalRoute, staffTabs } = await import("../packages/core/portal-routes");
const { ADMIN_DIRECT_ROUTE_ROLES } = await import("../packages/core/authz-contract");
const { GET: nextHealthRoute } = await import("../app/api/health/[probe]/route");
const { classifyTempDisk, dispatchQueuedMonitoringAlerts, getPublicReadiness } = await import("../packages/core/monitoring-center");
const { buildScheduledHandlers } = await import("../packages/core/worker");
const { runScheduledJobCheckpoints } = await import("../packages/core/worker-runtime");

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
  const rCode = `RCW75${userId.slice(0, 6).toUpperCase()}`;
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
let noMfaSuperAdmin: Awaited<ReturnType<typeof createStaff>>;
let financeStaff: Awaited<ReturnType<typeof createStaff>>;
let whAdmin: Awaited<ReturnType<typeof createStaff>>;

before(async () => {
  await resetTestPublicSchema(pool);
  for (const args of [
    ["--env-file-if-exists=.env", "scripts/migrate.mjs"],
    ["--env-file-if-exists=.env", "--import", "tsx", "scripts/demo.ts"],
  ]) {
    execFileSync(process.execPath, args, { env: process.env, stdio: "pipe" });
  }
  superAdmin = await createStaff(["super_admin"], "sa1-237", true);
  noMfaSuperAdmin = await createStaff(["super_admin"], "sanomfa-237", false);
  financeStaff = await createStaff(["finance"], "fin-237", true);
  whAdmin = await createStaff(["warehouse_admin"], "wha-237", true);

  // Seed active primary storage & verified backup so critical storage/backup domains can be healthy when worker runs
  await pool.query(`UPDATE storage_instances SET lifecycle_state = 'read_only_legacy' WHERE storage_role = 'primary'`);
  await pool.query(
    `INSERT INTO storage_instances (id, instance_key, display_name, provider_type, storage_role, visibility_scope, environment, lifecycle_state, bucket, region, endpoint_url, created_by)
     VALUES ($1, 'pri-w75', 'Primary Storage W75', 'cloudflare_r2', 'primary', 'private_evidence', 'sandbox', 'active', 'qcw-media-primary-75', 'auto', 'https://r2-primary.example.invalid', $2)`,
    [randomUUID(), superAdmin.userId],
  );
});

after(async () => {
  await pool.end();
});

test("T75-1 (§69.1 / OPS-03): Public /api/health/{live,ready} zero-leakage & initial honest unknown state", async () => {
  const liveRes = await nextHealthRoute(new Request(`${origin}/api/health/live`), { params: Promise.resolve({ probe: "live" }) });
  assert.equal(liveRes.status, 200);
  const liveBody = await liveRes.json();
  assert.equal(liveBody.status, "ok");
  assert.equal(liveBody.probe, "liveness");
  assert(!JSON.stringify(liveBody).includes("postgres://"));

  const readyRes = await nextHealthRoute(new Request(`${origin}/api/health/ready`), { params: Promise.resolve({ probe: "ready" }) });
  assert.equal(readyRes.status, 200);
  const readyBody = await readyRes.json();
  assert.equal(readyBody.status, "operational");
  assert.equal(readyBody.probe, "readiness");
  assert(!JSON.stringify(readyBody).includes("qc_migrations"));

  const missingRes = await nextHealthRoute(new Request(`${origin}/api/health/other`), { params: Promise.resolve({ probe: "other" }) });
  assert.equal(missingRes.status, 404);

  const apiLive = await superAdmin.client.fetch("/health/live");
  assert.equal(apiLive.body.status, "ok");
  const apiReady = await superAdmin.client.fetch("/health/ready");
  assert.equal(apiReady.body.status, "operational");

  // Partial-migration guard: DB with only 13 migrations MUST fail readiness (503 unavailable)
  const partialReadiness = await getPublicReadiness({
    query: async () => ({ rows: [{ cnt: 13 }] }) as never,
  });
  assert.equal(partialReadiness.httpStatus, 503);
  assert.equal(partialReadiness.body.status, "unavailable");

  // QC-AUD-017: equal counts do not establish migration identity. All
  // mutations are rolled back on this test connection, never in a shared DB.
  const isolation = await pool.connect();
  try {
    await isolation.query("BEGIN");
    await isolation.query("SAVEPOINT deployed");
    await isolation.query("UPDATE qc_migrations SET sha256 = repeat('0',64) WHERE name = (SELECT max(name) FROM qc_migrations)");
    assert.equal((await getPublicReadiness(isolation)).httpStatus, 503);
    await isolation.query("ROLLBACK TO SAVEPOINT deployed");
    await isolation.query("DELETE FROM qc_migrations WHERE name = (SELECT min(name) FROM qc_migrations)");
    assert.equal((await getPublicReadiness(isolation)).httpStatus, 503);
    await isolation.query("ROLLBACK TO SAVEPOINT deployed");
    await isolation.query("ALTER TABLE dispatch_quote_versions DISABLE TRIGGER freeze_dispatch_quote");
    assert.equal((await getPublicReadiness(isolation)).httpStatus, 503);
    await isolation.query("ROLLBACK TO SAVEPOINT deployed");
    assert.equal((await getPublicReadiness(isolation)).httpStatus, 200);
  } finally {
    await isolation.query("ROLLBACK");
    isolation.release();
  }

  // Initial admin overview MUST return honest 'unknown' (NEVER fake 'operational')
  const initOv = await superAdmin.client.fetch("/staff/admin/monitoring/overview");
  assert.equal(initOv.body.overall_status, "unknown");
  assert.equal(initOv.body.stale_domains_count, 13);
  assert.equal(initOv.body.domains.length, 13);
});

test("T75-2 (OPS-03 / §69): Worker down fault detection, alert dedup, optional isolation & stale TTL expiry", async () => {
  // Verify invalid domain probe rejected -> 422 MONITORING_PROBE_DOMAIN_INVALID
  const badDom = await superAdmin.client.fetch("/staff/admin/monitoring/probe", { domains: ["nonexistent_domain"] }, "POST", 422);
  assert.equal(badDom.body.error.code, "MONITORING_PROBE_DOMAIN_INVALID");

  // Insert an already-stale snapshot for 'database' BEFORE probing other domains -> overview must mark 'stale_unknown' (non-green!)
  const staleSnapId = randomUUID();
  await pool.query(
    `INSERT INTO monitoring_probe_snapshots (id, domain_key, probe_kind, status, latency_ms, freshness_ttl_seconds, observed_at, summary_en, summary_zh)
     VALUES ($1, 'database', 'active_safe_probe', 'operational', 5, 10, now() - interval '30 seconds', 'Stale snapshot', '过期指标')`,
    [staleSnapId],
  );

  // Probe the remaining 12 domains while NO worker heartbeats exist -> worker_pools unavailable & critical alert opened!
  const p1 = await superAdmin.client.fetch(
    "/staff/admin/monitoring/probe",
    {
      domains: [
        "object_storage",
        "payments",
        "email",
        "whatsapp",
        "ai_translation",
        "ocr",
        "logistics_tracking",
        "capture_devices",
        "worker_pools",
        "pdf_rendering",
        "temp_disk_runtime",
        "backup_recovery",
      ],
      freshness_ttl_seconds: 300,
    },
    "POST",
    201,
  );
  assert.equal(p1.body.probed_count, 12);

  const ov1 = await superAdmin.client.fetch("/staff/admin/monitoring/overview");
  assert.equal(ov1.body.overall_status, "unavailable");
  const wpDom = ov1.body.domains.find((d: { domain_key: string }) => d.domain_key === "worker_pools");
  assert.equal(wpDom.effective_status, "unavailable");
  assert.equal(wpDom.error_code, "WORKER_HEARTBEAT_STALE");
  const waDom = ov1.body.domains.find((d: { domain_key: string }) => d.domain_key === "whatsapp");
  assert.equal(waDom.effective_status, "disabled");
  const emailDom = ov1.body.domains.find((d: { domain_key: string }) => d.domain_key === "email");
  assert.equal(emailDom.effective_status, "unknown", "Enabled email is not delivery evidence");
  const ocrDom = ov1.body.domains.find((d: { domain_key: string }) => d.domain_key === "ocr");
  assert.equal(ocrDom.effective_status, "unknown", "Enabled OCR is not extraction evidence");

  // Disable email & ocr providers -> email MUST become 'unknown' (critical) & ocr 'disabled' (optional)
  const prevEmailProviders = (
    await pool.query<{ id: string }>(
      `UPDATE integration_providers SET enabled = false WHERE domain IN ('email', 'ocr') AND enabled = true RETURNING id`,
    )
  ).rows;
  await superAdmin.client.fetch("/staff/admin/monitoring/probe", { domains: ["email", "ocr"] }, "POST", 201);
  const ovNoEmailOcr = await superAdmin.client.fetch("/staff/admin/monitoring/overview");
  assert.equal(
    ovNoEmailOcr.body.domains.find((d: { domain_key: string }) => d.domain_key === "email")?.effective_status,
    "unknown",
  );
  assert.equal(
    ovNoEmailOcr.body.domains.find((d: { domain_key: string }) => d.domain_key === "ocr")?.effective_status,
    "disabled",
  );
  if (prevEmailProviders.length > 0) {
    await pool.query(
      `UPDATE integration_providers SET enabled = true WHERE id = ANY($1::uuid[])`,
      [prevEmailProviders.map((r) => r.id)],
    );
  }
  await superAdmin.client.fetch("/staff/admin/monitoring/probe", { domains: ["email", "ocr"] }, "POST", 201);
  const dbStale = ov1.body.domains.find((d: { domain_key: string }) => d.domain_key === "database");
  assert.equal(dbStale.is_stale, true);
  assert.equal(dbStale.effective_status, "stale_unknown");

  // Run repeat probe while worker still stopped -> occurrence_count increments on same dedup alert (no duplicate open rows!)
  await superAdmin.client.fetch("/staff/admin/monitoring/probe", { domains: ["worker_pools"], freshness_ttl_seconds: 300 }, "POST", 201);
  const ov2 = await superAdmin.client.fetch("/staff/admin/monitoring/overview");
  const wpAlerts = ov2.body.alerts.filter(
    (a: { domain_key: string; status: string }) => a.domain_key === "worker_pools" && a.status !== "resolved",
  );
  assert.equal(wpAlerts.length, 1);
  assert.equal(wpAlerts[0].occurrence_count, 2);
});

test("T75-3 (OPS-03 / §69.2): Ack does not clear fault, resolve blocks while fault active, auto-resolves on recovery & 55000", async () => {
  // First refresh database probe so only worker_pools fault remains
  await superAdmin.client.fetch("/staff/admin/monitoring/probe", { domains: ["database"], freshness_ttl_seconds: 300 }, "POST", 201);

  const ov = await superAdmin.client.fetch("/staff/admin/monitoring/overview");
  const alertRow = ov.body.alerts.find(
    (a: { domain_key: string; status: string }) => a.domain_key === "worker_pools" && a.status === "open",
  );
  assert(alertRow);

  // Ack alert -> status becomes 'acknowledged', still active
  const acked = await superAdmin.client.fetch(
    `/staff/admin/monitoring/alerts/${alertRow.id}/ack`,
    { note: "Investigating worker container restart" },
    "POST",
    200,
  );
  assert.equal(acked.body.alert.status, "acknowledged");

  // Attempt resolve while NO fresh worker heartbeat exists -> MUST fail 409 MONITORING_ALERT_FAULT_STILL_ACTIVE!
  const fakeResolve = await superAdmin.client.fetch(
    `/staff/admin/monitoring/alerts/${alertRow.id}/resolve`,
    { note: "Attempting premature resolve" },
    "POST",
    409,
  );
  assert.equal(fakeResolve.body.error.code, "MONITORING_ALERT_FAULT_STILL_ACTIVE");

  // Start healthy worker heartbeat -> probe recovery auto-resolves alert and restores worker_pools to operational!
  await pool.query(
    `INSERT INTO worker_heartbeats (worker_id, pool, status, pid, active_jobs, max_concurrency, rss_mb, heap_used_mb, event_loop_lag_ms, last_heartbeat_at)
     VALUES ('worker-w75-pay-1', 'payment_settlement', 'running', 9001, 0, 4, 128, 64, 2, now())
     ON CONFLICT (worker_id) DO UPDATE SET last_heartbeat_at = now(), status = 'running'`,
  );
  await superAdmin.client.fetch("/staff/admin/monitoring/probe", { domains: ["worker_pools"], freshness_ttl_seconds: 300 }, "POST", 201);

  const ovAfter = await superAdmin.client.fetch("/staff/admin/monitoring/overview");
  const wpAfter = ovAfter.body.domains.find((d: { domain_key: string }) => d.domain_key === "worker_pools");
  assert.equal(wpAfter.effective_status, "operational");
  const resolvedAlert = ovAfter.body.alerts.find((a: { id: string }) => a.id === alertRow.id);
  assert.equal(resolvedAlert.status, "resolved");
  assert.equal(resolvedAlert.resolution_source, "probe_recovery");

  // 55000 blocks DELETE on monitoring_probe_snapshots and monitoring_alerts, and UPDATE on resolved monitoring_alerts
  await assert.rejects(
    () => pool.query(`DELETE FROM monitoring_alerts WHERE id = $1`, [alertRow.id]),
    (e: { code?: string }) => e.code === "55000",
  );
  await assert.rejects(
    () => pool.query(`UPDATE monitoring_alerts SET status = 'open' WHERE id = $1`, [alertRow.id]),
    (e: { code?: string }) => e.code === "55000",
  );
  await assert.rejects(
    () => pool.query(`UPDATE monitoring_alerts SET summary = 'tampered' WHERE id = $1`, [alertRow.id]),
    (e: { code?: string }) => e.code === "55000",
  );
  await assert.rejects(
    () => pool.query(`DELETE FROM monitoring_probe_snapshots WHERE domain_key = 'worker_pools'`),
    (e: { code?: string }) => e.code === "55000",
  );
});

test("T75-4 (§69.2 / §70): External alert channel SSRF guard, Daily/Weekly/Monthly checks & safe retry proxy", async () => {
  // Private/loopback/HTTP/IPv6-mapped IPv4/unspecified/CGNAT webhook URLs rejected -> 422 MONITORING_CHANNEL_UNSAFE_URL
  for (const unsafeUrl of [
    "http://hooks.example.com/alert",
    "https://127.0.0.1/hook",
    "https://169.254.169.254/latest/meta-data",
    "https://10.0.0.5/internal-hook",
    "https://[::ffff:127.0.0.1]/hook",
    "https://[::ffff:169.254.169.254]/latest/meta-data",
    "https://[::ffff:10.0.0.1]/hook",
    "https://[::]/hook",
    "https://100.64.0.1/hook",
  ]) {
    const r = await superAdmin.client.fetch(
      "/staff/admin/monitoring/channels/primary_ops_webhook",
      { enabled: true, endpoint_url: unsafeUrl, min_severity: "warning" },
      "PUT",
      422,
    );
    assert.equal(r.body.error.code, "MONITORING_CHANNEL_UNSAFE_URL", `Should block unsafe URL: ${unsafeUrl}`);
  }

  // Public fc-prefixed domain MUST NOT be falsely blocked by ULA fc00::/7 check
  const fcOk = await superAdmin.client.fetch(
    "/staff/admin/monitoring/channels/primary_ops_webhook",
    { enabled: true, endpoint_url: "https://fc-alerts.example.com/webhooks/ops", min_severity: "warning" },
    "PUT",
    200,
  );
  assert.equal(fcOk.body.channel.endpoint_masked, "https://fc-alerts.example.com/webhooks/ops");

  // Valid HTTPS webhook URL seals full URL in endpoint_ciphertext & strips query secrets from endpoint_masked
  const chOk = await superAdmin.client.fetch(
    "/staff/admin/monitoring/channels/primary_ops_webhook",
    { enabled: true, endpoint_url: "https://alerts.qcw-ops.example.com/webhooks/ops?token=supersecret123", min_severity: "critical" },
    "PUT",
    200,
  );
  assert.equal(chOk.body.channel.enabled, true);
  assert.equal(chOk.body.channel.endpoint_masked, "https://alerts.qcw-ops.example.com/webhooks/ops");
  assert.equal(chOk.body.channel.has_endpoint_secret, true);
  assert.equal(chOk.body.channel.last_delivery_status, "untested");
  assert(!JSON.stringify(chOk.body).includes("supersecret123"));
  assert(!JSON.stringify(chOk.body).includes("endpoint_ciphertext"));

  // Updating enabled/min_severity WITHOUT re-entering endpoint_url preserves encrypted secret intact
  const chKeep = await superAdmin.client.fetch(
    "/staff/admin/monitoring/channels/primary_ops_webhook",
    { enabled: true, min_severity: "critical" },
    "PUT",
    200,
  );
  assert.equal(chKeep.body.channel.endpoint_masked, "https://alerts.qcw-ops.example.com/webhooks/ops");
  assert.equal(chKeep.body.channel.has_endpoint_secret, true);

  // Stop worker heartbeat -> probe triggers critical alert queued (NEVER fake 'delivered'), while warning alert stays 'not_configured' for critical-only channel
  await pool.query(`DELETE FROM worker_heartbeats`);
  await superAdmin.client.fetch("/staff/admin/monitoring/probe", { domains: ["worker_pools", "object_storage"] }, "POST", 201);
  const ovQueued = await superAdmin.client.fetch("/staff/admin/monitoring/overview");
  const critAlert = ovQueued.body.alerts.find(
    (a: { domain_key: string; status: string }) => a.domain_key === "worker_pools" && a.status !== "resolved",
  );
  assert.equal(critAlert?.external_channel_status, "queued", "Must stay 'queued' until real HTTP delivery completes");

  const sessionToken = superAdmin.client.jar.get("session")!;
  const actorObj = { id: superAdmin.userId, roles: ["super_admin"], org: null, kind: "staff" as const };
  // An explicit refusal can be retried on a later probe, subject to the attempt limit.
  const failDisp = await dispatchQueuedMonitoringAlerts(actorObj, sha256(sessionToken), {
    skipDnsForTest: true,
    fetchImpl: async () => new Response("Too Many Requests", { status: 429 }),
  });
  assert.equal(failDisp.failed_count, 1);
  const ovFailDisp = await superAdmin.client.fetch("/staff/admin/monitoring/overview");
  assert.equal(ovFailDisp.body.channels[0].last_delivery_status, "failed");
  assert.equal(ovFailDisp.body.channels[0].last_error_code, "HTTP_429");

  // Re-probe to queue again & dispatch HTTP 200 -> verifies full sealed URL (with ?token=supersecret123) and marks 'delivered'
  await superAdmin.client.fetch("/staff/admin/monitoring/probe", { domains: ["worker_pools"] }, "POST", 201);
  let calledUrl = "";
  const okDisp = await dispatchQueuedMonitoringAlerts(actorObj, sha256(sessionToken), {
    skipDnsForTest: true,
    fetchImpl: async (url) => {
      calledUrl = String(url);
      return new Response("ok", { status: 200 });
    },
  });
  assert.equal(okDisp.delivered_count, 1);
  assert.equal(calledUrl, "https://alerts.qcw-ops.example.com/webhooks/ops?token=supersecret123");
  const ovOkDisp = await superAdmin.client.fetch("/staff/admin/monitoring/overview");
  assert.equal(ovOkDisp.body.channels[0].last_delivery_status, "delivered");
  await superAdmin.client.fetch("/staff/admin/monitoring/probe", { domains: ["worker_pools"] }, "POST", 201);
  assert.equal((await pool.query(`SELECT external_channel_status FROM monitoring_alerts WHERE id = $1`, [critAlert.id])).rows[0].external_channel_status, "delivered");

  // Disable webhook channel again & restore healthy worker heartbeat before periodic checks test
  await superAdmin.client.fetch(
    "/staff/admin/monitoring/channels/primary_ops_webhook",
    { enabled: false },
    "PUT",
    200,
  );
  await pool.query(
    `INSERT INTO worker_heartbeats (worker_id, pool, status, pid, active_jobs, max_concurrency, rss_mb, heap_used_mb, event_loop_lag_ms, last_heartbeat_at)
     VALUES ('worker-w75-pay-1', 'payment_settlement', 'running', 9001, 0, 4, 128, 64, 2, now())
     ON CONFLICT (worker_id) DO UPDATE SET last_heartbeat_at = now(), status = 'running'`,
  );

  // Periodic check rejects invalid cadence -> 422 MONITORING_CHECK_CADENCE_INVALID
  const badCad = await superAdmin.client.fetch("/staff/admin/monitoring/checks", { cadence: "hourly" }, "POST", 422);
  assert.equal(badCad.body.error.code, "MONITORING_CHECK_CADENCE_INVALID");

  // Run Daily / Weekly / Monthly checks -> persisted & immutable via 55000
  const checkIds: string[] = [];
  for (const cadence of ["daily", "weekly", "monthly"] as const) {
    const chk = await superAdmin.client.fetch("/staff/admin/monitoring/checks", { cadence }, "POST", 201);
    assert.equal(chk.body.periodic_check.cadence, cadence);
    checkIds.push(chk.body.periodic_check.id);
  }
  await assert.rejects(
    () => pool.query(`DELETE FROM ops_periodic_check_runs WHERE id = $1`, [checkIds[0]]),
    (e: { code?: string }) => e.code === "55000",
  );
  await assert.rejects(
    () => pool.query(`UPDATE ops_periodic_check_runs SET status = 'passed' WHERE id = $1`, [checkIds[0]]),
    (e: { code?: string }) => e.code === "55000",
  );

  // Safe-retry proxy reuses retryFailedJob: blocks unknown_outcome with 409, safely retries normal dead/failed job
  const unkJob = await pool.query<{ id: string }>(
    `INSERT INTO outbox_events (type, pool, payload, outcome_state, attempts, last_error)
     VALUES ('refund.approved', 'payment_settlement', '{}'::jsonb, 'unknown_outcome', 8, 'STRIPE_TIMEOUT')
     RETURNING id::text AS id`,
  );
  const blockUnk = await superAdmin.client.fetch(
    `/staff/admin/monitoring/jobs/${unkJob.rows[0].id}/safe-retry`,
    { attempts: 8, reason: "Try blind retry on unknown payment outcome" },
    "POST",
    409,
  );
  assert.equal(blockUnk.body.error.code, "UNKNOWN_OUTCOME_REQUIRES_RECONCILE");
  const degradedPayment = await superAdmin.client.fetch("/staff/admin/monitoring/probe",
    { domains:["payments"], freshness_ttl_seconds:300 }, "POST", 201);
  assert.equal(degradedPayment.body.snapshots[0].status, "degraded", "Current ambiguous settlement must take priority over missing proof");
  // This synthetic job belongs only to T75-4. Do not contaminate later proof-only scenarios.
  await pool.query("DELETE FROM outbox_events WHERE id=$1", [unkJob.rows[0].id]);

  const safeJob = await pool.query<{ id: string }>(
    `INSERT INTO outbox_events (type, pool, payload, outcome_state, attempts, last_error)
     VALUES ('report.render', 'report_render', '{}'::jsonb, 'normal', 3, 'PDF_TIMEOUT')
     RETURNING id::text AS id`,
  );
  const retryOk = await superAdmin.client.fetch(
    `/staff/admin/monitoring/jobs/${safeJob.rows[0].id}/safe-retry`,
    { attempts: 3, reason: "Transient Chromium timeout resolved; verified safe replay" },
    "POST",
    200,
  );
  assert.equal(retryOk.body.state, "pending");
});

test("T75-5 (PAGE-M29 / RBAC / Wave 73 parity / Bilingual errors): Strict RBAC, routes, staffTabs & 5 bilingual errors", async () => {
  const cust = await createCustomer("rbac-75");
  await cust.client.fetch("/staff/admin/monitoring/overview", undefined, "GET", 403);
  await financeStaff.client.fetch("/staff/admin/monitoring/overview", undefined, "GET", 403);
  await whAdmin.client.fetch("/staff/admin/monitoring/overview", undefined, "GET", 403);
  const noMfa = await noMfaSuperAdmin.client.fetch("/staff/admin/monitoring/probe", {}, "POST", 403);
  assert.equal(noMfa.body.error.code, "STAFF_REAUTH_REQUIRED");
  const dispatchNoMfa = await noMfaSuperAdmin.client.fetch("/staff/admin/monitoring/alerts/dispatch", {}, "POST", 403);
  assert.equal(dispatchNoMfa.body.error.code, "STAFF_REAUTH_REQUIRED");

  // PAGE-M29 route parity & preserved staffTabs
  const r = resolvePortalRoute("/admin/monitoring");
  assert.equal(r?.area, "admin");
  assert.equal(r?.view, "admin-monitoring");
  assert.deepEqual(ADMIN_DIRECT_ROUTE_ROLES["/admin/monitoring"], ["super_admin"]);
  assert.deepEqual(staffTabs("admin", ["finance"]).map(([p]) => p), ["/admin", "/admin/finance"]);
  assert.deepEqual(staffTabs("admin", ["support"]).map(([p]) => p), ["/admin", "/admin/orders", "/admin/tickets", "/admin/logistics"]);
  assert.deepEqual(staffTabs("admin", ["template_admin"]).map(([p]) => p), ["/admin", "/admin/settings", "/admin/translations"]);

  const scheduledJobs = await pool.query<{ job_key: string; timezone: string }>(
    `SELECT job_key, timezone FROM scheduled_job_checkpoints WHERE job_key LIKE 'monitoring_%' ORDER BY job_key`,
  );
  assert.deepEqual(scheduledJobs.rows, ["alert_dispatch", "daily_check", "monthly_check", "probe_sweep", "weekly_check"]
    .map((key) => ({ job_key: `monitoring_${key}`, timezone: "Asia/Shanghai" })));

  // 5 new bilingual error codes complete
  for (const errCode of [
    "MONITORING_ALERT_NOT_FOUND",
    "MONITORING_ALERT_FAULT_STILL_ACTIVE",
    "MONITORING_CHANNEL_UNSAFE_URL",
    "MONITORING_PROBE_DOMAIN_INVALID",
    "MONITORING_CHECK_CADENCE_INVALID",
  ]) {
    const en = localizeErrorCode(errCode, "en-US");
    const zh = localizeErrorCode(errCode, "zh-CN");
    assert(en && en !== errCode && en !== localizeErrorCode("SERVER_ERROR", "en-US"), `Missing en-US for ${errCode}`);
    assert(zh && zh !== errCode && zh !== localizeErrorCode("SERVER_ERROR", "zh-CN"), `Missing zh-CN for ${errCode}`);
    assert.notEqual(en, zh);
  }
});

test("OPS-03: registered scheduler runs probes and records one system inspection per warehouse calendar period", async () => {
  const handlers = buildScheduledHandlers();
  const invoke = (onlyJobKey: string) => runScheduledJobCheckpoints("monitoring-scheduler", handlers, { onlyJobKey, forceDue: true });
  const sweepKey = "monitoring_probe_sweep";
  assert.deepEqual((await invoke(sweepKey)).executed, [sweepKey]);
  const scheduledProbeCount = (await pool.query<{ count: number }>(
    `SELECT COUNT(DISTINCT domain_key)::int AS count FROM monitoring_probe_snapshots WHERE triggered_by IS NULL`,
  )).rows[0].count;
  assert.equal(scheduledProbeCount, 13);

  for (const [cadence, period] of Object.entries({ daily: "day", weekly: "week", monthly: "month" })) {
    const jobKey = `monitoring_${cadence}_check`;
    assert.deepEqual((await invoke(jobKey)).executed, [jobKey]);
    assert.deepEqual((await invoke(jobKey)).executed, [jobKey]);
    const result = (await pool.query(
      `WITH boundary AS (SELECT date_trunc($2, now() AT TIME ZONE 'Asia/Shanghai') AS local_start)
       SELECT (SELECT COUNT(*)::int FROM ops_periodic_check_runs
               WHERE cadence = $1 AND scheduled_period_start = local_start::date AND executed_by IS NULL) AS system_runs,
              (SELECT next_due_at = ((local_start + ('1 ' || $2)::interval) AT TIME ZONE 'Asia/Shanghai')
               FROM scheduled_job_checkpoints WHERE job_key = $3) AS next_due_matches,
              (SELECT last_affected_count FROM scheduled_job_checkpoints WHERE job_key = $3) AS replay_affected
       FROM boundary`, [cadence, period, jobKey],
    )).rows[0];
    assert.deepEqual(result, { system_runs: 1, next_due_matches: true, replay_affected: 0 });
  }
});

test("OPS-03: manual dispatch and Worker share claims, and ambiguous external outcomes are never auto-replayed", async (t) => {
  await superAdmin.client.fetch("/staff/admin/monitoring/channels/primary_ops_webhook", {
    enabled: true, endpoint_url: "https://203.0.113.9/ops", min_severity: "critical",
  }, "PUT", 200);
  const ambiguousId = randomUUID();
  const deliveredId = randomUUID();
  const abandonedId = randomUUID();
  for (const [id, status, age, attempts] of [
    [ambiguousId, "queued", 30, 0], [deliveredId, "queued", 20, 0], [abandonedId, "dispatching", 600, 1],
  ]) {
    await pool.query(
      `INSERT INTO monitoring_alerts (id, dedup_key, domain_key, severity, status, alert_code, title_en, title_zh,
         summary, runbook_hint, external_channel_status, last_seen_at, external_dispatch_started_at, external_dispatch_attempts)
       VALUES ($1, $1::uuid::text, 'worker_pools', 'critical', 'open', 'OPS-TEST', 'Ops test', '巡检测试', 'Fixture fault', 'Test runbook',
               $2, now() - make_interval(secs => $3), now() - make_interval(secs => $3), $4)`,
      [id, status, age, attempts],
    );
  }

  const entered = Promise.withResolvers<void>();
  const resume = Promise.withResolvers<void>();
  const requests: string[] = [];
  t.mock.method(globalThis, "fetch", async (_url, opts) => {
    const body = JSON.parse(String(opts?.body));
    requests.push(body.alert_id);
    assert.equal(opts.redirect, "manual");
    if (body.alert_id === ambiguousId) {
      entered.resolve();
      await resume.promise;
      return new Response(null, { status: 502 });
    }
    assert.equal(body.alert_id, deliveredId);
    return new Response(null, { status: 200 });
  });

  const registry = buildScheduledHandlers();
  const jobKey = "monitoring_alert_dispatch";
  const invoke = () => runScheduledJobCheckpoints("monitoring-scheduler", registry, { onlyJobKey: jobKey, forceDue: true });
  const dispatch = invoke();
  try {
    await Promise.race([entered.promise, dispatch.then(() => assert.fail("Scheduled dispatcher ended before the webhook"))]);
    const manual = await superAdmin.client.fetch("/staff/admin/monitoring/alerts/dispatch", {}, "POST", 200);
    assert.equal(manual.body.delivered_count, 1);
  } finally {
    resume.resolve();
    await dispatch;
  }
  assert.deepEqual((await dispatch).executed, [jobKey]);
  assert.deepEqual((await invoke()).executed, [jobKey]);
  assert.deepEqual(requests, [ambiguousId, deliveredId]);
  const states = (await pool.query(
    `SELECT id, external_channel_status, external_dispatch_attempts FROM monitoring_alerts WHERE id = ANY($1)`,
    [[ambiguousId, deliveredId, abandonedId]],
  )).rows;
  assert.deepEqual(Object.fromEntries(states.map((row) => [row.id, [row.external_channel_status, row.external_dispatch_attempts]])), {
    [ambiguousId]: ["unknown", 1], [deliveredId]: ["delivered", 1], [abandonedId]: ["unknown", 1],
  });
});

test("OPS-03: a status flag, stale read/write probe or cached AI translation cannot turn missing evidence green", async () => {
  const instance = randomUUID();
  await pool.query(
    `INSERT INTO ai_provider_instances (id, instance_key, display_name, adapter_type, api_protocol, environment, base_url,
       data_region_policy, created_by, status, last_health_status)
     VALUES ($1,'w75-expired','Expired fixture','openai_compatible','openai_chat_completions','test',
       'https://ai.example.invalid','test region',$2,'approved','verified')`, [instance, superAdmin.userId]);
  const storage = (await pool.query(
    "UPDATE storage_instances SET health_status='verified', allow_reads=true, allow_new_writes=true WHERE instance_key='pri-w75' RETURNING id",
  )).rows[0].id;
  await pool.query(
    `INSERT INTO storage_probe_runs(instance_id, probe_kind, ok, summary, created_at)
     VALUES ($1, 'full_rw', true, 'expired test evidence', now() - interval '1 hour'),
            ($1, 'config_validate', true, 'not a read/write test', now())`, [storage]);
  await pool.query(
    `INSERT INTO ai_invocations(attempt_key, instance_id, purpose_code, invocation_kind, environment, cost_center,
       status, cache_hit, usage_source, cost_status, created_at)
     VALUES ('w75-expired',$1,'test','synthetic_translation_test','test','operating_expense',
       'succeeded',false,'local_estimate','estimated', now() - interval '1 hour'),
       ('w75-cache',$1,'test','production_translation','test','operating_expense',
       'succeeded',true,'cache_zero','cache_zero',now())`, [instance]);
  const probe = await superAdmin.client.fetch("/staff/admin/monitoring/probe",
    { domains: ["object_storage", "ai_translation"], freshness_ttl_seconds: 300 }, "POST", 201);
  assert.deepEqual(probe.body.snapshots.map((s: { status: string }) => s.status), ["unknown", "unknown"]);
  assert.deepEqual(probe.body.snapshots.map((s: { error_code: string }) => s.error_code), ["STORAGE_PROOF_MISSING", "AI_PROOF_MISSING"]);
  const alerts = await pool.query(`SELECT alert_code FROM monitoring_alerts WHERE status = 'open'
    AND alert_code IN ('STORAGE_PROOF_MISSING','AI_PROOF_MISSING')`);
  assert.deepEqual(alerts.rows.map(r => r.alert_code).sort(), ["AI_PROOF_MISSING", "STORAGE_PROOF_MISSING"]);
});

test("OPS-03: current provider-specific evidence, not a flag or test record, controls email and OCR health", async () => {
  await pool.query("UPDATE integration_providers SET enabled=false WHERE domain IN ('email','ocr')");
  const p = (await pool.query<{ provider_key: string; domain: string }>(
    `UPDATE integration_providers SET enabled=true, lifecycle_state='verified', environment='live', health_status='unknown',
        updated_at=now()-interval '60 seconds'
      WHERE id IN (
        (SELECT id FROM integration_providers WHERE domain='email' AND provider_key IN ('postmark','resend') ORDER BY provider_key LIMIT 1),
        (SELECT id FROM integration_providers WHERE domain='ocr' ORDER BY provider_key LIMIT 1)
      ) RETURNING provider_key, domain`,
  )).rows;
  assert.equal(p.length, 2);
  const email = p.find(r => r.domain==="email")!.provider_key;
  const ocr = p.find(r => r.domain==="ocr")!.provider_key;
  const proof = async () => (await superAdmin.client.fetch("/staff/admin/monitoring/probe",
    { domains:["email", "ocr"], freshness_ttl_seconds:300 }, "POST", 201)).body.snapshots;
  const stages = (snapshots: Array<{status:string}>) => snapshots.map(s => s.status);
  const initial = await proof();
  assert.deepEqual(stages(initial), ["unknown", "unknown"]);
  assert.deepEqual(initial.map((x: {error_code:string})=>x.error_code), ["EMAIL_DELIVERY_PROOF_MISSING","OCR_EXTRACTION_PROOF_MISSING"]);
  const notification = randomUUID();
  await pool.query(`INSERT INTO notifications(id,user_id,template,locale,payload,dedupe_key)
       VALUES ($1,$2,'test.ops-proof','en-US','{}'::jsonb,$3)`,[notification,superAdmin.userId,'proof:'+notification]);
  await pool.query(`INSERT INTO email_deliveries (notification_id, address_snapshot, provider, provider_message_id, attempt, state, updated_at)
      VALUES ($1,decode('00','hex'),$2,'mock-accepted-not-delivered',1,'submitted',now()),
             ($1,decode('00','hex'),$2,'demo-not-live',2,'delivered',now())`,[notification,email]);
  await pool.query(`INSERT INTO ocr_jobs(file_sha256,file_mime,provider_key,state,latency_ms,is_test,started_at,completed_at)
      VALUES (repeat('a',64),'image/png',$1,'completed',10,true,now(),now()),
             (repeat('b',64),'image/png',$1,'completed',15,false,now()-interval '1 hour',now()-interval '1 hour')`,[ocr]);
  assert.deepEqual(stages(await proof()), ["unknown", "unknown"], "Acceptance/demo and stale/test extraction are not live proof");
  await pool.query(`INSERT INTO email_deliveries (notification_id, address_snapshot, provider, provider_message_id, attempt, state, updated_at)
      VALUES ($1,decode('00','hex'),$2,'local-fixture-confirmed-delivery',3,'delivered',now())`,[notification,email]);
  await pool.query(`INSERT INTO ocr_jobs(file_sha256,file_mime,provider_key,state,latency_ms,is_test,started_at,completed_at)
      VALUES (repeat('c',64),'image/png',$1,'needs_review',12,false,now(),now())`,[ocr]);
  assert.deepEqual(stages(await proof()), ["operational", "operational"], "A current delivery/real extraction may provide positive proof");
  await pool.query(`INSERT INTO email_deliveries(notification_id,address_snapshot,provider,provider_message_id,attempt,state,updated_at)
      VALUES ($1,decode('00','hex'),$2,'demo-later-negative',4,'failed',clock_timestamp())`,[notification,email]);
  await pool.query(`INSERT INTO ocr_jobs(file_sha256,file_mime,provider_key,state,latency_ms,is_test,started_at,completed_at)
      VALUES (repeat('d',64),'image/png',$1,'failed',10,true,now(),now()),
             (repeat('e',64),'image/png',$1,'failed',11,false,now()-interval '2 days',now()-interval '2 days')`,[ocr]);
  assert.deepEqual(stages(await proof()), ["operational","operational"], "Old and test failures must not suppress real recovery");
  const faultCases = [["deferred","RESEND_FAILED"],["deferred","406"],["bounced","RESEND_SUPPRESSED"],["complained","SPAM_COMPLAINT"]];
  for (const [state,errorCode] of faultCases) {
    await pool.query(`INSERT INTO email_deliveries(notification_id,address_snapshot,provider,provider_message_id,attempt,state,error_code,updated_at)
      SELECT $1,decode('00','hex'),$2,'local-fixture-provider-fault',5,$3,$4,updated_at FROM email_deliveries WHERE notification_id=$1 AND attempt=3
      ON CONFLICT(notification_id,attempt) DO UPDATE SET state=excluded.state,error_code=excluded.error_code`,[notification,email,state,errorCode]);
    assert.deepEqual(stages(await proof()),["degraded","operational"],
      "Current " + errorCode + " must override an unrelated delivery even at the same clock timestamp");
  }
  await pool.query("UPDATE email_deliveries SET updated_at=now()-interval '2 days' WHERE notification_id=$1 AND attempt=5",[notification]);
  assert.deepEqual(stages(await proof()),["operational","operational"],"An older refusal does not hide proven current recovery");
  await pool.query("UPDATE integration_providers SET updated_at=now()-interval '10 minutes' WHERE provider_key=ANY($1::text[])", [[email,ocr]]);
  await pool.query("UPDATE email_deliveries SET updated_at=now()-interval '200 seconds' WHERE notification_id=$1 AND attempt=3",[notification]);
  await pool.query("UPDATE ocr_jobs SET started_at=now()-interval '210 seconds',completed_at=now()-interval '200 seconds' WHERE file_sha256=repeat('c',64)");
  const beforeExpiry=await proof();
  assert.deepEqual(stages(beforeExpiry),["operational","operational"]);
  for(const row of beforeExpiry) assert(row.freshness_ttl_seconds>=10 && row.freshness_ttl_seconds<100,
    "Stored green snapshot must expire no later than its earliest proving activity");
  await pool.query("UPDATE email_deliveries SET updated_at=now()-interval '294 seconds' WHERE notification_id=$1 AND attempt=3",[notification]);
  await pool.query("UPDATE ocr_jobs SET started_at=now()-interval '296 seconds',completed_at=now()-interval '294 seconds' WHERE file_sha256=repeat('c',64)");
  assert.deepEqual(stages(await proof()),["unknown","unknown"],"Near-expiry evidence must not outlive the 10-second minimum snapshot TTL");
  await pool.query("UPDATE email_deliveries SET updated_at=now() WHERE notification_id=$1 AND attempt=3",[notification]);
  await pool.query("UPDATE ocr_jobs SET started_at=now(),completed_at=now() WHERE file_sha256=repeat('c',64)");
  await pool.query("UPDATE integration_providers SET health_status='degraded' WHERE provider_key=ANY($1::text[])", [[email,ocr]]);
  assert.deepEqual(stages(await proof()), ["degraded", "degraded"], "A current provider fault overrides otherwise recent evidence");
  await pool.query("UPDATE integration_providers SET health_status='unknown',updated_at=clock_timestamp() WHERE provider_key=ANY($1::text[])", [[email,ocr]]);
  assert.deepEqual(stages(await proof()), ["unknown", "unknown"], "Prior deliveries cannot prove newly changed configuration");
});

test("OPS-03: unavailable or impossible temp filesystem readings must not be reported healthy", () => {
  assert.deepEqual(classifyTempDisk({tmp_free_mb:0,tmp_total_mb:0,tmp_free_pct:0}),
    {status:"unknown",code:"TEMP_DISK_UNVERIFIED",severity:"warning"});
  assert.equal(classifyTempDisk({tmp_free_mb:NaN,tmp_total_mb:1500,tmp_free_pct:0}).status,"unknown");
  assert.equal(classifyTempDisk({tmp_free_mb:2000,tmp_total_mb:1500,tmp_free_pct:99}).status,"unknown");
  assert.equal(classifyTempDisk({tmp_free_mb:0,tmp_total_mb:15000,tmp_free_pct:0}).status,"unavailable");
  assert.equal(classifyTempDisk({tmp_free_mb:950,tmp_total_mb:5000,tmp_free_pct:19}).status,"degraded");
  assert.equal(classifyTempDisk({tmp_free_mb:2000,tmp_total_mb:10000,tmp_free_pct:20}).status,"operational");
});
test("OPS-03: checkout and tracking configuration cannot turn green without current live evidence", async () => {
  const org = await createCustomer("ops-proof");
  const legal = randomUUID(), merchant = randomUUID(), advice = randomUUID(), tracker = randomUUID(), sub = randomUUID();
  const address = (await pool.query("SELECT id FROM warehouse_addresses LIMIT 1")).rows[0]?.id;
  assert(address,"synthetic warehouse address exists");
  await pool.query(`INSERT INTO legal_entities(id,entity_code,entity_type,public_trade_name,legal_name,jurisdiction,contact_email,service_address,status)
                     VALUES ($1,'local-ops-proof','company','Proof Lab','Proof Lab','HK','proof@qcw.test','Synthetic','active')`,[legal]);
  await pool.query("UPDATE merchant_instances SET status='paused' WHERE provider='stripe' AND status='accepting_new'");
  await pool.query(`INSERT INTO merchant_instances(id,instance_code,provider,environment,legal_entity_id,external_account_id,settlement_account_masked,status,is_primary_for_new_orders,updated_at)
                     VALUES ($1,'ops-proof-merchant','stripe','sandbox',$2,'acct_localproof','synthetic','accepting_new',true,now()-interval '1 minute')`,[merchant,legal]);
  await pool.query(`INSERT INTO merchant_instance_secrets(merchant_instance_id,secret_name,ciphertext,masked_hint,created_at)
      VALUES ($1,'secret_key',decode('00','hex'),'test-only',now()-interval '20 seconds'),
             ($1,'webhook_secret',decode('00','hex'),'test-only',now()-interval '20 seconds')`,[merchant]);
  await pool.query(`INSERT INTO package_advices(id,user_id,org_id,address_id,address_snapshot)
                     VALUES ($1,$2,$3,$4,'{}'::jsonb)`,[advice,org.userId,org.orgId,address]);
  await pool.query(`INSERT INTO tracking_records(id,org_id,direction,advice_id,tracking_norm,generation,transport_state,sync_state)
                     VALUES ($1,$2,'inbound',$3,'QCW75PROOF',1,'in_transit','pending')`,[tracker,org.orgId,advice]);
  await pool.query(`INSERT INTO tracking_subscriptions(id,tracker_id,provider,callback_token,salt_ciphertext,credential_version,status)
                     VALUES ($1,$2,'kuaidi100','local-only-proof-token',decode('00','hex'),'test-key','active')`,[sub,tracker]);
  await pool.query(`INSERT INTO integration_providers(provider_key, domain, display_name, lifecycle_state, environment, enabled, updated_at)
      VALUES ('kuaidi100','logistics','Local proof only','verified','live',true,now()-interval '1 minute')
      ON CONFLICT(provider_key) DO UPDATE SET enabled=true,environment='live',updated_at=excluded.updated_at`);
  const probe=async()=>(await superAdmin.client.fetch("/staff/admin/monitoring/probe",
    {domains:["payments","logistics_tracking"],freshness_ttl_seconds:300},"POST",201)).body.snapshots;
  const state=(snapshots:Array<{status:string}>)=>snapshots.map(x=>x.status);
  assert.deepEqual(state(await probe()),["unknown","unknown"],"A sandbox primary and an active subscription with no callback are unproved");
  const stripeEvent=randomUUID(), order=randomUUID(), quote=randomUUID(), charge=randomUUID(), paid=randomUUID();
  await pool.query(`INSERT INTO orders (id,public_no,org_id,created_by,state,revision,price_cents,currency,is_test)
    VALUES ($1,'QC-W75-PROOF',$2,$3,'closed',1,500,'USD',false)`,[order,org.orgId,org.userId]);
  await pool.query(`INSERT INTO inspection_quotes (id,order_id,revision,line_snapshot,terms_snapshot,amount_cents,currency,expires_at)
    VALUES ($1,$2,1,'{}','{}',500,'USD',now()+interval '1 day')`,[quote,order]);
  await pool.query(`INSERT INTO charge_items (id,org_id,purpose,inspection_quote_id,amount_cents,currency,snapshot)
    VALUES ($1,$2,'inspection',$3,500,'USD','{}')`,[charge,org.orgId,quote]);
  await pool.query(`UPDATE merchant_instances SET environment='live' WHERE id=$1`,[merchant]);
  await pool.query(`INSERT INTO payment_events(id,provider,event_id,type,payload,received_at,processed_at,merchant_instance_id,environment,external_account_id,encrypted_raw_payload)
                     VALUES ($1,'stripe','evt_local_only_monitor_fixture','checkout.session.completed',$3::jsonb,
                             now()-interval '4 seconds',now()-interval '3 seconds',$2,'sandbox','acct_localproof',decode('00','hex'))`,[stripeEvent,merchant,
    JSON.stringify({data:{object:{id:"cs_live_local_monitor_fixture",payment_status:"paid",metadata:{payment_id:paid}}}})]);
  const inbox=randomUUID();
  await pool.query(`INSERT INTO tracking_inbox(id,subscription_id,payload_sha256,received_at,encrypted_payload,verified_at,processed_at)
                     VALUES ($1,$2,repeat('f',64),now()-interval '60 minutes',decode('00','hex'),now()-interval '60 minutes',now()-interval '59 minutes')`,[inbox,sub]);
  await pool.query(`INSERT INTO tracking_snapshots(tracker_id,source,locale,payload_hash,fetched_at,events_json,schema_version)
                     VALUES ($1,'kuaidi100_push','zh-CN',repeat('e',64),now()-interval '59 minutes 30 seconds','[]'::jsonb,1)`,[tracker]);
  assert.deepEqual(state(await probe()),["unknown","unknown"],"Sandbox receipt and stale carrier proof cannot turn live health green");
  await pool.query(`UPDATE payment_events SET environment='live' WHERE id=$1`,[stripeEvent]);
  await pool.query(`INSERT INTO tracking_inbox(id,subscription_id,payload_sha256,received_at,encrypted_payload,verified_at,processed_at)
                     VALUES ($1,$2,repeat('a',64),now()-interval '5 seconds',decode('00','hex'),now()-interval '5 seconds',now()-interval '2 seconds')`,[randomUUID(),sub]);
  await pool.query(`INSERT INTO tracking_snapshots(tracker_id,source,locale,payload_hash,fetched_at,events_json,schema_version)
                     VALUES ($1,'kuaidi100_push','zh-CN',repeat('b',64),now()-interval '3 seconds','[]'::jsonb,1)`,[tracker]);
  assert.deepEqual(state(await probe()),["unknown","operational"],"A paid webhook shape without a matching applied receipt cannot qualify");
  await pool.query(`INSERT INTO payments(id,charge_item_id,provider,provider_ref,amount_cents,currency,state,idempotency_key,merchant_instance_id,funds_received_at)
      VALUES ($1,$2,'stripe','cs_live_local_monitor_fixture',500,'USD','succeeded',$4,$3,now()-interval '4 seconds')`,[paid,charge,merchant,'local-ops:'+paid]);
  const matching=await probe();
  assert.deepEqual(state(matching),["operational","operational"]);
  await pool.query("UPDATE merchant_instances SET updated_at=now(),last_checked_at=now() WHERE id=$1",[merchant]);
  assert.deepEqual(state(await probe()),["operational","operational"],"A routine health check is not a credential rotation");
  assert(matching.every((s:{freshness_ttl_seconds:number})=>s.freshness_ttl_seconds<300));
  const bill = randomUUID(), pending = randomUUID(), ticket = randomUUID();
  await pool.query(`INSERT INTO billing_statements(id,statement_no,org_id,currency,legal_entity_id,merchant_instance_id,total_cents,state,expires_at)
      VALUES ($1,'ST-W75-LOCAL',$2,'USD',$3,$4,500,'open',now()+interval '1 day')`, [bill,org.orgId,legal,merchant]);
  await pool.query(`INSERT INTO billing_payment_intents(id,statement_id,org_id,provider,environment,merchant_instance_id,legal_entity_id,currency,amount_cents,state,idempotency_key,provider_ref)
      VALUES ($1,$2,$3,'stripe','live',$4,$5,'USD',500,'processing','OPS-W75-SECONDARY','cs_live_local_monitor_secondary')`,
    [pending,bill,org.orgId,merchant,legal]);
  await pool.query(`INSERT INTO tickets(id,public_no,org_id,category,subject,details)
      VALUES ($1,'PAY-W75-LOCAL',$2,'payment_refund','Await signed receipt',$3::jsonb)`,
    [ticket,org.orgId,JSON.stringify({reason:'completed_pending_webhook',payment_intent_id:pending})]);
  assert.deepEqual(state(await probe()),["degraded","operational"],"An open live pending-confirmation case overrides previously proven health");
  await pool.query("UPDATE tickets SET state='resolved' WHERE id=$1",[ticket]);
  assert.deepEqual(state(await probe()),["operational","operational"],"Resolved tickets no longer suppress an unrelated fresh receipt");
  const rejectedEvent = "evt_local_only_rejected_w75";
  await pool.query(`INSERT INTO payment_events(id,provider,event_id,type,payload,received_at,processed_at,merchant_instance_id,environment,external_account_id,encrypted_raw_payload)
      VALUES ($1,'stripe',$2,'checkout.session.completed','{}',now(),now(),$3,'live','acct_localproof',decode('00','hex'))`, [randomUUID(),rejectedEvent,merchant]);
  await pool.query(`INSERT INTO audit_events(actor_type,action,entity_type,entity_id,after)
      VALUES ('system','payment_amount_mismatch','payments',$1,jsonb_build_object('event_id',$2::text))`,[paid,rejectedEvent]);
  await pool.query(`INSERT INTO tracking_inbox(id,subscription_id,payload_sha256,received_at,encrypted_payload,verified_at,processed_at,error_code)
      VALUES ($1,$2,repeat('c',64),now(),decode('00','hex'),now(),now(),'INVALID_PAYLOAD')`,[randomUUID(),sub]);
  assert.deepEqual(state(await probe()),["degraded","degraded"],"New rejected provider events override older accepted events");
  await pool.query("UPDATE tracking_records SET sync_state='stopped' WHERE id=$1",[tracker]);
  await pool.query("INSERT INTO tracking_alerts(tracker_id,kind,episode,state) VALUES ($1,'subscription_aborted',1,'open')",[tracker]);
  assert.deepEqual(state(await probe()),["degraded","degraded"],"An aborted tracker cannot remain operational behind an active subscription flag");
  await pool.query(`UPDATE merchant_instance_secrets SET status='rotating_grace',grace_until=now()+interval '10 minutes',rotated_at=now()
      WHERE merchant_instance_id=$1 AND secret_name='webhook_secret'`,[merchant]);
  await pool.query(`INSERT INTO merchant_instance_secrets(merchant_instance_id,secret_name,ciphertext,masked_hint,key_version,created_at)
      VALUES ($1,'webhook_secret',decode('00','hex'),'test-only',2,now())`,[merchant]);
  assert.deepEqual(state(await probe()),["unknown","degraded"],"Pre-rotation live events must not prove the new signing key");
});
