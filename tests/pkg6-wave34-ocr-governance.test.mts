import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { after, before, test } from "node:test";
import sharp from "sharp";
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
const origin = new URL(process.env.APP_URL ?? "http://localhost:3000").origin;

const { handle } = await import("../packages/core/http");
const { pool, transaction } = await import("../packages/db");
const { workOnce } = await import("../packages/core/worker");
const { addEmailOtpIdentity } = await import("../packages/core/auth");
const { receivingCode } = await import("../packages/core/common");
const { registerRuntimeObjectStorageProvider } = await import("../packages/core/storage-service");
const { QUEUE_EXECUTION_POOLS } = await import("../packages/core/queue-contract");

const memoryObjects = new Map<string, { bytes: Buffer; mime: string }>();

before(async () => {
  const actual = await pool.query<{ name: string }>("select current_database() name");
  assert.equal(actual.rows[0].name, databaseName);
  await resetTestPublicSchema(pool);
  for (const args of [
    ["--env-file-if-exists=.env", "scripts/migrate.mjs"],
    ["--env-file-if-exists=.env", "--import", "tsx", "scripts/demo.ts"],
  ]) {
    execFileSync(process.execPath, args, { env: process.env, stdio: "pipe" });
  }
  await pool.query("delete from verification_challenges where target_email::text = any($1::text[])", [
    ["receiving", "inspector", "reviewer", "finance", "admin", "customer", "support"].map((n) => n + "@qcw.test"),
  ]);

  registerRuntimeObjectStorageProvider({
    providerKey: "mem-r2-wave34",
    providerType: "cloudflare_r2",
    bucket: "qcw-private-wave34",
    async putObject(key, body, contentType) {
      memoryObjects.set(key, { bytes: Buffer.from(body), mime: contentType });
      return { etag: "etag-mem", versionId: null };
    },
    async headObject(key) {
      const hit = memoryObjects.get(key);
      return {
        exists: Boolean(hit),
        contentLength: hit ? hit.bytes.length : 0,
        contentType: hit?.mime ?? "application/octet-stream",
        etag: "etag-mem",
        versionId: null,
      };
    },
    async getObjectStream(key) {
      const hit = memoryObjects.get(key);
      if (!hit) throw new Error(`Missing memory object: ${key}`);
      const res = new Response(new Uint8Array(hit.bytes), { status: 200, headers: { "content-type": hit.mime } });
      return {
        status: 200,
        body: res.body!,
        contentLength: hit.bytes.length,
        contentRange: null,
        contentType: hit.mime,
        etag: "etag-mem",
      };
    },
    async deleteObject(key) {
      memoryObjects.delete(key);
    },
    async copyObject(src, dest) {
      const hit = memoryObjects.get(src);
      if (hit) memoryObjects.set(dest, { bytes: Buffer.from(hit.bytes), mime: hit.mime });
      return { etag: "etag-mem", versionId: null };
    },
    presignPutObject(key) {
      return { url: `https://mem.local/${key}`, method: "PUT", headers: {}, expiresIn: 180 };
    },
    presignGetObject(key) {
      return { url: `https://mem.local/${key}`, method: "GET", expiresIn: 180 };
    },
    async createMultipartUpload() {
      return { uploadId: "mp-mem" };
    },
    presignUploadPart(key) {
      return { url: `https://mem.local/${key}`, method: "PUT", expiresIn: 180 };
    },
    async listUploadedParts() {
      return [];
    },
    async completeMultipartUpload() {
      return { etag: "etag-mem", versionId: null };
    },
    async abortMultipartUpload() {},
  });
});

after(async () => {
  registerRuntimeObjectStorageProvider(null);
  await pool.end();
});

const { archivedOrderScenario } = await import("./_helpers/archived-orders");

class Client {
  readonly replayHistoricalOrder = archivedOrderScenario(() => this.jar.get("session"), this.fetch.bind(this));
  private jar = new Map<string, string>();
  async fetch(path: string, body?: unknown, method = body === undefined ? "GET" : "POST", expected = 200, key = randomUUID()) {
    const multipart = body instanceof FormData;
    const rawBinary = body instanceof Uint8Array;
    const csrf = this.jar.get("qcw_csrf");
    const req = new Request(origin + "/api/v1" + path, {
      method,
      headers: {
        cookie: [...this.jar].map(([k, v]) => k + "=" + v).join("; "),
        ...(method !== "GET"
          ? {
              origin,
              "Idempotency-Key": key,
              ...(csrf ? { "x-csrf-token": csrf } : {}),
              ...(!multipart && !rawBinary ? { "content-type": "application/json" } : rawBinary ? { "content-type": "application/octet-stream" } : {}),
            }
          : {}),
      },
      ...(body !== undefined ? { body: multipart ? body : rawBinary ? new Uint8Array(body) : JSON.stringify(body) } : {}),
    });
    const response = await handle(req, path.split("?")[0]);
    for (const c of response.headers.getSetCookie()) {
      const match = c.match(/^([^=]+)=([^;]*)/);
      if (match) this.jar.set(match[1], match[2]);
    }
    const contentType = response.headers.get("content-type") ?? "";
    const data =
      contentType.startsWith("image/") || contentType.startsWith("application/pdf")
        ? Buffer.from(await response.arrayBuffer())
        : await response.json();
    assert.equal(response.status, expected, `${method} ${path} -> expected ${expected}, got ${response.status}: ${JSON.stringify(data)}`);
    return data;
  }
  async login(email: string) {
    const otp = await this.fetch("/auth/otp/request", { email }, "POST", 202);
    return this.fetch("/auth/otp/verify", { challenge_id: otp.challenge_id, code: otp.demo_code });
  }
  async uploadAttachment(bytes: Buffer, mime: string, filename: string) {
    const fd = new FormData();
    fd.set("file", new Blob([new Uint8Array(bytes)], { type: mime }), filename);
    return (await this.fetch("/me/media", fd, "POST", 201)).id as string;
  }
}

async function loginAs(email: string) {
  const c = new Client();
  await c.login(email);
  return c;
}

async function createIsolatedCustomer(email: string) {
  const userId = randomUUID();
  const orgId = randomUUID();
  await transaction(async (db) => {
    await db.query("insert into users(id, display_name, locale) values($1, $2, 'en')", [userId, email]);
    await db.query("insert into organizations(id, name) values($1, $2)", [orgId, "Org " + email]);
    await db.query("insert into memberships(user_id, org_id) values($1, $2)", [userId, orgId]);
    await db.query("insert into customer_receiving_profiles(user_id, org_id, receiving_code) values($1, $2, $3)", [
      userId,
      orgId,
      receivingCode(),
    ]);
    const em = (
      await db.query<{ id: string }>(
        `insert into user_emails(user_id, original_email, normalized_email, verified_at, is_primary, login_enabled)
         values($1, $2::text, ($2::text)::citext, now(), true, true) returning id`,
        [userId, email],
      )
    ).rows[0];
    await addEmailOtpIdentity(db, userId, em.id);
  });
  return { client: await loginAs(email), userId, orgId };
}

async function renderOrderPng(lines: string[]): Promise<Buffer> {
  const tspans = lines
    .map(
      (line, i) =>
        `<text x="36" y="${54 + i * 54}" font-family="Arial, PingFang SC, sans-serif" font-size="24" fill="#111111">${line
          .replace(/&/g, "&amp;")
          .replace(/</g, "&lt;")}</text>`,
    )
    .join("");
  const height = Math.max(240, 70 + lines.length * 56);
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="960" height="${height}"><rect width="100%" height="100%" fill="#ffffff"/>${tspans}</svg>`;
  return sharp(Buffer.from(svg)).png().toBuffer();
}

test("PKG-6 Wave 34 (TASK-206A): OCR Governance, Vault Secrets, SSRF, Dynamic RBAC, Quotas/Budgets, Storage Objects & Worker Pool Isolation", async (t) => {
  const admin = await loginAs("admin@qcw.test");
  const inspector = await loginAs("inspector@qcw.test");
  const reviewer = await loginAs("reviewer@qcw.test");
  const { client: customer, userId: custUserId, orgId: custOrgId } = await createIsolatedCustomer(
    `w34-c1-${randomUUID().slice(0, 6)}@qcw.test`,
  );
  const { client: otherCustomer } = await createIsolatedCustomer(
    `w34-c2-${randomUUID().slice(0, 6)}@qcw.test`,
  );

  const samplePng = await renderOrderPng([
    "1688 Wholesale Order No: 202612018888",
    "Supplier: Hangzhou Apparel Co",
    "Tracking: SF1456789012345",
    "Heavyweight Hoodie Black XL SKU:HD-206A Qty: 4",
  ]);
  const sizeChartPng = await renderOrderPng([
    "SIZE CHART (cm)",
    "Chest: M 54 / L 56 / XL 58",
    "Body Length: M 70 / L 72 / XL 74",
  ]);

  await t.test("T34-1: Provider seeding, SSRF/bounds rejection, and unconfigured/unverified enable blockers", async () => {
    const hub = await admin.fetch("/staff/admin/integrations?domain=ocr");
    assert.equal(hub.providers.length >= 3, true);
    const paddle = hub.providers.find((p: { provider_key: string }) => p.provider_key === "paddle_ocr");
    assert.equal(paddle.config.daily_call_limit, 500);
    assert.equal(paddle.config.monthly_budget_usd, 0);

    // Reject HTTP, loopback SSRF, and disallowed hosts
    await admin.fetch("/staff/admin/integrations/google_vision_ocr", {
      config: { endpoint: "http://vision.googleapis.com/v1/images:annotate" },
    }, "POST", 400);
    await admin.fetch("/staff/admin/integrations/google_vision_ocr", {
      config: { endpoint: "https://127.0.0.1/v1/images:annotate" },
    }, "POST", 400);
    await admin.fetch("/staff/admin/integrations/google_vision_ocr", {
      config: { endpoint: "https://evil.example.com/v1/images:annotate" },
    }, "POST", 400);

    // Reject out-of-range governance bounds, empty Vision endpoint, and inline credentials in config JSON
    await admin.fetch("/staff/admin/integrations/paddle_ocr", {
      config: { timeout_ms: 500 },
    }, "POST", 400);
    await admin.fetch("/staff/admin/integrations/google_vision_ocr", {
      config: { endpoint: "" },
    }, "POST", 400);
    await admin.fetch("/staff/admin/integrations/google_vision_ocr", {
      config: { api_key: "AIzaFakeSecretShouldFailHere" },
    }, "POST", 400);

    // Block enabling or marking verified on google_vision_ocr without api_key and on google_docai
    await admin.fetch("/staff/admin/integrations/google_vision_ocr", {
      enabled: true,
      lifecycle_state: "enabled",
    }, "POST", 409);
    await admin.fetch("/staff/admin/integrations/google_vision_ocr", {
      enabled: false,
      lifecycle_state: "verified",
    }, "POST", 409);
    await admin.fetch("/staff/admin/integrations/google_docai", {
      enabled: true,
      lifecycle_state: "enabled",
    }, "POST", 409);
    await admin.fetch("/staff/admin/integrations/google_docai", {
      enabled: false,
      lifecycle_state: "verified",
    }, "POST", 409);
  });

  await t.test("T34-2: Vault secret save resets health, masks hint, and revoking api_key auto-disables Vision", async () => {
    const saved = await admin.fetch("/staff/admin/integrations/google_vision_ocr/secrets", {
      environment: "live",
      secret_name: "api_key",
      secret_value: "AIzaSyWave34SecretValueOnly1234",
    });
    assert.equal(saved.masked_hint, "AIza****1234");

    await admin.fetch("/staff/admin/integrations/google_vision_ocr", {
      enabled: true,
      lifecycle_state: "enabled",
    });

    // Rotating resets health_status to unknown
    const rotated = await admin.fetch("/staff/admin/integrations/google_vision_ocr/secrets", {
      environment: "live",
      secret_name: "api_key",
      secret_value: "AIzaSyWave34RotatedValue5678",
    });
    assert.equal(rotated.rotated, true);
    const afterRotate = await admin.fetch("/staff/admin/integrations?domain=ocr");
    const visionAfterRotate = afterRotate.providers.find((p: { provider_key: string }) => p.provider_key === "google_vision_ocr");
    assert.equal(visionAfterRotate.health_status, "unknown");
    assert.equal(JSON.stringify(afterRotate).includes("AIzaSyWave34"), false);

    // Revoking api_key automatically disables Vision
    await admin.fetch("/staff/admin/integrations/google_vision_ocr/secrets/revoke", {
      environment: "live",
      secret_name: "api_key",
    });
    const afterRevoke = await admin.fetch("/staff/admin/integrations?domain=ocr");
    const visionAfterRevoke = afterRevoke.providers.find((p: { provider_key: string }) => p.provider_key === "google_vision_ocr");
    assert.equal(visionAfterRevoke.enabled, false);
    assert.equal(visionAfterRevoke.health_status, "unconfigured");
  });

  await t.test("T34-3: Dynamic RBAC (TASK-180) scopes OCR permissions cleanly without opening non-OCR domains", async () => {
    // Plain customer & inspector blocked
    await customer.fetch("/staff/admin/ocr/diagnostics", undefined, "GET", 403);
    await inspector.fetch("/staff/admin/ocr/diagnostics", undefined, "GET", 403);
    await inspector.fetch("/staff/admin/integrations?domain=ocr", undefined, "GET", 403);

    // Grant inspector a custom RBAC role with ocr.read + ocr.diagnose only (publish via independent second super_admin)
    const owner2Email = `w34-owner2-${randomUUID().slice(0, 6)}@qcw.test`;
    await transaction(async (db) => {
      const uid = randomUUID();
      await db.query("insert into users(id, display_name, locale, status) values($1, 'Owner Two', 'en', 'active')", [uid]);
      await db.query("insert into staff_roles(user_id, role) values($1, 'super_admin')", [uid]);
      const em = (
        await db.query<{ id: string }>(
          `insert into user_emails(user_id, original_email, normalized_email, verified_at, is_primary, login_enabled)
           values($1, $2::text, ($2::text)::citext, now(), true, true) returning id`,
          [uid, owner2Email],
        )
      ).rows[0];
      await addEmailOtpIdentity(db, uid, em.id);
    });
    const owner2 = await loginAs(owner2Email);

    const roleDiag = await admin.fetch("/staff/admin/rbac/roles", {
      role_code: `ocr_diag_${randomUUID().slice(0, 6)}`,
      display_name_zh: "OCR 诊断员",
      display_name_en: "OCR Diagnostician",
      permissions: ["ocr.read", "ocr.diagnose"],
    }, "POST", 201);
    await owner2.fetch(`/staff/admin/rbac/roles/${roleDiag.id}/publish`, {
      reason: "Publish custom OCR diagnostician role for Wave 34",
    });
    const inspRow = (await pool.query<{ id: string }>(
      "select user_id as id from user_emails where normalized_email = 'inspector@qcw.test'::citext",
    )).rows[0];
    await admin.fetch("/staff/admin/rbac/assignments", {
      user_id: inspRow.id,
      role_id: roleDiag.id,
      warehouse_scope: [],
    });
    await inspector.login("inspector@qcw.test");

    // Trigger a non-OCR Stripe validation event so P1-1 domain scoping on /staff/admin/integrations?domain=ocr is proven
    await admin.fetch("/staff/admin/integrations/stripe/validate", { environment: "sandbox" });

    const diagAllowed = await inspector.fetch("/staff/admin/ocr/diagnostics");
    assert.equal(diagAllowed.summary.manual_fallback_available, true);
    const hubAllowed = await inspector.fetch("/staff/admin/integrations?domain=ocr");
    assert.ok(hubAllowed.providers.some((p: { provider_key: string }) => p.provider_key === "paddle_ocr"));
    assert.equal(hubAllowed.providers.every((p: { domain: string }) => p.domain === "ocr"), true);
    assert.equal(
      hubAllowed.events.every((e: { provider_key: string }) =>
        ["paddle_ocr", "google_vision_ocr", "google_docai"].includes(e.provider_key),
      ),
      true,
      "OCR hub must never leak non-OCR domain events",
    );
    assert.equal(
      hubAllowed.providers.flatMap((p: { secrets?: unknown[] }) => p.secrets ?? []).every(
        (s: { provider_key?: string }) => !s.provider_key || ["paddle_ocr", "google_vision_ocr", "google_docai"].includes(s.provider_key),
      ),
      true,
    );

    const inspPerms = await inspector.fetch("/staff/me/effective-permissions");
    assert.equal(inspPerms.pc_navigation.admin_tabs.includes("/admin/integrations/ocr"), true);
    const revPerms = await reviewer.fetch("/staff/me/effective-permissions");
    assert.equal(revPerms.pc_navigation.admin_tabs.includes("/admin/integrations/ocr"), false);

    // Diagnostician still cannot configure OCR or access payment hub
    await inspector.fetch("/staff/admin/integrations/paddle_ocr", { config: { max_retries: 2 } }, "POST", 403);
    await inspector.fetch("/staff/admin/integrations?domain=payment", undefined, "GET", 403);
    await inspector.fetch("/staff/admin/integrations/stripe", { enabled: false }, "POST", 403);

    // Grant ocr.configure custom role -> allowed on OCR config, STILL blocked on Stripe & reviewer without ocr.configure blocked
    const roleCfg = await admin.fetch("/staff/admin/rbac/roles", {
      role_code: `ocr_cfg_${randomUUID().slice(0, 6)}`,
      display_name_zh: "OCR 配置管理员",
      display_name_en: "OCR Config Admin",
      permissions: ["ocr.read", "ocr.configure"],
    }, "POST", 201);
    await owner2.fetch(`/staff/admin/rbac/roles/${roleCfg.id}/publish`, {
      reason: "Publish custom OCR config role for Wave 34",
    });
    await admin.fetch("/staff/admin/rbac/assignments", {
      user_id: inspRow.id,
      role_id: roleCfg.id,
      warehouse_scope: [],
    });
    await inspector.login("inspector@qcw.test");

    await inspector.fetch("/staff/admin/integrations/paddle_ocr", { config: { max_retries: 2 } });
    await inspector.fetch("/staff/admin/integrations/paddle_ocr", { config: { max_retries: 1 } });
    await inspector.fetch("/staff/admin/integrations/stripe", { enabled: false }, "POST", 403);
    await reviewer.fetch("/staff/admin/integrations/paddle_ocr", { config: { max_retries: 2 } }, "POST", 403);
  });

  await t.test("T34-4: Disabling OCR reports disabled status cleanly while manual ordering continues unblocked (R02/R12/G09)", async () => {
    await admin.fetch("/staff/admin/integrations/paddle_ocr", { enabled: false, lifecycle_state: "disabled" });
    try {
      const statusOff = await customer.fetch("/me/ocr/status");
      assert.equal(statusOff.enabled, false);
      assert.equal(statusOff.manual_fallback_available, true);
      assert.equal(statusOff.reason_code, "OCR_DISABLED");

      const mId = await customer.uploadAttachment(samplePng, "image/png", "manual_fallback.png");
      await customer.fetch("/me/ocr/jobs", { media_id: mId, execute_now: true }, "POST", 503);

      // Customer manual order creation succeeds with zero OCR enabled
      const cat = await customer.fetch("/catalog");
      const offer = cat.offers.find(
        (o: { sku_code?: string; service?: string; rules?: { unit_cents?: number; maximum?: number } }) =>
          o.sku_code === "apparel-inspection-1" || (o.service === "inspection" && o.rules?.unit_cents != null && (o.rules.maximum ?? 1) >= 2),
      );
      assert(offer, "Expected active catalog offer for manual ordering without OCR");
      const manualOrder = await customer.replayHistoricalOrder("/orders", {
        lines: [{ category_id: offer.category_id, offer_id: offer.offer_id, quantity: 2 }],
      }, "POST", 201);
      assert.equal(manualOrder.state, "draft");
    } finally {
      await admin.fetch("/staff/admin/integrations/paddle_ocr", { enabled: true, lifecycle_state: "enabled" });
    }
    const statusOn = await customer.fetch("/me/ocr/status");
    assert.equal(statusOn.enabled, true);
  });

  await t.test("T34-5: TASK-186 private storage_objects OCR extraction (purpose=size_chart) & cross-tenant 403", async () => {
    const objId = randomUUID();
    const objKey = `org/${custOrgId}/size-chart-${objId}.png`;
    const sha = createHash("sha256").update(sizeChartPng).digest("hex");
    memoryObjects.set(objKey, { bytes: sizeChartPng, mime: "image/png" });

    await pool.query(
      `insert into storage_objects (
         id, storage_provider_key, bucket, object_key, org_id, owner_user_id, purpose,
         visibility, original_filename, declared_mime, detected_mime, size_bytes,
         expected_sha256, verified_sha256, status, created_by
       ) values ($1, 'mem-r2-wave34', 'qcw-private-wave34', $2, $3, $4, 'size_chart',
         'private', 'size-chart.png', 'image/png', 'image/png', $5, $6, $6, 'ready', $4)`,
      [objId, objKey, custOrgId, custUserId, sizeChartPng.length, sha],
    );

    await otherCustomer.fetch("/me/ocr/jobs", {
      storage_object_id: objId,
      purpose: "size_chart",
      execute_now: true,
    }, "POST", 403);

    const jobRes = await customer.fetch("/me/ocr/jobs", {
      storage_object_id: objId,
      purpose: "size_chart",
      execute_now: true,
    }, "POST", 201);
    assert.equal(jobRes.job.storage_object_id, objId);
    assert.equal(jobRes.job.purpose, "size_chart");
    assert.equal(["completed", "needs_review"].includes(jobRes.job.state), true);
    assert.ok(String(jobRes.job.raw_text).includes("SIZE CHART"));

    const auditCount = (
      await pool.query<{ n: number }>(
        "select count(*)::int as n from storage_access_audit where object_id = $1 and status = 'granted_ocr'",
        [objId],
      )
    ).rows[0].n;
    assert.equal(auditCount >= 1, true);
  });

  await t.test("T34-6: Provider daily rate-limit, monthly budget enforcement, and append-only ledger immutability", async () => {
    // 1) Provider daily_call_limit enforcement
    const usedToday = (
      await pool.query<{ n: number }>(
        `select count(*)::int as n from ocr_provider_usage_ledger
         where provider_key = 'paddle_ocr' and usage_day = (now() AT TIME ZONE 'UTC')::date
           and status in ('succeeded','needs_review','failed') and is_test = false`,
      )
    ).rows[0].n;
    await admin.fetch("/staff/admin/integrations/paddle_ocr", {
      config: { daily_call_limit: Math.max(1, usedToday) },
    });
    const pngLimit = await renderOrderPng(["Rate Limit Check Item Qty: 1", randomUUID()]);
    const mediaLimitId = await customer.uploadAttachment(pngLimit, "image/png", "rate_limit.png");
    const rlRes = await customer.fetch("/me/ocr/jobs", { media_id: mediaLimitId, execute_now: true }, "POST", 429);
    assert.equal(rlRes.error.code, "OCR_PROVIDER_RATE_LIMITED");
    await admin.fetch("/staff/admin/integrations/paddle_ocr", { config: { daily_call_limit: 500 } });

    // 2) Monthly budget block on paid provider + ledger immutability trigger (55000)
    await admin.fetch("/staff/admin/integrations/paddle_ocr", { enabled: false, lifecycle_state: "disabled" });
    await admin.fetch("/staff/admin/integrations/google_vision_ocr/secrets", {
      environment: "live",
      secret_name: "api_key",
      secret_value: "AIzaSyWave34BudgetCheckOnly9999",
    });
    await admin.fetch("/staff/admin/integrations/google_vision_ocr", {
      enabled: true,
      lifecycle_state: "enabled",
      config: { free_tier_units_monthly: 0, monthly_budget_usd: 0, unit_price_per_1k_usd: 1.5 },
    });
    const pngBudget = await renderOrderPng(["Budget Cap Item Qty: 1", randomUUID()]);
    const mediaBudgetId = await customer.uploadAttachment(pngBudget, "image/png", "budget_cap.png");
    const budgetRes = await customer.fetch("/me/ocr/jobs", { media_id: mediaBudgetId, execute_now: true }, "POST", 429);
    assert.equal(budgetRes.error.code, "OCR_BUDGET_EXCEEDED");

    // Immutability check on ocr_provider_usage_ledger
    const ledgerRow = (
      await pool.query<{ id: string }>(
        "select id from ocr_provider_usage_ledger where status in ('blocked_budget','blocked_rate_limit') order by created_at desc limit 1",
      )
    ).rows[0];
    assert(ledgerRow, "Expected blocked ledger row recorded out-of-band");
    await assert.rejects(
      pool.query("update ocr_provider_usage_ledger set status = 'succeeded' where id = $1", [ledgerRow.id]),
      (err: { code?: string }) => err.code === "55000",
    );
    await assert.rejects(
      pool.query("delete from ocr_provider_usage_ledger where id = $1", [ledgerRow.id]),
      (err: { code?: string }) => err.code === "55000",
    );

    // Restore defaults cleanly
    await admin.fetch("/staff/admin/integrations/google_vision_ocr/secrets/revoke", {
      environment: "live",
      secret_name: "api_key",
    });
    await admin.fetch("/staff/admin/integrations/paddle_ocr", { enabled: true, lifecycle_state: "enabled" });
  });

  await t.test("T34-7: Worker pool isolation (TASK-238A), admin cancel/retry & sanitized diagnostics", async () => {
    const asyncPng = await renderOrderPng(["1688 Async Pool Hoodie Gray L SKU:POOL-1 Qty: 3", randomUUID()]);
    const asyncMediaId = await customer.uploadAttachment(asyncPng, "image/png", "pool_async.png");
    const queued = await customer.fetch("/me/ocr/jobs", { media_id: asyncMediaId, execute_now: false }, "POST", 201);
    assert.equal(queued.job.state, "queued");

    // Also queue a business event that must NOT be starved by OCR queue
    const highPrioOutbox = (
      await pool.query<{ id: string }>(
        `insert into outbox_events(type, payload)
         values('ticket.reply', '{"source":"wave34_priority_probe"}'::jsonb)
         returning id`,
      )
    ).rows[0];

    // First workOnce() tick drains businessEvents BEFORE ocr.extract!
    const ranHigh = await workOnce();
    assert.equal(ranHigh, true);
    const highAfterOne = (await pool.query<{ processed_at: string | null }>("select processed_at from outbox_events where id = $1", [highPrioOutbox.id])).rows[0];
    assert.ok(highAfterOne.processed_at, "Critical business event must execute before queued ocr.extract");
    const ocrStillQueued = await customer.fetch(`/me/ocr/jobs/${queued.job.id}`);
    assert.equal(ocrStillQueued.job.state, "queued");

    // Next ticks execute ocr.extract in isolated media_processing pool cleanly
    while (await workOnce()) { /* drain remaining outbox */ }
    const ocrDone = await customer.fetch(`/me/ocr/jobs/${queued.job.id}`);
    assert.equal(["completed", "needs_review"].includes(ocrDone.job.state), true);
    assert.equal(typeof QUEUE_EXECUTION_POOLS.media_processing.maxConcurrency, "number");

    // Admin cancel on a queued job + retry on failed job + sanitized diagnostics
    const cancelPng = await renderOrderPng(["Cancel Probe Item Qty: 1", randomUUID()]);
    const cancelMediaId = await customer.uploadAttachment(cancelPng, "image/png", "cancel_probe.png");
    const toCancel = await customer.fetch("/me/ocr/jobs", { media_id: cancelMediaId, execute_now: false }, "POST", 201);
    const cancelled = await admin.fetch(`/staff/admin/ocr/jobs/${toCancel.job.id}/cancel`, {
      reason: "Operator aborted duplicate batch",
    });
    assert.equal(cancelled.job.state, "canceled");

    // Verify Phase 2 failure recovery in runOcrJobIsolated never leaves rows stuck in 'processing' (P1-2 regression)
    const badObjId = randomUUID();
    const badKey = `org/${custOrgId}/tampered-${badObjId}.png`;
    const tamperedBytes = await renderOrderPng(["Tampered Async Probe Qty: 1", randomUUID()]);
    const expectedGoodSha = createHash("sha256").update(tamperedBytes).digest("hex");
    // Store different bytes under badKey than expectedGoodSha so readSourceBytesFromLocator throws STORAGE_DIGEST_MISMATCH
    memoryObjects.set(badKey, { bytes: Buffer.from("corrupted-bytes-mismatch"), mime: "image/png" });
    await pool.query(
      `insert into storage_objects (
         id, storage_provider_key, bucket, object_key, org_id, owner_user_id, purpose,
         visibility, original_filename, declared_mime, detected_mime, size_bytes,
         expected_sha256, verified_sha256, status, created_by
       ) values ($1, 'mem-r2-wave34', 'qcw-private-wave34', $2, $3, $4, 'purchase_evidence',
         'private', 'tampered.png', 'image/png', 'image/png', $5, $6, $6, 'ready', $4)`,
      [badObjId, badKey, custOrgId, custUserId, tamperedBytes.length, expectedGoodSha],
    );
    const badJob = await customer.fetch("/me/ocr/jobs", { storage_object_id: badObjId, execute_now: false }, "POST", 201);
    while (await workOnce()) { /* drain failed isolated job */ }
    const recoveredBad = await customer.fetch(`/me/ocr/jobs/${badJob.job.id}`);
    assert.equal(recoveredBad.job.state, "failed");
    assert.equal(recoveredBad.job.error_code, "STORAGE_DIGEST_MISMATCH");
    assert.equal(recoveredBad.job.diagnostics?.recovered_from, "processing");
    const stuckProcessing = (await pool.query<{ n: number }>("select count(*)::int as n from ocr_jobs where state = 'processing'")).rows[0].n;
    assert.equal(stuckProcessing, 0);

    // Verify diagnostics aggregates cleanly and exposes zero plaintext secrets or raw OCR text
    const diag = await admin.fetch("/staff/admin/ocr/diagnostics");
    assert.equal(diag.summary.ocr_available, true);
    assert.equal(diag.summary.manual_fallback_available, true);
    assert.ok(Array.isArray(diag.error_breakdown_7d));
    const serialized = JSON.stringify(diag);
    assert.equal(serialized.includes("SIZE CHART"), false);
    assert.equal(serialized.includes("AIzaSyWave34"), false);
  });
});
