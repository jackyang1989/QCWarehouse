import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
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
const appOrigin = new URL(process.env.APP_URL ?? "http://localhost:3000").origin;

const { handle } = await import("../packages/core/http");
const { pool, transaction } = await import("../packages/db");
const {
  assertNoBusinessToolsInPayload,
  registerTestAllowedAiEndpointOrigin,
} = await import("../packages/core/ai-adapter");
const { reserveAiBudgetAtomic } = await import("../packages/core/ai-service");

function sha256(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

type MockMode =
  | "ok"
  | "compatible_no_models"
  | "redirect_302"
  | "auth_401"
  | "rate_429"
  | "refused"
  | "truncated"
  | "malformed_json"
  | "dropped_placeholder"
  | "slow_timeout";

let mockMode: MockMode = "ok";
let mockUpstreamCalls = 0;

const aiServer = createServer(async (req: IncomingMessage, res: ServerResponse) => {
  mockUpstreamCalls += 1;
  const url = new URL(req.url ?? "/", "http://127.0.0.1");
  const chunks: Buffer[] = [];
  for await (const c of req) chunks.push(c as Buffer);
  const rawBody = Buffer.concat(chunks).toString("utf8");
  const body = rawBody ? (JSON.parse(rawBody) as Record<string, any>) : {};

  if (mockMode === "redirect_302") {
    res.writeHead(302, { location: "https://evil.example/steal-key" });
    res.end();
    return;
  }
  if (mockMode === "auth_401") {
    res.writeHead(401, { "content-type": "application/json", "x-request-id": "req_auth_fail" });
    res.end(JSON.stringify({ error: { message: "Invalid API key" } }));
    return;
  }
  if (mockMode === "rate_429") {
    res.writeHead(429, { "content-type": "application/json", "x-request-id": "req_429" });
    res.end(JSON.stringify({ error: { message: "Rate limit reached" } }));
    return;
  }
  if (mockMode === "slow_timeout") {
    await new Promise((r) => setTimeout(r, 1300));
    if (!res.writableEnded) {
      res.writeHead(200, { "content-type": "application/json" });
      res.end("{}");
    }
    return;
  }

  if (req.method === "GET" && url.pathname.endsWith("/models")) {
    if (mockMode === "compatible_no_models") {
      res.writeHead(404, { "content-type": "application/json", "x-request-id": "req_nomodels" });
      res.end(JSON.stringify({ error: { message: "Not found" } }));
      return;
    }
    res.writeHead(200, { "content-type": "application/json", "x-request-id": "req_models_ok" });
    res.end(
      JSON.stringify({
        object: "list",
        data: [
          { id: "gpt-4o-mini", owned_by: "openai" },
          { id: "gpt-4.1-mini", owned_by: "openai" },
        ],
      }),
    );
    return;
  }

  if (req.method === "POST" && url.pathname.endsWith("/responses")) {
    const outPayload = {
      items: [
        {
          field_id: "synthetic_1",
          target_locale: "zh-CN",
          translated_text:
            mockMode === "dropped_placeholder"
              ? "腋下缝线下移 2.5 cm 平铺量测胸宽，缝线未断裂。"
              : "量测样品 {sample_code} 腋下缝线下移 2.5 cm 平铺胸宽，缝线未断裂。",
          status: "translated",
          warnings: [],
        },
      ],
    };

    if (mockMode === "refused") {
      res.writeHead(200, { "content-type": "application/json", "x-request-id": "req_refuse" });
      res.end(
        JSON.stringify({
          id: "resp_refuse",
          model: "gpt-4o-mini-2024-07-18",
          output: [{ content: [{ type: "refusal", refusal: "Refused by safety policy." }] }],
          usage: { input_tokens: 40, output_tokens: 12 },
        }),
      );
      return;
    }
    if (mockMode === "truncated") {
      res.writeHead(200, { "content-type": "application/json", "x-request-id": "req_trunc" });
      res.end(
        JSON.stringify({
          id: "resp_trunc",
          model: "gpt-4o-mini-2024-07-18",
          status: "incomplete",
          incomplete_details: { reason: "max_output_tokens" },
          output: [{ content: [{ type: "output_text", text: "{\"items\":" }] }],
          usage: { input_tokens: 40, output_tokens: 100 },
        }),
      );
      return;
    }

    res.writeHead(200, { "content-type": "application/json", "x-request-id": "req_resp_ok" });
    res.end(
      JSON.stringify({
        id: "resp_123",
        model: `${String(body.model ?? "gpt-4o-mini")}-2025-04-14`,
        status: "completed",
        output: [
          {
            content: [
              {
                type: "output_text",
                text: mockMode === "malformed_json" ? "{bad json" : JSON.stringify(outPayload),
              },
            ],
          },
        ],
        usage: {
          input_tokens: 120,
          output_tokens: 45,
          input_tokens_details: { cached_tokens: 20 },
        },
      }),
    );
    return;
  }

  if (req.method === "POST" && url.pathname.endsWith("/chat/completions")) {
    const outPayload = {
      items: [
        {
          field_id: "synthetic_1",
          target_locale: "zh-CN",
          translated_text: "兼容模型译文：量测样品 {sample_code} 平铺胸宽。",
          status: "translated",
          warnings: [],
        },
      ],
    };
    res.writeHead(200, { "content-type": "application/json", "x-request-id": "req_chat_ok" });
    res.end(
      JSON.stringify({
        id: "chatcmpl_123",
        model: String(body.model ?? "qwen2.5-72b-instruct"),
        choices: [
          {
            index: 0,
            finish_reason: mockMode === "refused" ? "content_filter" : mockMode === "truncated" ? "length" : "stop",
            message: {
              role: "assistant",
              content: mockMode === "malformed_json" ? "not json" : JSON.stringify(outPayload),
            },
          },
        ],
        usage: { prompt_tokens: 100, completion_tokens: 35 },
      }),
    );
    return;
  }

  res.writeHead(404);
  res.end();
});

class Client {
  private jar = new Map<string, string>();
  async fetch(
    path: string,
    body?: unknown,
    method = body === undefined ? "GET" : "POST",
    expected = 200,
    key = randomUUID(),
  ) {
    const csrf = this.jar.get("qcw_csrf");
    const req = new Request(`${appOrigin}/api/v1${path}`, {
      method,
      headers: {
        cookie: [...this.jar].map(([k, v]) => `${k}=${v}`).join("; "),
        ...(method !== "GET"
          ? {
              origin: appOrigin,
              "Idempotency-Key": key,
              ...(csrf ? { "x-csrf-token": csrf } : {}),
              "content-type": "application/json",
            }
          : {}),
      },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
    const res = await handle(req, path.split("?")[0]);
    for (const c of res.headers.getSetCookie()) {
      const m = c.match(/^([^=]+)=([^;]*)/);
      if (m) this.jar.set(m[1], m[2]);
    }
    const data = await res.json();
    assert.equal(
      res.status,
      expected,
      `${method} ${path} -> expected ${expected}, got ${res.status}: ${JSON.stringify(data)}`,
    );
    return data;
  }
  async loginWithMfa(email: string) {
    const otp = await this.fetch("/auth/otp/request", { email }, "POST", 202);
    const out = await this.fetch("/auth/otp/verify", { challenge_id: otp.challenge_id, code: otp.demo_code });
    const cookie = this.jar.get("session");
    if (cookie) {
      await pool.query("update sessions set mfa_at = now() where token_hash = $1", [sha256(cookie)]);
    }
    return out;
  }
  getCookie(name: string) {
    return this.jar.get(name);
  }
}

let aiOrigin = "";

before(async () => {
  await new Promise<void>((resolve) => aiServer.listen(0, "127.0.0.1", resolve));
  const addr = aiServer.address();
  assert(addr && typeof addr === "object");
  aiOrigin = `http://127.0.0.1:${addr.port}`;
  registerTestAllowedAiEndpointOrigin(aiOrigin);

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
    ["receiving", "inspector", "reviewer", "finance", "admin", "customer"].map((n) => `${n}@qcw.test`),
  ]);

  // Create second super_admin for SoD approval tests
  const admin2Id = randomUUID();
  const admin2EmailId = randomUUID();
  await pool.query("insert into users(id, display_name, status) values($1, 'Second Super Admin', 'active')", [
    admin2Id,
  ]);
  await pool.query(
    "insert into user_emails(id, user_id, original_email, normalized_email, is_primary, verified_at, login_enabled) values($1,$2,$3,$4,true,now(),true)",
    [admin2EmailId, admin2Id, "admin2.ai@qcw.test", "admin2.ai@qcw.test"],
  );
  await pool.query(
    "insert into auth_identities(user_id, provider, issuer, subject, status, linked_at, email_id) values($1,'email_otp','qcwarehouse',($2::uuid)::text,'active',now(),$2)",
    [admin2Id, admin2EmailId],
  );
  await pool.query("insert into staff_roles(user_id, role) values($1, 'super_admin')", [admin2Id]);
  await pool.query(
    "insert into staff_profiles(user_id, employee_no, work_email, employment_status, account_security_status) values($1, 'EMP-AI2', 'admin2.ai@qcw.test', 'active', 'active')",
    [admin2Id],
  );
});

after(async () => {
  registerTestAllowedAiEndpointOrigin(null);
  await new Promise<void>((resolve) => aiServer.close(() => resolve()));
  await pool.end();
});

test("PKG-3 Wave 18 (TASK-191): AI providers, encrypted secrets, capability probes, SoD, SSRF & atomic budget ledger", async (suite) => {
  const admin1 = new Client();
  await admin1.loginWithMfa("admin@qcw.test");
  const admin2 = new Client();
  await admin2.loginWithMfa("admin2.ai@qcw.test");
  const finance = new Client();
  await finance.loginWithMfa("finance@qcw.test");
  const reviewer = new Client();
  await reviewer.loginWithMfa("reviewer@qcw.test");
  const inspector = new Client();
  await inspector.loginWithMfa("inspector@qcw.test");
  const receiving = new Client();
  await receiving.loginWithMfa("receiving@qcw.test");
  const customer = new Client();
  await customer.loginWithMfa("customer@qcw.test");

  await suite.test("A01: SSRF, non-HTTPS, official host pin, capability sandbox, 302 redirect & secret rotation hygiene", async () => {
    // Reject bad URLs, non-official openai host, incompatible responses proto, and forbidden business tool capability
    const badPayloads = [
      {
        instance_key: "bad-http",
        display_name: "Bad HTTP",
        adapter_type: "openai_compatible",
        base_url: "http://evil.example.com/v1",
        expectedCode: "AI_ENDPOINT_UNSAFE",
        expectedStatus: 422,
      },
      {
        instance_key: "bad-metadata",
        display_name: "Bad Metadata",
        adapter_type: "openai_compatible",
        base_url: "https://169.254.169.254/latest/meta-data",
        expectedCode: "AI_ENDPOINT_UNSAFE",
        expectedStatus: 422,
      },
      {
        instance_key: "bad-official-host",
        display_name: "Spoofed Official",
        adapter_type: "openai_official",
        base_url: "https://fake-openai.example.com/v1",
        expectedCode: "AI_ENDPOINT_UNSAFE",
        expectedStatus: 422,
      },
      {
        instance_key: "bad-compat-proto",
        display_name: "Bad Compat Proto",
        adapter_type: "openai_compatible",
        api_protocol: "openai_responses",
        base_url: `${aiOrigin}/v1`,
        expectedCode: "AI_PROTOCOL_UNSUPPORTED",
        expectedStatus: 422,
      },
      {
        instance_key: "bad-tool-cap",
        display_name: "Tool Grant Attempt",
        adapter_type: "openai_compatible",
        base_url: `${aiOrigin}/v1`,
        requested_capabilities: ["language_translation_only", "business_db_write"],
        expectedCode: "AI_BUSINESS_TOOL_FORBIDDEN",
        expectedStatus: 403,
      },
    ];

    for (const p of badPayloads) {
      const res = await admin1.fetch(
        "/staff/admin/ai/instances",
        {
          instance_key: p.instance_key,
          display_name: p.display_name,
          adapter_type: p.adapter_type,
          api_protocol: p.api_protocol,
          environment: "test",
          base_url: p.base_url,
          data_region_policy: "US No-Training",
          allowed_purposes: ["KNOWLEDGE_TRANSLATION_DRAFT"],
          requested_capabilities: p.requested_capabilities ?? ["language_translation_only"],
        },
        "POST",
        p.expectedStatus,
      );
      assert.equal(res.error.code, p.expectedCode);
    }

    assert.throws(
      () => assertNoBusinessToolsInPayload({ model: "gpt-4o-mini", tools: [{ type: "function" }] }),
      (err: any) => err?.code === "AI_BUSINESS_TOOL_FORBIDDEN" && err?.status === 403,
    );

    // Probing without secret fails honestly (409 AI_SECRET_MISSING), then 302 redirect is rejected
    const created = await admin1.fetch(
      "/staff/admin/ai/instances",
      {
        instance_key: "redirect-probe-inst",
        display_name: "Redirect Test",
        adapter_type: "openai_compatible",
        api_protocol: "openai_chat_completions",
        environment: "test",
        base_url: `${aiOrigin}/v1`,
        data_region_policy: "CN Controlled",
        allowed_purposes: ["KNOWLEDGE_TRANSLATION_DRAFT"],
      },
      "POST",
      201,
    );
    const redirId = created.instance.id as string;
    assert.equal(created.instance.last_health_status, "unconfigured");

    const noKeyProbe = await admin1.fetch(`/staff/admin/ai/instances/${redirId}/probe`, {}, "POST", 409);
    assert.equal(noKeyProbe.error.code, "AI_SECRET_MISSING");

    const secretRaw = "sk-test-super-secret-value-99887766";
    const secSaved = await admin1.fetch(
      `/staff/admin/ai/instances/${redirId}/secrets`,
      { secret_name: "api_key", secret_value: secretRaw },
      "POST",
      201,
    );
    assert.doesNotMatch(JSON.stringify(secSaved), /super-secret-value/);

    const ov = await admin1.fetch("/staff/admin/ai/overview", undefined, "GET", 200);
    assert.doesNotMatch(JSON.stringify(ov), /super-secret-value/);

    mockMode = "redirect_302";
    const redirRes = await admin1.fetch(`/staff/admin/ai/instances/${redirId}/probe`, {}, "POST", 422);
    assert.equal(redirRes.error.code, "AI_REDIRECT_FORBIDDEN");
    mockMode = "ok";
  });

  let officialModelId = "";
  let compatInstId = "";
  let compatModelId = "";

  await suite.test("A02: OpenAI Official + Compatible lifecycle, manual model fallback, immutable rate versions, MFA & SoD", async () => {
    // MFA required on secret save
    const admin1SessionHash = sha256(admin1.getCookie("session")!);
    await pool.query("update sessions set mfa_at = null where token_hash = $1", [admin1SessionHash]);

    const official = await admin1.fetch(
      "/staff/admin/ai/instances",
      {
        instance_key: "openai-official-prod-1",
        display_name: "OpenAI Commercial Prod",
        adapter_type: "openai_official",
        api_protocol: "openai_responses",
        environment: "production",
        base_url: `${aiOrigin}/v1`,
        data_region_policy: "US Commercial ZDR Eligible",
        allowed_purposes: ["KNOWLEDGE_TRANSLATION_DRAFT", "REPORT_TEXT_LOCALIZE"],
        daily_budget_cents: 500,
        monthly_budget_cents: 5000,
      },
      "POST",
      201,
    );
    const officialId = official.instance.id as string;

    const mfaRequired = await admin1.fetch(
      `/staff/admin/ai/instances/${officialId}/secrets`,
      { secret_name: "api_key", secret_value: "sk-live-test-key-abcdef123456" },
      "POST",
      403,
    );
    assert.equal(mfaRequired.error.code, "STAFF_REAUTH_REQUIRED");
    await pool.query("update sessions set mfa_at = now() where token_hash = $1", [admin1SessionHash]);

    await admin1.fetch(
      `/staff/admin/ai/instances/${officialId}/secrets`,
      { secret_name: "api_key", secret_value: "sk-live-test-key-abcdef123456" },
      "POST",
      201,
    );

    const probed = await admin1.fetch(`/staff/admin/ai/instances/${officialId}/probe`, {}, "POST", 200);
    assert.equal(probed.instance.status, "tested");
    assert.equal(probed.instance.last_health_status, "verified");

    // Self-approval blocked (SoD); admin2 approves cleanly
    const selfApprove = await admin1.fetch(`/staff/admin/ai/instances/${officialId}/approve`, {}, "POST", 403);
    assert.equal(selfApprove.error.code, "SOD_VIOLATION");
    const approvedInst = await admin2.fetch(`/staff/admin/ai/instances/${officialId}/approve`, {}, "POST", 200);
    assert.equal(approvedInst.instance.status, "approved");

    // Sync /models from official mock
    const synced = await admin1.fetch(`/staff/admin/ai/instances/${officialId}/models/sync`, {}, "POST", 200);
    assert.equal(synced.supported, true);
    assert.equal(synced.inserted_count, 2);
    officialModelId = synced.models.find((m: any) => m.requested_model_id === "gpt-4o-mini").id;

    // Production instance requires approved rate before test/execution
    const noRateFail = await admin1.fetch(`/staff/admin/ai/models/${officialModelId}/test`, {}, "POST", 409);
    assert.equal(noRateFail.error.code, "AI_RATE_UNCONFIGURED_FOR_PRODUCTION");

    const rateRes = await admin1.fetch(
      `/staff/admin/ai/models/${officialModelId}/rates`,
      {
        currency: "USD",
        input_micros_per_1k_tokens: 150,
        output_micros_per_1k_tokens: 600,
        cached_input_micros_per_1k_tokens: 75,
        rate_source: "official_schedule",
      },
      "POST",
      201,
    );
    const rateId = rateRes.rate.id as string;

    // Rate version immutability enforced at DB trigger level
    await assert.rejects(
      () => pool.query("update ai_model_rate_versions set input_micros_per_1k_tokens = 1 where id = $1", [rateId]),
      /AI_RATE_VERSION_IMMUTABLE/,
    );
    await assert.rejects(
      () => pool.query("delete from ai_model_rate_versions where id = $1", [rateId]),
      /AI_RATE_VERSION_IMMUTABLE/,
    );

    // Model cannot be approved until synthetic structured test passes
    const untestedApprove = await admin2.fetch(`/staff/admin/ai/models/${officialModelId}/approve`, {}, "POST", 409);
    assert.equal(untestedApprove.error.code, "AI_MODEL_NOT_VERIFIED");

    const syntheticKey = randomUUID();
    const callsBeforeSynth = mockUpstreamCalls;
    const tested = await admin1.fetch(
      `/staff/admin/ai/models/${officialModelId}/test`,
      { target_locale: "zh-CN" },
      "POST",
      200,
      syntheticKey,
    );
    assert.equal(tested.ok, true);
    assert.match(tested.model.observed_model_snapshot, /gpt-4o-mini-2025-04-14/);
    assert.match(tested.synthetic_output[0].translated_text, /\{sample_code\}/);
    assert.equal(tested.invocation.provider_request_id, "req_resp_ok");
    assert.equal(mockUpstreamCalls, callsBeforeSynth + 1);

    // P1 #1 regression: Idempotency-Key replay avoids duplicate upstream call & cost, while payload change rejects 409
    const replayedTest = await admin1.fetch(
      `/staff/admin/ai/models/${officialModelId}/test`,
      { target_locale: "zh-CN" },
      "POST",
      200,
      syntheticKey,
    );
    assert.equal(replayedTest.invocation.id, tested.invocation.id);
    assert.equal(mockUpstreamCalls, callsBeforeSynth + 1);

    const idemConflict = await admin1.fetch(
      `/staff/admin/ai/models/${officialModelId}/test`,
      { target_locale: "en-US" },
      "POST",
      409,
      syntheticKey,
    );
    assert.equal(idemConflict.error.code, "IDEMPOTENCY_CONFLICT");

    const approvedModel = await admin2.fetch(`/staff/admin/ai/models/${officialModelId}/approve`, {}, "POST", 200);
    assert.equal(approvedModel.model.approved, true);

    // OpenAI Compatible without /models support -> honest probe & manual exact model registration
    mockMode = "compatible_no_models";
    const compat = await admin1.fetch(
      "/staff/admin/ai/instances",
      {
        instance_key: "compat-chat-test",
        display_name: "Compatible Studio",
        adapter_type: "openai_compatible",
        api_protocol: "openai_chat_completions",
        environment: "test",
        base_url: `${aiOrigin}/v1`,
        data_region_policy: "SG Isolated",
        allowed_purposes: ["KNOWLEDGE_TRANSLATION_DRAFT"],
        timeout_ms: 1000,
        daily_budget_cents: 25,
        monthly_budget_cents: 100,
      },
      "POST",
      201,
    );
    compatInstId = compat.instance.id as string;
    await admin1.fetch(
      `/staff/admin/ai/instances/${compatInstId}/secrets`,
      { secret_name: "api_key", secret_value: "sk-compat-test-key-001122" },
      "POST",
      201,
    );

    const compatProbe = await admin1.fetch(`/staff/admin/ai/instances/${compatInstId}/probe`, {}, "POST", 200);
    assert.equal(compatProbe.probe.modelListSupported, false);
    assert.equal(compatProbe.probe.errorCode, "AI_MODEL_LIST_UNSUPPORTED");

    const compatSync = await admin1.fetch(`/staff/admin/ai/instances/${compatInstId}/models/sync`, {}, "POST", 200);
    assert.equal(compatSync.supported, false);
    assert.equal(compatSync.models.length, 0);

    const manual = await admin1.fetch(
      `/staff/admin/ai/instances/${compatInstId}/models`,
      { requested_model_id: "qwen2.5-72b-instruct", supports_structured_output: false, supports_json_object: true },
      "POST",
      201,
    );
    compatModelId = manual.model.id as string;
    const compatTest = await admin1.fetch(`/staff/admin/ai/models/${compatModelId}/test`, {}, "POST", 200);
    assert.equal(compatTest.ok, true);
    assert.match(compatTest.synthetic_output[0].translated_text, /\{sample_code\}/);
    mockMode = "ok";

    // Rotating API key resets instance health back to unknown/draft requiring re-probe
    await admin1.fetch(
      `/staff/admin/ai/instances/${officialId}/secrets`,
      { secret_name: "api_key", secret_value: "sk-live-rotated-key-999999" },
      "POST",
      201,
    );
    const afterRotate = await admin1.fetch("/staff/admin/ai/overview", undefined, "GET", 200);
    const rotatedRow = afterRotate.instances.find((x: any) => x.id === officialId);
    assert.equal(rotatedRow.last_health_status, "unknown");
    assert.equal(rotatedRow.status, "draft");

    // P2 #2 regression: cannot approve model when parent instance is inactive (draft/disabled/archived)
    const inactiveParentApprove = await admin2.fetch(`/staff/admin/ai/models/${officialModelId}/approve`, {}, "POST", 409);
    assert.equal(inactiveParentApprove.error.code, "AI_INSTANCE_NOT_ACTIVE");
  });

  await suite.test("A03: PII outbound block, upstream failure classification & timeout_unknown null cost", async () => {
    const callsBeforePii = mockUpstreamCalls;
    const piiBlocked = await admin1.fetch(
      `/staff/admin/ai/models/${officialModelId}/test`,
      { source_text: "Customer paid with sk_live_secret1234567890abcd on card." },
      "POST",
      422,
    );
    assert.equal(piiBlocked.error.code, "UNSAFE_OUTBOUND_AI_PAYLOAD");
    assert.equal(mockUpstreamCalls, callsBeforePii, "PII rejection must occur before upstream fetch");

    for (const [mode, expectedInvStatus, expectedCode] of [
      ["auth_401", "failed", "AI_AUTH_FAILED"],
      ["rate_429", "failed", "AI_RATE_OR_QUOTA_LIMITED"],
      ["refused", "refused", "AI_CONTENT_REFUSED"],
      ["truncated", "truncated", "AI_OUTPUT_TRUNCATED"],
      ["malformed_json", "invalid_output", "AI_OUTPUT_MALFORMED"],
      ["dropped_placeholder", "invalid_output", "AI_OUTPUT_PLACEHOLDER_BROKEN"],
    ] as const) {
      mockMode = mode;
      const out = await admin1.fetch(`/staff/admin/ai/models/${officialModelId}/test`, {}, "POST", 200);
      assert.equal(out.ok, false);
      assert.equal(out.invocation.status, expectedInvStatus);
      assert.equal(out.invocation.error_code, expectedCode);
      if (mode === "dropped_placeholder") {
        // P2 #1 regression: invalid output preserves HTTP 200 reqId & billable tokens instead of resetting to cache_zero
        assert.equal(out.invocation.provider_request_id, "req_resp_ok");
        assert.equal(out.invocation.input_tokens, 120);
        assert.equal(out.invocation.cost_status, "estimated");
      }
    }

    // Timeout produces unknown_pending with cost_cents === null (NEVER fake 0)
    mockMode = "slow_timeout";
    const timedOut = await admin1.fetch(`/staff/admin/ai/models/${compatModelId}/test`, {}, "POST", 200);
    assert.equal(timedOut.ok, false);
    assert.equal(timedOut.invocation.status, "timeout_unknown");
    assert.equal(timedOut.invocation.cost_status, "unknown_pending");
    assert.equal(timedOut.invocation.cost_cents, null);
    mockMode = "ok";
  });

  await suite.test("A04: concurrent atomic budget reservation prevents overspend under parallel contention", async () => {
    // Keep prior unknown_pending reservations intact and set daily_budget_cents = existing + 25c (fits 2x10c, blocks 4x10c)
    await pool.query(
      "update ai_budget_reservations set status = 'released', settled_cents = 0 where instance_id = $1 and status = 'reserved'",
      [compatInstId],
    );
    const existingUsed = (
      await pool.query<{ s: number }>(
        "select coalesce(sum(reserved_cents), 0)::int as s from ai_budget_reservations where instance_id = $1 and status in ('reserved', 'unknown_pending')",
        [compatInstId],
      )
    ).rows[0]!.s;
    await pool.query("update ai_provider_instances set daily_budget_cents = $2, monthly_budget_cents = $3 where id = $1", [
      compatInstId,
      existingUsed + 25,
      existingUsed + 100,
    ]);

    const adminUser = (
      await pool.query<{ user_id: string }>(
        "select user_id from user_emails where normalized_email = 'admin@qcw.test'",
      )
    ).rows[0]!;

    const concurrent = await Promise.all(
      Array.from({ length: 6 }, (_, idx) =>
        transaction((db) =>
          reserveAiBudgetAtomic(db, {
            reservationKey: `conc-real-${idx}-${randomUUID()}`,
            instanceId: compatInstId,
            modelId: compatModelId,
            rateVersionId: null,
            purposeCode: "KNOWLEDGE_TRANSLATION_DRAFT",
            estimatedCents: 10,
            actorUserId: adminUser.user_id,
          }),
        ).catch((err) => ({ rejectedCode: err?.code as string })),
      ),
    );

    const successes = concurrent.filter((r): r is { id: string; reserved_cents: number } => "id" in r);
    const rejections = concurrent.filter((r): r is { rejectedCode: string } => "rejectedCode" in r);
    assert.equal(successes.length, 2, `Expected 2/6 reservations within 25c headroom, got ${JSON.stringify(concurrent)}`);
    assert.equal(rejections.length, 4);
    for (const rej of rejections) {
      assert.equal(rej.rejectedCode, "AI_BUDGET_EXCEEDED");
    }

    const totalReserved = (
      await pool.query<{ s: number }>(
        "select coalesce(sum(reserved_cents), 0)::int as s from ai_budget_reservations where instance_id = $1 and status in ('reserved', 'unknown_pending')",
        [compatInstId],
      )
    ).rows[0]!.s;
    assert.equal(totalReserved, existingUsed + 20);
  });

  await suite.test("A04b: policy edits preserve omitted protections, reject dead scopes, and expose the same ledger warning", async () => {
    const endpoint = "/staff/admin/ai/budget-policies";
    const scope = {scope_type:"instance",scope_key:compatInstId,period_type:"daily",hard_limit_cents:100};
    const created = await admin1.fetch(endpoint, {...scope,warn_threshold_pct:1,max_single_call_cents:2}, "POST", 200);
    assert.equal(created.policy.max_single_call_cents, 2);
    const edited = await admin1.fetch(endpoint, {...scope,hard_limit_cents:120}, "POST", 200);
    assert.equal(edited.policy.warn_threshold_pct, 1);
    assert.equal(edited.policy.max_single_call_cents, 2);
    for (const [scope_type,scope_key] of [["global","wrong"],["instance",randomUUID()],["purpose","NOT_A_PURPOSE"]]) {
      const invalid = await admin1.fetch(endpoint, {...scope,scope_type,scope_key}, "POST", 422);
      assert.equal(invalid.error.code, "AI_BUDGET_SCOPE_INVALID");
    }
    const overview = await finance.fetch("/staff/admin/ai/overview", undefined, "GET", 200);
    const policy = overview.budget_policies.find((row: {id:string}) => row.id === edited.policy.id);
    assert(Number(policy.used_cents) >= 20);
    assert.equal(policy.warning_active, true);
    const account = (await pool.query<{user_id:string}>("select user_id from user_emails where normalized_email = 'admin@qcw.test'")).rows[0]!;
    await assert.rejects(transaction(db => reserveAiBudgetAtomic(db, {
      reservationKey:`scoped-cap-${randomUUID()}`,instanceId:compatInstId,modelId:compatModelId,rateVersionId:null,
      purposeCode:"KNOWLEDGE_TRANSLATION_DRAFT",estimatedCents:3,actorUserId:account.user_id,
    })), (error: unknown) => (error as {code?:string}).code === "AI_BUDGET_EXCEEDED" && String((error as Error).message).includes("max_single_call"));
    const cleared = await admin1.fetch(endpoint, {...scope,max_single_call_cents:null,approved:false}, "POST", 200);
    assert.equal(cleared.policy.max_single_call_cents,null);
    assert.equal(cleared.policy.warn_threshold_pct,1);
  });

  await suite.test("A05: RBAC matrix, read-only finance/reviewer separation, reconciliation & cost integrity", async () => {
    // Customer & warehouse receiver forbidden even from read-only overview
    for (const deniedClient of [customer, receiving]) {
      const d = await deniedClient.fetch("/staff/admin/ai/overview", undefined, "GET", 403);
      assert.equal(d.error.code, "FORBIDDEN");
    }

    // Finance, reviewer, and template_admin can view overview, invocations & costs, but cannot configure instances/secrets
    for (const roClient of [finance, reviewer, inspector]) {
      const ov = await roClient.fetch("/staff/admin/ai/overview", undefined, "GET", 200);
      assert.equal(ov.no_customer_surcharge, true);
      assert.equal(ov.manual_fallback_available, true);
      await roClient.fetch("/staff/admin/ai/costs", undefined, "GET", 200);
      const mut = await roClient.fetch(
        "/staff/admin/ai/instances",
        {
          instance_key: "unauthorized-ro",
          display_name: "RO Fail",
          adapter_type: "openai_compatible",
          environment: "test",
          base_url: `${aiOrigin}/v1`,
          data_region_policy: "None",
          allowed_purposes: ["KNOWLEDGE_TRANSLATION_DRAFT"],
        },
        "POST",
        403,
      );
      assert.equal(mut.error.code, "FORBIDDEN");
    }

    // Reviewer cannot post finance reconciliation -> 403
    const revRecon = await reviewer.fetch(
      "/staff/admin/ai/costs/reconcile",
      {
        instance_id: compatInstId,
        billing_period: "2026-11",
        billed_cents: 1,
        currency: "USD",
      },
      "POST",
      403,
    );
    assert.equal(revRecon.error.code, "FORBIDDEN");

    // Finance reconciles an unknown_pending invocation (mismatched instance rejected 404; match settles reservation)
    const invList = await finance.fetch("/staff/admin/ai/invocations?status=timeout_unknown", undefined, "GET", 200);
    assert(invList.invocations.length >= 1);
    const pendingInv = invList.invocations[0];

    const wrongInstId = (await admin1.fetch("/staff/admin/ai/overview", undefined, "GET", 200)).instances.find(
      (i: any) => i.id !== compatInstId,
    ).id;
    const mismatchRecon = await finance.fetch(
      "/staff/admin/ai/costs/reconcile",
      {
        invocation_id: pendingInv.id,
        instance_id: wrongInstId,
        billing_period: "2026-11",
        billed_cents: 4,
        currency: "USD",
      },
      "POST",
      404,
    );
    assert.equal(mismatchRecon.error.code, "NOT_FOUND");

    const recon = await finance.fetch(
      "/staff/admin/ai/costs/reconcile",
      {
        invocation_id: pendingInv.id,
        instance_id: compatInstId,
        billing_period: "2026-11",
        provider_invoice_ref: "INV-AI-2026-11-001",
        billed_cents: 4,
        currency: "USD",
        notes: "Confirmed timed-out attempt appeared on supplier statement.",
      },
      "POST",
      201,
    );
    assert.equal(recon.adjustment.billed_cents, 4);

    const afterInv = await finance.fetch("/staff/admin/ai/invocations", undefined, "GET", 200);
    const updatedRow = afterInv.invocations.find((r: any) => r.id === pendingInv.id);
    assert.equal(updatedRow.cost_status, "reconciled");
    assert.equal(updatedRow.cost_cents, 4);

    const resRow = (
      await pool.query<{ status: string; settled_cents: number }>(
        "select status, settled_cents from ai_budget_reservations where id = $1",
        [pendingInv.reservation_id],
      )
    ).rows[0]!;
    assert.equal(resRow.status, "settled");
    assert.equal(resRow.settled_cents, 4);
  });

  // Construct the durable facts left by the category lease recovery. The
  // mock statement line is inserted *only* at the external evidence boundary.
  const ledger = "/staff/admin/ai/costs";
  const reconcile = ledger + "/reconcile";
  const purpose = "KNOWLEDGE_TRANSLATION_DRAFT";
  const endpoint = (await pool.query(
    `select m.instance_id,rv.id rate_id,m.created_by from ai_models m
      join ai_model_rate_versions rv on rv.model_id=m.id where m.id=$1`, [officialModelId])).rows[0];
  const prompt = (await pool.query(
    `insert into ai_prompt_versions (purpose_code,version,title,semantic_guidance,content_hash,created_by)
      values($1,1,'W18 prompt','Synthetic billing flow only',$2,$3) returning id`,
    [purpose, sha256("w18"), endpoint.created_by])).rows[0];
  const route = (await pool.query(
    `insert into ai_purpose_routes (purpose_code,version,primary_instance_id,primary_model_id,
       fallback_instance_id,fallback_model_id,prompt_version_id,created_by)
     values ($1,1,$2,$3,$4,$5,$6,$7) returning id`,
    [purpose, endpoint.instance_id, officialModelId, compatInstId, compatModelId, prompt.id, endpoint.created_by])).rows[0];
  const rate = async (currency: string) => (await admin1.fetch(`/staff/admin/ai/models/${compatModelId}/rates`, {
    currency, input_micros_per_1k_tokens: 150, output_micros_per_1k_tokens: 600, rate_source: "contract_rate",
  }, "POST", 201)).rate.id;
  const fallbackRateId = await rate("USD");
  const otherRateId = await rate("EUR");
  await pool.query("update ai_provider_instances set daily_budget_cents=500,monthly_budget_cents=5000 where id=$1",
    [compatInstId]);

  async function recovered(opts: { fallback?: boolean; rateId?: string|null; wrongAttempt?: boolean; wrongHold?: boolean; internal?: boolean } = {}) {
    const job = randomUUID(), model = opts.fallback ? compatModelId : officialModelId;
    const instance = opts.fallback ? compatInstId : endpoint.instance_id;
    const rateId = opts.rateId === undefined ? (opts.fallback ? fallbackRateId : endpoint.rate_id) : opts.rateId;
    const key = `job:${job}:a1:${opts.fallback ? "fallback" : "primary"}`;
    await pool.query(
      `insert into ai_translation_jobs(id,idempotency_key,request_hash,purpose_code,tenant_scope_key,
         entity_type,entity_id,source_locale,target_locale,route_version_id,prompt_version_id,glossary_hash,
         cost_center,status,attempts,created_by)
       values($1,$2,$3,$4,$9,'category_label_draft',$5,'en-US','zh-CN',$6,$7,$3,
         'operating_expense','unknown_outcome',1,$8)`,
      [job, randomUUID(), sha256(job), purpose, randomUUID(), route.id, prompt.id, endpoint.created_by,
        opts.internal ? "internal:staff" : "w18"]);
    const event = (await pool.query(
      `insert into outbox_events(type,payload,pool,outcome_state)
       values('ai.translate',$1,'translation_batch','unknown_outcome') returning id`, [{job_id:job,purpose_code:purpose}])).rows[0];
    const hold = await transaction((db) => reserveAiBudgetAtomic(db, {
      reservationKey: key, instanceId: instance, modelId: model, rateVersionId: rateId,
      purposeCode: purpose, estimatedCents: 8, actorUserId: endpoint.created_by,
    }));
    await pool.query("update ai_budget_reservations set status='unknown_pending' where id=$1", [hold.id]);
    const audit = (await pool.query(
      `insert into audit_events(actor_type,action,entity_type,entity_id,after)
       values('system','category_translation_outcome_unknown','ai_translation_jobs',$1,$2) returning id`, [job,{
        attempt: opts.wrongAttempt ? 2 : 1, outbox_event_id: event.id, error_code:"AI_LEASE_OUTCOME_UNKNOWN",
        held_reservation_ids: [opts.wrongHold ? randomUUID() : hold.id], confirmed_invocation_ids: [],
      }])).rows[0];
    return {reservation_id:hold.id,instance_id:instance,job,key,auditId:audit.id,model,rateId};
  }
  type Hold = Awaited<ReturnType<typeof recovered>>;
  async function evidence(hold: Hold, cents: number, options: {
    currency?: string; invoice?: string; line?: string; outcome?: string; auditId?: string; digest?: string;
  } = {}) {
    const id = randomUUID();
    await pool.query(
      `insert into ai_reservation_billing_evidence(id,reservation_id,instance_id,recovery_audit_id,
        provider_invoice_ref,provider_line_ref,line_sha256,billing_period,currency,outcome,billed_cents,verified_at)
       values ($1,$2,$3,$4,$5,$6,$7,'2026-11',$8,$9,$10,clock_timestamp())`,
      [id, hold.reservation_id, hold.instance_id, options.auditId ?? hold.auditId, options.invoice ?? "INV-"+id,
       options.line ?? "LINE-1", options.digest ?? sha256(id), options.currency ?? "USD",
       options.outcome ?? (cents ? "charged" : "confirmed_no_charge"), cents]);
    return {instance_id:hold.instance_id,reservation_id:hold.reservation_id,evidence_id:id};
  }
  const status = async (h: Hold) => (await pool.query(
    "select status,settled_cents from ai_budget_reservations where id=$1", [h.reservation_id])).rows[0];
  const open = async (h: Hold) => (await finance.fetch(ledger)).open_reservations.find(
    (r: {reservation_id:string}) => r.reservation_id===h.reservation_id);
  const receipt = async (h: Hold, cents: number|null, db: Pick<typeof pool, "query"> = pool) => (await db.query(
    `insert into ai_invocations(attempt_key,logical_task_id,reservation_id,instance_id,model_id,rate_version_id,
      purpose_code,invocation_kind,environment,cost_center,status,usage_source,cost_cents,cost_status)
     select $1,$2,$3,$4,$5,$6,$7,'production_translation',i.environment,'operating_expense',
       'timeout_unknown','unknown',$8,case when $8::int is null then 'unknown_pending' else 'estimated' end
     from ai_provider_instances i where i.id=$4 returning id`,
    [h.key,h.job,h.reservation_id,h.instance_id,h.model,h.rateId,purpose,cents])).rows[0].id;

  await suite.test("A06: a recovered hold needs its exact immutable statement line and recovery audit", async () => {
    const h = await recovered();
    const calls = mockUpstreamCalls;
    const missing = {reservation_id:h.reservation_id,instance_id:h.instance_id,evidence_id:randomUUID()};
    assert.equal((await open(h)).reconciliation_state,"evidence_required");
    assert.equal((await finance.fetch(reconcile, missing, "POST",409)).error.code,"AI_HOLD_EVIDENCE_REQUIRED");
    await finance.fetch(reconcile,{...missing,billed_cents:0,notes:"unverified",billing_period:"2026-11"},"POST",422);
    await finance.fetch(reconcile,{...missing,invocation_id:randomUUID()},"POST",422);
    await finance.fetch(reconcile,{...missing,billed_cents:-1},"POST",422);
    for (const opts of [{wrongAttempt:true},{wrongHold:true}]) {
      const stale = await recovered(opts);
      const bad = await evidence(stale,2);
      assert.equal(await open(stale),undefined);
      assert.equal((await finance.fetch(reconcile,bad,"POST",409)).error.code,"AI_HOLD_NOT_OPEN");
    }
    const wrong = await recovered();
    const wrongLine = await evidence(wrong,2,{auditId:h.auditId});
    assert.equal((await open(wrong)).can_submit_evidence,false);
    await finance.fetch(reconcile,wrongLine,"POST",409);
    await finance.fetch(reconcile,{...wrongLine,reservation_id:h.reservation_id},"POST",409);
    for (const item of [
      {hold:await recovered({rateId:null}),currency:"USD"},
      {hold:await recovered({fallback:true,rateId:otherRateId}),currency:"EUR"},
      {hold:await recovered(),currency:"EUR"},
    ]) {
      const body=await evidence(item.hold,3,{currency:item.currency});
      assert.equal((await open(item.hold)).reconciliation_state,"budget_unit_unverified");
      assert.equal((await finance.fetch(reconcile,body,"POST",409)).error.code,"AI_HOLD_REVIEW_REQUIRED");
      assert.deepEqual(await status(item.hold),{status:"unknown_pending",settled_cents:null});
    }
    await assert.rejects(evidence(h,0,{outcome:"charged"}),{code:"23514"});
    await assert.rejects(evidence(h,1,{outcome:"confirmed_no_charge"}),{code:"23514"});
    await assert.rejects(evidence(h,-1),{code:"23514"});
    await assert.rejects(evidence(h,2147483648),{code:"22003"});
    await assert.rejects(evidence(h,5,{digest:sha256(wrongLine.evidence_id)}),{code:"23505"});
    assert.deepEqual(await status(h),{status:"unknown_pending",settled_cents:null});
    assert.equal(mockUpstreamCalls,calls);
  });

  await suite.test("A07: MFA and finance-only details also apply on replay; no stale attempt or collateral changes", async () => {
    const hold = await recovered();
    const calls = mockUpstreamCalls;
    const body = await evidence(hold,13,{invoice:"INV-191-A"});
    const sameInvoice = await recovered();
    await assert.rejects(evidence(sameInvoice,1,{invoice:"inv-191-a",line:"line-1"}),{code:"23505"});
    const zero = await evidence(sameInvoice,0,{invoice:"INV-191-A",line:"LINE-2"});
    // Subsequent explicit retry does not erase the previous attempt's hold.
    await pool.query("update ai_translation_jobs set attempts=2,status='running' where id=$1",[hold.job]);
    const next = (await pool.query(
      `insert into ai_budget_reservations(reservation_key,instance_id,model_id,rate_version_id,purpose_code,
         period_month,reserved_cents,status,created_by)
       select $1,instance_id,model_id,rate_version_id,purpose_code,period_month,reserved_cents,'reserved',created_by
       from ai_budget_reservations where id=$2 returning id`,[hold.key.replace(":a1:",":a2:"),hold.reservation_id])).rows[0];
    for (const reader of [reviewer,inspector]) {
      const summary=await reader.fetch(ledger);
      assert.ok(summary.by_instance.length);
      for (const field of ["open_reservations","adjustments","superseded_submissions"]) assert.ok(!(field in summary));
      assert.doesNotMatch(JSON.stringify(summary),/INV-191-A/);
      await reader.fetch(reconcile,body,"POST",403);
    }
    const ready=await open(hold);
    assert.equal(ready.attempt,1);
    assert.equal(ready.leg,"primary");
    assert.equal(ready.reconciliation_state,"ready");
    assert.equal(ready.billed_cents,13);
    assert.ok(!("line_sha256" in ready));
    await finance.fetch(reconcile,{...body,instance_id:compatInstId},"POST",404);
    await finance.fetch(reconcile,{...body,evidence_id:zero.evidence_id},"POST",409);
    const sessionHash=sha256(finance.getCookie("session")!);
    const mfa = (expired:boolean) => pool.query(
      "update sessions set mfa_at=now()-make_interval(mins=>$2) where token_hash=$1",[sessionHash,expired?16:0]);
    const key=randomUUID();
    const before=(await finance.fetch("/staff/admin/ai/overview")).metrics;
    await mfa(true);
    const hidden=await finance.fetch(ledger);
    assert.equal(hidden.finance_reauth_required,true);
    assert.ok(!("open_reservations" in hidden) && !("adjustments" in hidden) && !("superseded_submissions" in hidden));
    assert.equal((await finance.fetch(reconcile,body,"POST",403,key)).error.code,"STAFF_REAUTH_REQUIRED");
    await mfa(false);
    const [first,replay]=await Promise.all([
      finance.fetch(reconcile,body,"POST",201,key), finance.fetch(reconcile,body,"POST",201,key),
    ]);
    assert.equal(first.adjustment.id,replay.adjustment.id);
    assert.equal(first.adjustment.invocation_id,null);
    assert.equal(first.adjustment.evidence_id,body.evidence_id);
    assert.equal(first.adjustment.billed_cents,13);
    assert.equal(first.adjustment.currency,"USD");
    assert.equal(Number(first.adjustment.fx_rate_to_usd),1);
    await mfa(true);
    assert.equal((await finance.fetch(reconcile,body,"POST",403,key)).error.code,"STAFF_REAUTH_REQUIRED");
    await mfa(false);
    assert.equal((await finance.fetch(reconcile,zero,"POST",409,key)).error.code,"IDEMPOTENCY_CONFLICT");
    assert.equal((await admin1.fetch(reconcile,body,"POST",409)).error.code,"AI_HOLD_NOT_OPEN");
    const legacy = {instance_id:hold.instance_id,billing_period:"2026-11",provider_invoice_ref:"Inv-191-A",billed_cents:13};
    assert.equal((await finance.fetch(reconcile,legacy,"POST",409)).error.code,"AI_INVOICE_SCOPE_CONFLICT");
    await admin1.fetch(reconcile,zero,"POST",201);
    assert.deepEqual(await status(hold),{status:"settled",settled_cents:13});
    assert.deepEqual(await status(sameInvoice),{status:"released",settled_cents:0});
    assert.equal(await open(hold),undefined);
    const after=(await finance.fetch("/staff/admin/ai/overview")).metrics;
    assert.equal(after.total_calls,before.total_calls);
    assert.equal(after.estimated_cost_cents,before.estimated_cost_cents);
    assert.equal(after.reconciled_billed_cents,before.reconciled_billed_cents+13);
    assert.equal(after.unknown_pending_count,before.unknown_pending_count-2);
    assert.equal(after.unknown_reserved_cents,before.unknown_reserved_cents-16);
    const unaffected=(await pool.query(
      `select j.status,j.attempts,j.provider_calls,r.status hold_status from ai_translation_jobs j
       join ai_budget_reservations r on r.id=$2 where j.id=$1`,[hold.job,next.id])).rows[0];
    assert.deepEqual(unaffected,{status:"running",attempts:2,provider_calls:0,hold_status:"reserved"});
    const audit=(await pool.query(
      `select a.after from audit_events a join ai_cost_reconciliation_adjustments d on d.id=a.entity_id
       where a.action='ai_cost_reconciled' and d.reservation_id=$1 and a.actor_id=d.recorded_by`,[hold.reservation_id])).rows;
    assert.equal(audit.length,1);
    assert.equal(audit[0].after.recovery_audit_id,hold.auditId);
    assert.equal(audit[0].after.evidence_id,body.evidence_id);
    assert.doesNotMatch(JSON.stringify(audit),/INV-191-A/);
    await assert.rejects(pool.query("update ai_reservation_billing_evidence set billed_cents=3 where id=$1",
      [body.evidence_id]),{code:"23514"});
    await assert.rejects(pool.query("update ai_cost_reconciliation_adjustments set billed_cents=3 where id=$1",
      [first.adjustment.id]),{code:"23514"});
    assert.equal(mockUpstreamCalls,calls);
  });

  const simultaneous = async (client:Client,path:string,body:unknown) => {
    const csrf=client.getCookie("qcw_csrf")!;
    const req=new Request(appOrigin+"/api/v1"+path,{method:"POST",headers:{
      cookie:`session=${client.getCookie("session")}; qcw_csrf=${csrf}`,
      origin:appOrigin,"x-csrf-token":csrf,"Idempotency-Key":randomUUID(),"content-type":"application/json",
    },body:JSON.stringify(body)});
    const res=await handle(req,path);
    return {status:res.status,data:await res.json()};
  };
  await suite.test("A08: two finance writers, a late fallback receipt, and an already-received attempt each count once", async () => {
    const calls = mockUpstreamCalls;
    const hold=await recovered({fallback:true});
    const body=await evidence(hold,4);
    assert.equal((await open(hold)).leg,"fallback");
    const results=await Promise.all([simultaneous(finance,reconcile,body),simultaneous(admin1,reconcile,body)]);
    assert.deepEqual(results.map(r=>r.status).sort(),[201,409]);
    assert.equal(results.find(r=>r.status===409)!.data.error.code,"AI_HOLD_NOT_OPEN");
    const before=(await finance.fetch("/staff/admin/ai/overview")).metrics;
    const beforeCenters=(await finance.fetch(ledger)).by_cost_center;
    // Model the receipt already appended by a detached worker. The real
    // lease/transport ordering is independently exercised in W20.
    const lateId=await receipt(hold,null);
    const late=(await finance.fetch("/staff/admin/ai/invocations")).invocations.find((r:{id:string})=>r.id===lateId);
    assert.equal(late.receipt_cost_status,"unknown_pending");
    assert.equal(late.cost_status,"reconciled");
    const invoice = {instance_id:hold.instance_id,billing_period:"2026-11",billed_cents:4,invocation_id:lateId};
    assert.equal((await finance.fetch(reconcile,invoice,"POST",409)).error.code,"AI_ATTEMPT_RECONCILED");
    assert.deepEqual(await status(hold),{status:"settled",settled_cents:4});
    const after=(await finance.fetch("/staff/admin/ai/overview")).metrics;
    assert.equal(after.total_calls,before.total_calls+1);
    for (const field of ["estimated_cost_cents","reconciled_billed_cents","unknown_pending_count","unknown_reserved_cents"]) {
      assert.equal(after[field],before[field],field);
    }
    const center=(rows:any[])=>rows.find(r=>r.cost_center==="operating_expense");
    assert.equal(center((await finance.fetch(ledger)).by_cost_center).unknown_pending_count,
      center(beforeCenters).unknown_pending_count);
    const earlier=await recovered();
    const earlierBody=await evidence(earlier,2);
    const earlierId=await receipt(earlier,null);
    assert.equal(await open(earlier),undefined);
    assert.equal((await finance.fetch(reconcile,earlierBody,"POST",409)).error.code,"AI_HOLD_NOT_OPEN");
    const normal={instance_id:earlier.instance_id,invocation_id:earlierId,billing_period:"2026-11",billed_cents:2};
    await finance.fetch(reconcile,normal,"POST",201);
    await finance.fetch(reconcile,normal,"POST",409);
    assert.deepEqual(await status(earlier),{status:"settled",settled_cents:2});
    const duplicateHeader=await recovered();
    const duplicateBody=await evidence(duplicateHeader,7,{invoice:"INV-191-HEADER"});
    await finance.fetch(reconcile,{instance_id:duplicateHeader.instance_id,billing_period:"2026-11",
      provider_invoice_ref:"inv-191-header",billed_cents:7},"POST",201);
    assert.equal((await open(duplicateHeader)).reconciliation_state,"invoice_scope_conflict");
    await finance.fetch(reconcile,duplicateBody,"POST",409);
    assert.deepEqual(await status(duplicateHeader),{status:"unknown_pending",settled_cents:null});
    assert.equal(mockUpstreamCalls,calls);
  });

  const stagePath = ledger + "/evidence";
  const reviewPath = stagePath + "/review";
  const proposedLine = (h: Hold, cents = 11) => ({
    reservation_id: h.reservation_id, instance_id: h.instance_id, recovery_audit_id: h.auditId,
    source_kind: cents ? "provider_statement" : "provider_confirmation",
    provider_invoice_ref: "W18-"+randomUUID(), provider_line_ref: "LINE-42",
    provider_attempt_ref: "req-"+randomUUID(), source_line_sha256: sha256("w18-line-"+randomUUID()),
    currency: "USD", billing_period: "2026-11", outcome: cents ? "charged" : "confirmed_no_charge", billed_cents: cents,
  });
  const decision = (line: ReturnType<typeof proposedLine>, submission_id: string) => ({
    reservation_id: line.reservation_id, instance_id: line.instance_id, submission_id,
    decision: "confirm", confirmed_exact_attempt: true, provider_attempt_ref: line.provider_attempt_ref,
    source_line_sha256: line.source_line_sha256,
  });
  const reviewCount = async (h: Hold) => (await pool.query(
    "select count(*)::int n from ai_reservation_billing_evidence where reservation_id=$1", [h.reservation_id])).rows[0].n;

  await suite.test("A10: manual source requires a separate blind review, then a separate finance reconciliation", async () => {
    const h=await recovered(), line=proposedLine(h);
    const calls=mockUpstreamCalls;
    const fresh=await open(h);
    assert.equal(fresh.can_submit_evidence,true);
    assert.equal(fresh.pending_submission,null);
    const mfa=(client:Client,expired:boolean)=>pool.query(
      "update sessions set mfa_at=now()-make_interval(mins=>$2) where token_hash=$1",
      [sha256(client.getCookie("session")!),expired?16:0]);
    const stageKey=randomUUID(), reviewKey=randomUUID();
    await reviewer.fetch(stagePath,line,"POST",403);
    for (const invalid of [
      {currency:"CNY"}, {billed_cents:0}, {billed_cents:0.5}, {outcome:"confirmed_no_charge"},
      {source_kind:"manual_guess"}, {provider_invoice_ref:"sk-test-not-a-reference"},
      {provider_line_ref:"a@b.test"}, {provider_attempt_ref:h.key}, {provider_attempt_ref:h.reservation_id},
      {provider_attempt_ref:"unknown"}, {source_line_sha256:"0".repeat(64)}, {notes:"not evidence"},
    ]) await finance.fetch(stagePath,{...line,...invalid},"POST",422);
    await finance.fetch(stagePath,{...line,recovery_audit_id:"9000001"},"POST",409);
    const staged=(await finance.fetch(stagePath,line,"POST",201,stageKey)).submission;
    assert.equal(staged.status,"pending");
    await mfa(finance,true);
    await finance.fetch(stagePath,line,"POST",403,stageKey);
    await mfa(finance,false);
    const seen=await open(h);
    assert.equal(seen.reconciliation_state,"pending_review");
    assert.equal(seen.can_submit_evidence,false);
    assert.equal(seen.pending_submission.can_review,false);
    assert.equal(seen.evidence_id,null);
    const reviewRow=(await admin1.fetch(ledger)).open_reservations.find((r:any)=>r.reservation_id===h.reservation_id);
    assert.equal(reviewRow.pending_submission.can_review,true);
    assert.equal(reviewRow.pending_submission.provider_line_ref,line.provider_line_ref);
    assert.ok(!JSON.stringify(reviewRow).includes(line.provider_attempt_ref));
    assert.ok(!JSON.stringify(reviewRow).includes(line.source_line_sha256));
    await assert.rejects(pool.query("update ai_billing_evidence_submissions set billed_cents=4 where id=$1",
      [staged.submission_id]),{code:"23514"});
    await finance.fetch(stagePath,line,"POST",409);
    const check=decision(line,staged.submission_id);
    await finance.fetch(reviewPath,check,"POST",403);
    await reviewer.fetch(reviewPath,check,"POST",403);
    await admin1.fetch(reviewPath,{...check,billed_cents:2},"POST",422);
    await admin1.fetch(reviewPath,{...check,confirmed_exact_attempt:false},"POST",422);
    await admin1.fetch(reviewPath,{...check,provider_attempt_ref:"other-attempt"},"POST",409);
    await admin1.fetch(reviewPath,{...check,source_line_sha256:sha256("other-line")},"POST",409);
    assert.equal(await reviewCount(h),0);
    assert.deepEqual(await status(h),{status:"unknown_pending",settled_cents:null});

    const [decision1,decision2]=await Promise.all([
      admin1.fetch(reviewPath,check,"POST",201,reviewKey),admin1.fetch(reviewPath,check,"POST",201,reviewKey),
    ]);
    assert.equal(decision1.review.status,"manual_verified");
    assert.equal(decision1.evidence_id,decision2.evidence_id);
    assert.equal(await reviewCount(h),1);
    await mfa(admin1,true);
    await admin1.fetch(reviewPath,check,"POST",403,reviewKey);
    await mfa(admin1,false);
    await admin2.fetch(reviewPath,check,"POST",409);
    const reviewed=await open(h);
    assert.equal(reviewed.evidence_source,"manual_verified");
    assert.equal(reviewed.reconciliation_state,"ready");
    assert.equal(reviewed.pending_submission,null);
    assert.equal(reviewed.billed_cents,11);
    assert.deepEqual(await status(h),{status:"unknown_pending",settled_cents:null});
    const body={instance_id:h.instance_id,reservation_id:h.reservation_id,evidence_id:decision1.evidence_id};
    await finance.fetch(reconcile,body,"POST",201);
    assert.deepEqual(await status(h),{status:"settled",settled_cents:11});
    const recorded=(await finance.fetch(ledger)).adjustments.find((r:any)=>r.evidence_id===body.evidence_id);
    assert.equal(recorded.evidence_source,"manual_verified");
    const events=(await pool.query(
      "select actor_id,action,after from audit_events where entity_type='ai_billing_evidence_submissions' and entity_id=$1 order by id",
      [staged.submission_id])).rows;
    assert.deepEqual(events.map(x=>x.action),["ai_billing_evidence_submitted","ai_billing_evidence_reviewed"]);
    assert.notEqual(events[0].actor_id,events[1].actor_id);
    assert.ok(!JSON.stringify(events).includes(line.provider_attempt_ref));
    assert.equal(mockUpstreamCalls,calls);
  });

  await suite.test("A11: ambiguous source stays held, stale approvals cannot target corrections, receipt wins before review", async () => {
    const h=await recovered({fallback:true}), current=proposedLine(h,0);
    const first=(await admin1.fetch(stagePath,current,"POST",201)).submission;
    const decline={instance_id:h.instance_id,reservation_id:h.reservation_id,submission_id:first.submission_id,
      decision:"reject",reason_code:"ambiguous_attempt"};
    await admin1.fetch(reviewPath,decline,"POST",403);
    const rejection=await finance.fetch(reviewPath,decline,"POST",201);
    assert.equal(rejection.evidence_id,null);
    assert.equal(rejection.review.reason_code,"ambiguous_attempt");
    assert.equal(await reviewCount(h),0);
    assert.equal((await open(h)).can_submit_evidence,true);
    assert.deepEqual(await status(h),{status:"unknown_pending",settled_cents:null});
    const replacement=proposedLine(h,0);
    const next=(await admin1.fetch(stagePath,replacement,"POST",201)).submission;
    await finance.fetch(reviewPath,decision(current,first.submission_id),"POST",409);
    await finance.fetch(reviewPath,decision(current,next.submission_id),"POST",409);
    const approved=await finance.fetch(reviewPath,decision(replacement,next.submission_id),"POST",201);
    assert.deepEqual(await status(h),{status:"unknown_pending",settled_cents:null});
    await admin1.fetch(reconcile,{reservation_id:h.reservation_id,instance_id:h.instance_id,
      evidence_id:approved.evidence_id},"POST",201);
    assert.deepEqual(await status(h),{status:"released",settled_cents:0});
    const other=await recovered({fallback:true}), line=proposedLine(other);
    await admin1.fetch(stagePath,{...line,provider_attempt_ref:replacement.provider_attempt_ref},"POST",409);
    await admin1.fetch(stagePath,{...line,source_line_sha256:replacement.source_line_sha256},"POST",409);
    const stageKey=randomUUID();
    const stale=(await admin1.fetch(stagePath,line,"POST",201,stageKey)).submission;
    const stateSql=`select s.status,s.reviewed_by,s.evidence_id,s.superseded_by_invocation_id,
       (select count(*)::int from audit_events a where a.action='ai_billing_evidence_superseded' and a.entity_id=s.id
         and a.actor_type='system' and a.after->>'invocation_id'=s.superseded_by_invocation_id::text
         and a.after->>'reservation_id'=s.reservation_id::text) audits
       from ai_billing_evidence_submissions s where s.id=$1`;
    const unchanged={status:"pending",reviewed_by:null,evidence_id:null,superseded_by_invocation_id:null,audits:0};
    // The trigger and its audit must roll back *with* the receipt.
    await assert.rejects(transaction(async db=>{
      await receipt(other,null,db);
      const inside=(await db.query(stateSql,[stale.submission_id])).rows[0];
      assert.equal(inside.status,"superseded_by_receipt");
      assert.equal(inside.audits,1);
      throw new Error("W18 rollback receipt");
    }),/W18 rollback receipt/);
    assert.deepEqual((await pool.query(stateSql,[stale.submission_id])).rows[0],unchanged);

    const incoming=await receipt(other,null);
    const retired={...unchanged,status:"superseded_by_receipt",superseded_by_invocation_id:incoming,audits:1};
    assert.deepEqual((await pool.query(stateSql,[stale.submission_id])).rows[0],retired);
    await assert.rejects(receipt(other,null),{code:"23505"});
    await finance.fetch(reviewPath,decision(line,stale.submission_id),"POST",409);
    assert.equal((await admin1.fetch(stagePath,line,"POST",409,stageKey)).error.code,"AI_EVIDENCE_SUPERSEDED");
    await admin1.fetch(stagePath,line,"POST",409);
    await assert.rejects(pool.query(
      "update ai_billing_evidence_submissions set status='pending',superseded_by_invocation_id=null,superseded_at=null where id=$1",
      [stale.submission_id]),{code:"23514"});
    assert.equal(await reviewCount(other),0);
    assert.deepEqual(await status(other),{status:"unknown_pending",settled_cents:null});
    const seen=(await finance.fetch(ledger)).superseded_submissions.filter((s:any)=>s.submission_id===stale.submission_id);
    assert.equal(seen.length,1);
    assert.equal(seen[0].invocation_id,incoming);
    assert.equal(seen[0].receipt_cost_status,"unknown_pending");
    assert.ok(seen[0].superseded_at);
    assert.ok(!JSON.stringify(seen).includes(line.provider_invoice_ref));
    assert.ok(!("superseded_submissions" in (await reviewer.fetch(ledger))));
    assert.deepEqual((await pool.query(stateSql,[stale.submission_id])).rows[0],retired);

    // A released proposal key is not a payment. Even a corrected mapping
    // needs a NEW submission, and the retired decision cannot approve it.
    const separate=await recovered({fallback:true});
    const corrected={...line,reservation_id:separate.reservation_id,recovery_audit_id:separate.auditId};
    const submitted=(await admin1.fetch(stagePath,corrected,"POST",201)).submission;
    assert.notEqual(submitted.submission_id,stale.submission_id);
    await finance.fetch(reviewPath,decision(corrected,stale.submission_id),"POST",404);
    assert.equal(await reviewCount(separate),0);
    await finance.fetch(reviewPath,{...decline,reservation_id:separate.reservation_id,
      submission_id:submitted.submission_id},"POST",201);
    // The actual invocation, not the old proposal, is now the finance path.
    const invoice={instance_id:other.instance_id,invocation_id:incoming,billing_period:"2026-11",billed_cents:6};
    await finance.fetch(reconcile,invoice,"POST",201);
    await finance.fetch(reconcile,invoice,"POST",409);
    assert.deepEqual(await status(other),{status:"settled",settled_cents:6});
    assert.deepEqual((await pool.query(stateSql,[stale.submission_id])).rows[0],retired);
  });

  await suite.test("A12: simultaneous independent acceptance and rejection cannot both succeed", async () => {
    const h=await recovered(), line=proposedLine(h);
    const staged=(await finance.fetch(stagePath,line,"POST",201)).submission;
    const outcomes=await Promise.all([
      simultaneous(admin1,reviewPath,decision(line,staged.submission_id)),
      simultaneous(admin2,reviewPath,{instance_id:h.instance_id,reservation_id:h.reservation_id,
        submission_id:staged.submission_id,decision:"reject",reason_code:"source_mismatch"}),
    ]);
    assert.deepEqual(outcomes.map(x=>x.status).sort(),[201,409]);
    const winner=outcomes.find(x=>x.status===201)!.data;
    assert.equal(outcomes.find(x=>x.status===409)!.data.error.code,"AI_EVIDENCE_STALE");
    assert.equal(await reviewCount(h),winner.review.status==="manual_verified"?1:0);
    assert.equal((await open(h)).reconciliation_state,winner.evidence_id?"ready":"evidence_required");
    assert.deepEqual(await status(h),{status:"unknown_pending",settled_cents:null});
    const audit=await pool.query(
      "select actor_id from audit_events where action='ai_billing_evidence_reviewed' and entity_id=$1",
      [staged.submission_id]);
    assert.equal(audit.rowCount,1);
  });

  await suite.test("A13: only a matching receipt retires pending review; earlier approval and settlement stay immutable", async () => {
    const h=await recovered(), line=proposedLine(h);
    const initial=(await finance.fetch(stagePath,line,"POST",201)).submission;
    await receipt({...h,key:h.key.replace(":a1:",":a2:")},null);
    const state=async(id:string)=>(await pool.query(
      "select status,evidence_id,superseded_by_invocation_id from ai_billing_evidence_submissions where id=$1",[id])).rows[0];
    assert.equal((await state(initial.submission_id)).status,"pending");
    const incoming=await receipt(h,null);
    assert.equal((await state(initial.submission_id)).superseded_by_invocation_id,incoming);
    const confirmed=await recovered(), second=proposedLine(confirmed,15);
    const stage=(await finance.fetch(stagePath,second,"POST",201)).submission;
    const review=await admin1.fetch(reviewPath,decision(second,stage.submission_id),"POST",201);
    await finance.fetch(reconcile,{reservation_id:confirmed.reservation_id,instance_id:confirmed.instance_id,
      evidence_id:review.evidence_id},"POST",201);
    const late=await receipt(confirmed,3);
    assert.deepEqual(await state(stage.submission_id),
      {status:"manual_verified",evidence_id:review.evidence_id,superseded_by_invocation_id:null});
    await admin1.fetch(reconcile,{instance_id:confirmed.instance_id,invocation_id:late,
      billing_period:"2026-11",billed_cents:3},"POST",409);
    assert.equal(await reviewCount(confirmed),1);
    assert.deepEqual(await status(confirmed),{status:"settled",settled_cents:15});
  });

  const verified = async (cents: number, fallback = false) => {
    const h = await recovered({fallback, internal: true});
    const line = proposedLine(h, cents);
    const { submission } = await finance.fetch(stagePath, line, "POST", 201);
    const approved = await admin1.fetch(reviewPath, decision(line, submission.submission_id), "POST", 201);
    assert.equal(approved.review.status, "manual_verified");
    return { h, line, command: { instance_id: h.instance_id, reservation_id: h.reservation_id, evidence_id: approved.evidence_id } };
  };
  // As in A08, the provider side is synthetic. Exercise the real finance
  // handlers against the worker's atomic reservation + receipt shape.
  const verifiedReceipt = (h: Hold, cents: number|null, request: string|null, fallback = false, currency = "USD") =>
    transaction(async db => {
      const changed = await db.query(`update ai_budget_reservations
        set status=case when $2::int is null then 'unknown_pending' when $2=0 then 'released' else 'settled' end,
            settled_cents=$2, settled_at=case when $2::int is null then null else clock_timestamp() end
        where id=$1 and status='unknown_pending'`, [h.reservation_id, cents]);
      assert.equal(changed.rowCount, 1);
      return (await db.query(`insert into ai_invocations (
          attempt_key, logical_task_id, reservation_id, instance_id, model_id, rate_version_id, purpose_code,
          invocation_kind, environment, actor_user_id, entity_type, entity_id, cost_center, cost_attribution_id,
          source_locale, target_locale, provider_request_id, used_fallback_route, status, usage_source,
          input_tokens, output_tokens, cost_cents, cost_status, currency)
        select $1,j.id,$3,p.id,$5,$6,j.purpose_code,'production_translation',p.environment,j.created_by,
          j.entity_type,j.entity_id,j.cost_center,j.cost_attribution_id,j.source_locale,j.target_locale,$7,$8,
          case when $9::int is null then 'timeout_unknown' else 'succeeded' end,
          case when $9::int is null then 'unknown' else 'provider_reported' end,
          case when $9::int is not null then 120 end, case when $9::int is not null then 45 end, $9,
          case when $9::int is null then 'unknown_pending' else 'estimated' end, $10
        from ai_translation_jobs j join ai_provider_instances p on p.id=$4 where j.id=$2 returning *`,
      [h.key,h.job,h.reservation_id,h.instance_id,h.model,h.rateId,request,fallback,cents,currency])).rows[0];
    });

  await suite.test("A14: manual verification survives a late estimate or unknown usage until separately reconciled", async () => {
    const calls = mockUpstreamCalls;
    for (const [actual, estimate, fallback] of [[17,3,false], [0,null,true], [5,0,false]] as const) {
      const { h, line, command } = await verified(actual, fallback);
      const raw = await verifiedReceipt(h, estimate, estimate === null ? null : line.provider_attempt_ref, fallback);
      const dates = async () => (await pool.query(`select period_day::text, period_month, settled_at::text
        from ai_budget_reservations where id=$1`,[h.reservation_id])).rows[0];
      const prior = await dates();
      const posted = await open(h);
      assert.ok(posted, "a real receipt cannot hide independently verified, unconsumed evidence");
      assert.equal(posted.reconciliation_state, "ready");
      assert.equal(posted.evidence_source, "manual_verified");
      assert.equal(posted.evidence_id, command.evidence_id);
      assert.equal(posted.receipt_invocation_id, raw.id);
      assert.equal(posted.receipt_cost_status, raw.cost_status);
      assert.equal(posted.receipt_cost_cents, estimate);
      assert.equal(posted.can_submit_evidence, false);
      assert.equal(posted.pending_submission, null);
      assert.ok(!JSON.stringify(posted).includes(line.provider_attempt_ref));
      assert.ok(!JSON.stringify(posted).includes(sha256(line.provider_attempt_ref)));
      assert.equal((await status(h)).settled_cents, estimate);
      await finance.fetch(reconcile, {instance_id:h.instance_id,invocation_id:raw.id,
        billing_period:line.billing_period,billed_cents:actual}, "POST", 409);
      await reviewer.fetch(reconcile, command, "POST", 403);
      await finance.fetch(reconcile, {...command,evidence_id:randomUUID()}, "POST", 409);
      const before = (await finance.fetch("/staff/admin/ai/overview")).metrics;
      const attempts = await Promise.all([simultaneous(finance, reconcile, command), simultaneous(admin1, reconcile, command)]);
      assert.deepEqual(attempts.map(r=>r.status).sort(), [201,409]);
      const { adjustment } = attempts.find(r=>r.status===201)!.data;
      assert.equal(adjustment.invocation_id, null);
      assert.equal(adjustment.evidence_id, command.evidence_id);
      assert.equal(adjustment.provider_invoice_ref, line.provider_invoice_ref);
      assert.equal(adjustment.billing_period, line.billing_period);
      assert.equal(adjustment.currency, "USD");
      assert.equal(adjustment.billed_cents, actual);
      assert.equal(await open(h), undefined);
      assert.deepEqual(await status(h), {status:actual ? "settled" : "released", settled_cents:actual});
      const next = await dates();
      assert.ok(next.settled_at);
      assert.deepEqual(next, {...prior,settled_at:prior.settled_at ?? next.settled_at});
      assert.deepEqual((await pool.query("select * from ai_invocations where id=$1", [raw.id])).rows[0], raw);
      const current = (await finance.fetch("/staff/admin/ai/invocations")).invocations.find((v:any)=>v.id===raw.id);
      assert.equal(current.receipt_cost_status, raw.cost_status);
      assert.equal(current.cost_status, "reconciled");
      const after = (await finance.fetch("/staff/admin/ai/overview")).metrics;
      assert.equal(after.total_calls, before.total_calls);
      assert.equal(after.reconciled_billed_cents, before.reconciled_billed_cents + actual);
      assert.equal(after.estimated_cost_cents, before.estimated_cost_cents - (estimate ?? 0));
      assert.equal(after.unknown_pending_count, before.unknown_pending_count - Number(estimate === null));
      const log = (await pool.query("select after from audit_events where action='ai_cost_reconciled' and entity_id=$1",
        [adjustment.id])).rows;
      assert.equal(log.length, 1);
      assert.equal(log[0].after.receipt_invocation_id, raw.id);
      assert.equal(log[0].after.receipt_cost_cents, estimate);
      assert.ok(!JSON.stringify(log).includes(line.provider_attempt_ref));
    }
    assert.equal(mockUpstreamCalls,calls);
  });

  await suite.test("A15: a verified line cannot be bypassed with a free-form invocation or invoice header", async () => {
    const { h, line, command } = await verified(11);
    const raw = await verifiedReceipt(h, null, "req-mismatched");
    const legacy = {instance_id:h.instance_id,billing_period:line.billing_period,billed_cents:41};
    await finance.fetch(reconcile, {...legacy,invocation_id:raw.id}, "POST", 409);
    await finance.fetch(reconcile, {...legacy,provider_invoice_ref:line.provider_invoice_ref.toLowerCase()}, "POST", 409);
    const conflict = await open(h);
    assert.equal(conflict.reconciliation_state, "receipt_reference_conflict");
    assert.equal(conflict.can_submit_evidence, false);
    assert.ok(!JSON.stringify(conflict).includes("req-mismatched"));
    await finance.fetch(reconcile, command, "POST", 409);
    assert.deepEqual(await status(h), {status:"unknown_pending",settled_cents:null});
    assert.deepEqual((await pool.query("select * from ai_invocations where id=$1",[raw.id])).rows[0],raw);
    assert.equal((await pool.query(`select 1 from ai_cost_reconciliation_adjustments
      where reservation_id=$1 or invocation_id=$2`,[h.reservation_id,raw.id])).rowCount,0);
  });

  await suite.test("A16: a conflicting key, route, rate or currency cannot authorize a verified adjustment", async () => {
    for (const mismatch of ["key", "leg", "rate", "currency"]) {
      const { h, command } = await verified(13);
      const other = mismatch==="key" ? {...h,key:h.key.replace(":a1:",":a2:")}
        : mismatch==="rate" ? {...h,rateId:otherRateId} : h;
      const raw = await verifiedReceipt(other, null, null, mismatch==="leg", mismatch==="currency" ? "EUR" : "USD");
      assert.notEqual((await open(h))?.reconciliation_state, "ready");
      await finance.fetch(reconcile, command, "POST", 409);
      await finance.fetch(reconcile, {instance_id:h.instance_id,invocation_id:raw.id,billed_cents:1,
        billing_period:"2026-11"}, "POST", 409);
      assert.deepEqual(await status(h), {status:"unknown_pending",settled_cents:null});
    }
  });

  await suite.test("A09: a proven no-charge line frees capacity under the same lock; actuals can exceed the original cap", async () => {
    const h=await recovered();
    const body=await evidence(h,0);
    const before=(await finance.fetch(ledger)).by_instance.find((i:any)=>i.instance_id===h.instance_id);
    await pool.query("update ai_provider_instances set daily_budget_cents=$2 where id=$1",
      [h.instance_id,before.today_used_or_reserved_cents]);
    const reserve=()=>transaction(db=>reserveAiBudgetAtomic(db,{
      reservationKey:"w18-after-hold-"+randomUUID(),instanceId:h.instance_id,modelId:h.model,
      rateVersionId:h.rateId,purposeCode:purpose,estimatedCents:8,actorUserId:endpoint.created_by,
    }));
    await assert.rejects(reserve(),{code:"AI_BUDGET_EXCEEDED"});
    const blocker=await pool.connect();
    const acquire = "select pg_advisory_xact_lock(hashtext('ai_budget_global'))";
    let result: Promise<any>|undefined;
    try {
      await blocker.query("begin");
      await blocker.query(acquire);
      result=finance.fetch(reconcile,body,"POST",201);
      const deadline=Date.now()+3000;
      let waiting=false;
      while (!waiting && Date.now()<deadline) {
        waiting=(await blocker.query(
          `select exists(select 1 from pg_locks w join pg_locks b using (locktype,database,classid,objid,objsubid)
             where b.pid=pg_backend_pid() and b.locktype='advisory' and b.granted and not w.granted) waiting`)).rows[0].waiting;
        if (!waiting) await new Promise(resolve=>setTimeout(resolve,10));
      }
      assert.equal(waiting,true,"reconciliation must queue behind the budget guard");
      assert.deepEqual(await status(h),{status:"unknown_pending",settled_cents:null});
    } finally {
      await blocker.query("rollback");
      blocker.release();
      await result;
    }
    assert.deepEqual(await status(h),{status:"released",settled_cents:0});
    assert.equal((await reserve()).status,"reserved");
    const large=await recovered({fallback:true});
    const actual=await evidence(large,2147483647);
    await finance.fetch(reconcile,actual,"POST",201);
    const used=(await finance.fetch(ledger)).by_instance.find((i:any)=>i.instance_id===large.instance_id);
    assert.ok(used.today_used_or_reserved_cents>2147483647);
    assert.ok((await finance.fetch("/staff/admin/ai/overview")).metrics.reconciled_billed_cents>2147483647);
    await assert.rejects(transaction(db=>reserveAiBudgetAtomic(db,{
      reservationKey:"w18-at-cap-"+randomUUID(),instanceId:large.instance_id,modelId:large.model,
      rateVersionId:large.rateId,purposeCode:purpose,estimatedCents:1,actorUserId:endpoint.created_by,
    })),{code:"AI_BUDGET_EXCEEDED"});
  });
});
