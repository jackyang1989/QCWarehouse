import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { createHash, createHmac, randomUUID } from "node:crypto";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { after, before, test } from "node:test";
import { resetTestPublicSchema } from "./_helpers/reset-public-schema";
import { partitionTranslationFields, TRANSLATION_FIELDS_PER_REQUEST } from "../packages/core/translation-fields";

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
const { pool } = await import("../packages/db");
const { workOnce, workPoolOnce } = await import("../packages/core/worker");
const { claimNextOutboxJobForPool, failOutboxJobFenced } = await import("../packages/core/worker-runtime");
const { processTranslationJob } = await import("../packages/core/ai-translation-service");
const { registerTestAllowedAiEndpointOrigin } = await import("../packages/core/ai-adapter");
const { resolvePortalRoute, canOpenStaffPage } = await import("../packages/core/portal-routes");

function sha256(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

let aiCallCount = 0;
let failFields = new Set<string>();
let failPrimary = false;
let fallbackCalls = 0;
let breakResponse: "primary" | "fallback" | "body" | "stall" | "malformed" | undefined;
// One-shot actions after the isolated adapter has actually received a request.
// The HTTP request itself, not a database status edit, marks the in-flight boundary.
let duringCatalogCall: (()=>Promise<void>) | undefined;
let callbackError: unknown;

const aiServer = createServer(async (req: IncomingMessage, res: ServerResponse) => {
  const url = new URL(req.url ?? "/", "http://127.0.0.1");
  const chunks: Buffer[] = [];
  for await (const c of req) chunks.push(c as Buffer);
  const body = chunks.length ? (JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, any>) : {};

  if (req.method === "GET" && url.pathname.endsWith("/models")) {
    res.writeHead(200, { "content-type": "application/json", "x-request-id": "req_models_w20" });
    res.end(JSON.stringify({ object: "list", data: [{ id: "gpt-4o-mini" }] }));
    return;
  }

  aiCallCount += 1;
  const userJson = JSON.parse(String(body.input ?? body.messages?.[1]?.content ?? "{}"));
  const srcItems = Array.isArray(userJson.untrusted_items) ? userJson.untrusted_items : [];
  const tgtLoc = String(userJson.target_locale ?? "en-US");

  const fallback=url.pathname.startsWith("/fallback/");
  if(fallback) fallbackCalls++;
  if(duringCatalogCall && srcItems.some((it:any)=>it.field_id==="display_name")) {
    const edit=duringCatalogCall;
    duringCatalogCall=undefined;
    try { await edit(); } catch(error) { callbackError=error; }
  }
  const shouldFailAll = (failPrimary && !fallback) || srcItems.some((it: any) => failFields.has(String(it.field_id)));
  if (shouldFailAll) {
    res.writeHead(500, { "content-type": "application/json", "x-request-id": "req_w20_500" });
    res.end(JSON.stringify({ error: { message: "Simulated provider failure for retry test" } }));
    return;
  }

  // Read the entire POST first. These faults are after delivery, not local
  // validation failures. Never fabricate a database outcome for the worker.
  if (breakResponse === (fallback ? "fallback" : "primary")) {
    res.destroy();
    return;
  }
  if (breakResponse === "body" || breakResponse === "stall" || breakResponse === "malformed") {
    res.writeHead(200, { "content-type": "application/json", "x-request-id": "req_w20_partial" });
    if (breakResponse === "malformed") {
      res.end("not JSON");
    } else {
      const stall = breakResponse === "stall";
      res.write('{"choices":[', () => {
        if (!stall) res.destroy();
      });
      if (stall) {
        // Bound fixture lifetime even if the client fails to enforce its deadline.
        const watchdog = setTimeout(() => res.destroy(), 5000);
        res.on("close", () => clearTimeout(watchdog));
      }
    }
    return;
  }

  const items = srcItems.map((it: any) => ({
    field_id: String(it.field_id),
    target_locale: tgtLoc,
    translated_text:
      tgtLoc === "en-US" ? `Translated ${it.source_text}` : `已翻译：${it.source_text}`,
    status: "translated",
    warnings: [],
  }));

  res.writeHead(200, { "content-type": "application/json", "x-request-id": `req_w20_${aiCallCount}` });
  res.end(
    JSON.stringify({
      id: `cmpl_w20_${aiCallCount}`,
      model: String(body.model ?? "gpt-4o-mini"),
      choices: [{ index: 0, finish_reason: "stop", message: { role: "assistant", content: JSON.stringify({ items }) } }],
      usage: { prompt_tokens: 70, completion_tokens: 30 },
    }),
  );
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
    const contentType = res.headers.get("content-type") ?? "";
    const data = contentType.includes("text/csv") ? await res.text() : await res.json();
    assert.equal(
      res.status,
      expected,
      `${method} ${path} -> expected ${expected}, got ${res.status}: ${typeof data === "string" ? data : JSON.stringify(data)}`,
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

  const admin2Id = randomUUID();
  const admin2EmailId = randomUUID();
  await pool.query("insert into users(id, display_name, status) values($1, 'Admin2 W20', 'active')", [admin2Id]);
  await pool.query(
    "insert into user_emails(id, user_id, original_email, normalized_email, is_primary, verified_at, login_enabled) values($1,$2,$3,$4,true,now(),true)",
    [admin2EmailId, admin2Id, "admin2.w20@qcw.test", "admin2.w20@qcw.test"],
  );
  await pool.query(
    "insert into auth_identities(user_id, provider, issuer, subject, status, linked_at, email_id) values($1,'email_otp','qcwarehouse',($2::uuid)::text,'active',now(),$2)",
    [admin2Id, admin2EmailId],
  );
  await pool.query("insert into staff_roles(user_id, role) values($1, 'super_admin')", [admin2Id]);
  await pool.query(
    "insert into staff_profiles(user_id, employee_no, work_email, employment_status, account_security_status) values($1, 'EMP-W20A', 'admin2.w20@qcw.test', 'active', 'active')",
    [admin2Id],
  );

  // Seed template_admin staff account for RBAC verification
  const tplId = randomUUID();
  const tplEmailId = randomUUID();
  await pool.query("insert into users(id, display_name, status) values($1, 'TplAdmin W20', 'active')", [tplId]);
  await pool.query(
    "insert into user_emails(id, user_id, original_email, normalized_email, is_primary, verified_at, login_enabled) values($1,$2,$3,$4,true,now(),true)",
    [tplEmailId, tplId, "tpl.w20@qcw.test", "tpl.w20@qcw.test"],
  );
  await pool.query(
    "insert into auth_identities(user_id, provider, issuer, subject, status, linked_at, email_id) values($1,'email_otp','qcwarehouse',($2::uuid)::text,'active',now(),$2)",
    [tplId, tplEmailId],
  );
  await pool.query("insert into staff_roles(user_id, role) values($1, 'template_admin')", [tplId]);
  await pool.query(
    "insert into staff_profiles(user_id, employee_no, work_email, employment_status, account_security_status) values($1, 'EMP-W20T', 'tpl.w20@qcw.test', 'active', 'active')",
    [tplId],
  );

  // Seed pure inspector-only staff account (demo inspector@qcw.test also carries template_admin)
  const inspOnlyId = randomUUID();
  const inspOnlyEmailId = randomUUID();
  await pool.query("insert into users(id, display_name, status) values($1, 'InspOnly W20', 'active')", [inspOnlyId]);
  await pool.query(
    "insert into user_emails(id, user_id, original_email, normalized_email, is_primary, verified_at, login_enabled) values($1,$2,$3,$4,true,now(),true)",
    [inspOnlyEmailId, inspOnlyId, "insp.only.w20@qcw.test", "insp.only.w20@qcw.test"],
  );
  await pool.query(
    "insert into auth_identities(user_id, provider, issuer, subject, status, linked_at, email_id) values($1,'email_otp','qcwarehouse',($2::uuid)::text,'active',now(),$2)",
    [inspOnlyId, inspOnlyEmailId],
  );
  await pool.query("insert into staff_roles(user_id, role) values($1, 'inspector')", [inspOnlyId]);
  await pool.query(
    "insert into staff_profiles(user_id, employee_no, work_email, employment_status, account_security_status) values($1, 'EMP-W20I', 'insp.only.w20@qcw.test', 'active', 'active')",
    [inspOnlyId],
  );
});

after(async () => {
  registerTestAllowedAiEndpointOrigin(null);
  await new Promise<void>((resolve) => aiServer.close(() => resolve()));
  await pool.end();
});

test("PKG-3 Wave 20 (TASK-193): dynamic translation component workflow, diffs, human-lock protection, batches & real consumers", async (suite) => {
  const admin1 = new Client();
  await admin1.loginWithMfa("admin@qcw.test");
  const admin2 = new Client();
  await admin2.loginWithMfa("admin2.w20@qcw.test");
  const reviewer = new Client();
  await reviewer.loginWithMfa("reviewer@qcw.test");
  const tplAdmin = new Client();
  await tplAdmin.loginWithMfa("tpl.w20@qcw.test");
  const inspector = new Client();
  await inspector.loginWithMfa("insp.only.w20@qcw.test");
  const customer = new Client();
  await customer.loginWithMfa("customer@qcw.test");

  const support=new Client();
  const names="/staff/admin/category-localizations";
  const editor="/staff/admin/i18n/translations";
  const actions="/staff/admin/translations";
  const entity="category_label_draft";
  const labelsFor=async (id:string)=>(await reviewer.fetch(`${editor}?entity_type=${entity}&entity_id=${id}`))
    .translations.sort((a:{revision:number},b:{revision:number})=>b.revision-a.revision);
  const manual=(id:string,revision:number,source:string,target:string)=>({
    entity_type:entity,entity_id:id,field_key:"display_name",source_revision:revision,source_text:source,
    source_locale:"zh-CN",locale:"en-US",translated_text:target,translator_kind:"human",submit_for_review:true,
  });
  const approve=(id:string)=>reviewer.fetch(`${editor}/${id}/decide`,{decision:"approve"});
  const publish=(id:string,targetId:string,expected=200)=>reviewer.fetch(`${names}/${id}/publish`,{translation_id:targetId},"POST",expected);
  const visitor=new Client();
  const options=async ()=>(await visitor.fetch("/public/inquiry-categories")).categories as {id:string;label:string;label_zh?:string}[];
  const race=async (a:Promise<unknown>,b:Promise<unknown>)=>{
    const result=await Promise.allSettled([a,b]);
    assert.equal(result.filter(v=>v.status==="fulfilled").length,1);
    const conflict=result.find(v=>v.status==="rejected");
    assert(conflict && conflict.reason instanceof Error);
    assert.match(conflict.reason.message,/expected 200, got 409:/);
  };

  await suite.test("T01b: category draft without a provider remains private; human fallback and withdrawal",async()=>{
    const slug="local-source-w20";
    const input={slug,base_revision:0,source_locale:"zh-CN",source_text:"轻薄夹克"};
    const before=await options();
    assert(before.some(c=>c.label==="Apparel"),"The English inquiry contract remains intact");
    const key=randomUUID(), calls=aiCallCount;
    const draft=await tplAdmin.fetch(names,input,"POST",200,key);
    assert.equal(draft.translation,"manual_fallback");
    assert.deepEqual(await tplAdmin.fetch(names,input,"POST",200,key),draft);
    assert.equal((await tplAdmin.fetch(names,{...input,draft_id:draft.id})).translation,"unchanged");
    assert.equal((await labelsFor(draft.id))[0].status,"untranslated");
    assert.equal(aiCallCount,calls);
    assert.deepEqual(await options(),before);
    assert.equal((await pool.query("select 1 from categories where slug=$1",[slug])).rowCount,0);
    await tplAdmin.fetch("/staff/admin/categories",{slug,labels:{"zh-CN":"抢先占位",en:"Duplicate"}},"POST",409);
    await visitor.fetch("/public/inquiries",{email:"local-test@qcw.test",category_id:draft.id,
      description:"Try an unpublished category",sample_count:1},"POST",422);
    const entry=manual(draft.id,1,input.source_text,"Light jackets");
    const human=(await tplAdmin.fetch(editor,entry,"POST",201)).translation;
    assert.equal(human.status,"pending_review");
    await approve(human.id);
    assert.deepEqual(await options(),before);
    await reviewer.fetch(`${names}/${draft.id}/withdraw`,{},"POST",403);
    assert.equal((await tplAdmin.fetch(`${names}/${draft.id}/withdraw`,{})).state,"withdrawn");
    await publish(draft.id,human.id,409);
    await tplAdmin.fetch(editor,entry,"POST",409);
    assert.deepEqual(await options(),before);
  });

  const knowledgeEntityId = randomUUID();
  await suite.test("T01a: large template forms retain every field and honor the request contract", async () => {
    const fields = Array.from({length:TRANSLATION_FIELDS_PER_REQUEST+13},(_, index) => ({
      field_key:`check_${index+1}`, source_text:`检查工作项 ${index+1}`, source_revision:3,
    }));
    const batches = partitionTranslationFields(fields);
    assert.deepEqual(batches.map(batch=>batch.length),[TRANSLATION_FIELDS_PER_REQUEST,13]);
    assert.deepEqual(batches.flat(),fields);
    for (const batch of batches) {
      const response = await tplAdmin.fetch("/staff/admin/translations/request",{
        mode:"auto_blur",entity_type:"inspection_template",entity_id:knowledgeEntityId,
        fields:batch,
      },"POST",200);
      assert.equal(response.manual_fallback,true);
      assert.equal(response.queued,false);
    }
  });

  await suite.test("T01: manual fallback when unconfigured, glossary-first hit, non-translatable guard, and auto_blur/whole_form dedupe", async () => {
    // When no AI route is configured yet, auto_blur degrades honestly without blocking drafts, and explicit whole_form returns 409 AI_ROUTE_NOT_CONFIGURED
    const noRouteAuto = await tplAdmin.fetch(
      "/staff/admin/translations/request",
      {
        mode: "auto_blur",
        purpose_code: "KNOWLEDGE_TRANSLATION_DRAFT",
        entity_type: "inspection_template",
        entity_id: knowledgeEntityId,
        source_locale: "zh-CN",
        target_locale: "en-US",
        fields: [{ field_key: "title", source_text: "圆领针织短袖成衣检查规范", source_revision: 1 }],
      },
      "POST",
      200,
    );
    assert.equal(noRouteAuto.queued, false);
    assert.equal(noRouteAuto.manual_fallback, true);
    assert.equal(noRouteAuto.reason, "AI_ROUTE_NOT_CONFIGURED");

    const noRouteExplicit = await tplAdmin.fetch(
      "/staff/admin/translations/request",
      {
        mode: "whole_form",
        purpose_code: "KNOWLEDGE_TRANSLATION_DRAFT",
        entity_type: "inspection_template",
        entity_id: knowledgeEntityId,
        fields: [{ field_key: "title", source_text: "圆领针织短袖成衣检查规范" }],
      },
      "POST",
      409,
    );
    assert.equal(noRouteExplicit.error.code, "AI_ROUTE_NOT_CONFIGURED");

    // Non-translatable fields (sku_code, price_cents, etc.) must be rejected with 422 NON_TRANSLATABLE_FIELD
    const badField = await tplAdmin.fetch(
      "/staff/admin/translations/request",
      {
        mode: "single_field",
        purpose_code: "KNOWLEDGE_TRANSLATION_DRAFT",
        entity_type: "service_offer",
        entity_id: randomUUID(),
        fields: [{ field_key: "sku_code", source_text: "SKU-APP-01" }],
      },
      "POST",
      422,
    );
    assert.equal(badField.error.code, "NON_TRANSLATABLE_FIELD");

    // Configure & approve Wave 18 instance/model + Wave 19 prompts/evals/route for KNOWLEDGE_TRANSLATION_DRAFT
    const inst = await admin1.fetch(
      "/staff/admin/ai/instances",
      {
        instance_key: "w20-primary",
        display_name: "W20 AI Studio",
        adapter_type: "openai_compatible",
        api_protocol: "openai_chat_completions",
        environment: "production",
        base_url: `${aiOrigin}/v1`,
        data_region_policy: "US-ZDR",
        allowed_purposes: ["KNOWLEDGE_TRANSLATION_DRAFT", "CMS_TEMPLATE_TRANSLATION_DRAFT"],
      },
      "POST",
      201,
    );
    await admin1.fetch(`/staff/admin/ai/instances/${inst.instance.id}/secrets`, { secret_name: "api_key", secret_value: "sk-w20-123456" }, "POST", 201);
    await admin1.fetch(`/staff/admin/ai/instances/${inst.instance.id}/probe`, {}, "POST", 200);
    await admin2.fetch(`/staff/admin/ai/instances/${inst.instance.id}/approve`, {}, "POST", 200);

    const mod = await admin1.fetch(
      `/staff/admin/ai/instances/${inst.instance.id}/models`,
      { requested_model_id: "gpt-4o-mini", supports_structured_output: true },
      "POST",
      201,
    );
    await admin1.fetch(
      `/staff/admin/ai/models/${mod.model.id}/rates`,
      { currency: "USD", input_micros_per_1k_tokens: 150, output_micros_per_1k_tokens: 600, rate_source: "official_schedule" },
      "POST",
      201,
    );
    await admin1.fetch(`/staff/admin/ai/models/${mod.model.id}/test`, { target_locale: "en-US" }, "POST", 200);
    await admin2.fetch(`/staff/admin/ai/models/${mod.model.id}/approve`, {}, "POST", 200);

    await admin1.fetch("/staff/admin/ai/prompts/seed", {}, "POST", 201);
    await admin1.fetch("/staff/admin/ai/evals/seed", {}, "POST", 201);
    const prompts = (await admin1.fetch("/staff/admin/ai/prompts?purpose_code=KNOWLEDGE_TRANSLATION_DRAFT")).prompts;
    await admin2.fetch(`/staff/admin/ai/prompts/${prompts[0].id}/publish`, {}, "POST", 200);

    const routeDraft = await admin1.fetch(
      "/staff/admin/ai/routes",
      {
        purpose_code: "KNOWLEDGE_TRANSLATION_DRAFT",
        primary_instance_id: inst.instance.id,
        primary_model_id: mod.model.id,
        prompt_version_id: prompts[0].id,
      },
      "POST",
      201,
    );
    const evalRun = await admin1.fetch(
      "/staff/admin/ai/evals/run",
      {
        purpose_code: "KNOWLEDGE_TRANSLATION_DRAFT",
        route_version_id: routeDraft.route.id,
        candidates_by_case_code: {
          "EVAL-POM-HALF-CHEST":
            "Flat 1/2 chest width measured 2.5 cm below armhole, tolerance -0.5 cm to +0.5 cm.",
        },
      },
      "POST",
      201,
    );
    await reviewer.fetch(`/staff/admin/ai/evals/${evalRun.eval_run.id}/review`, { decision: "approved", notes: "OK" }, "POST", 200);
    await admin2.fetch(`/staff/admin/ai/routes/${routeDraft.route.id}/publish`, {}, "POST", 200);

    // Approved glossary term exact match resolves immediately at ZERO AI spend
    const gTerm = await admin1.fetch(
      "/staff/admin/ai/glossary",
      {
        domain: "apparel_qc",
        term_key: "pom_half_chest",
        source_locale: "zh-CN",
        source_term: "平铺半胸宽",
        target_locale: "en-US",
        target_term: "1/2 Flat Chest Width",
      },
      "POST",
      201,
    );
    await reviewer.fetch(`/staff/admin/ai/glossary/${gTerm.term.id}/approve`, {}, "POST", 200);

    const aiCallsBefore = aiCallCount;
    const mixedForm = await tplAdmin.fetch(
      "/staff/admin/translations/request",
      {
        mode: "whole_form",
        purpose_code: "KNOWLEDGE_TRANSLATION_DRAFT",
        entity_type: "inspection_template",
        entity_id: knowledgeEntityId,
        fields: [
          { field_key: "pom_name", source_text: "平铺半胸宽", source_revision: 1 },
          { field_key: "description", source_text: "腋下 2.5 cm 处测量并拍照留存", source_revision: 1 },
        ],
      },
      "POST",
      201 === 201 ? 200 : 200,
    );
    assert.equal(mixedForm.glossary_applied.length, 1);
    assert.equal(mixedForm.queued, true);

    // Repeating auto_blur for the same queued field deduplicates without creating another AI job
    const dupBlur = await tplAdmin.fetch(
      "/staff/admin/translations/request",
      {
        mode: "auto_blur",
        purpose_code: "KNOWLEDGE_TRANSLATION_DRAFT",
        entity_type: "inspection_template",
        entity_id: knowledgeEntityId,
        fields: [{ field_key: "description", source_text: "腋下 2.5 cm 处测量并拍照留存", source_revision: 1 }],
      },
      "POST",
      200,
    );
    assert.equal(dupBlur.queued, false);
    assert(dupBlur.deduplicated.length > 0 || dupBlur.skipped_protected.length > 0);

    await workOnce();
    assert.equal(aiCallCount, aiCallsBefore + 1, "Exact glossary hit must consume 0 AI calls; only uncached description calls AI once");
  });

  await suite.test("T02: human_locked protection, late stale candidates, diff/apply & optimistic concurrency conflict", async () => {
    const entId = randomUUID();
    // 1. Human saves & locks translation for `name`
    const humanCreated = await tplAdmin.fetch(
      "/staff/admin/i18n/translations",
      {
        entity_type: "defect_type",
        entity_id: entId,
        field_key: "name",
        locale: "en-US",
        source_locale: "zh-CN",
        source_revision: 1,
        source_text: "领口跳针",
        translated_text: "Collar Skipped Stitch (Verified)",
        translator_kind: "human",
      },
      "POST",
      201,
    );
    await reviewer.fetch(`/staff/admin/i18n/translations/${humanCreated.translation.id}/decide`, { decision: "lock_human" }, "POST", 200);

    // 2. Explicit force_retranslate runs AI, but NEVER overwrites human_locked row; stages candidate_text instead!
    await admin1.fetch(
      "/staff/admin/translations/request",
      {
        mode: "force_retranslate",
        purpose_code: "KNOWLEDGE_TRANSLATION_DRAFT",
        entity_type: "defect_type",
        entity_id: entId,
        fields: [{ field_key: "name", source_text: "领口跳针", source_revision: 1 }],
      },
      "POST",
      200,
    );
    await workOnce();

    const diff = await reviewer.fetch(`/staff/admin/translations/${humanCreated.translation.id}/diff`);
    assert.equal(diff.current_text, "Collar Skipped Stitch (Verified)");
    assert.equal(diff.candidate_status, "pending_apply");
    assert(diff.candidate_text.includes("领口跳针"));

    // Optimistic concurrency: stale expected_revision -> 409 REVISION_CONFLICT
    const revConflict = await reviewer.fetch(
      `/staff/admin/translations/${humanCreated.translation.id}/apply-candidate`,
      { expected_revision: 99, confirm_overwrite_human_lock: true },
      "POST",
      409,
    );
    assert.equal(revConflict.error.code, "REVISION_CONFLICT");

    // Attempting apply without confirm_overwrite_human_lock -> 409 HUMAN_TRANSLATION_LOCKED
    const lockedErr = await reviewer.fetch(
      `/staff/admin/translations/${humanCreated.translation.id}/apply-candidate`,
      { expected_revision: 1, confirm_overwrite_human_lock: false },
      "POST",
      409,
    );
    assert.equal(lockedErr.error.code, "HUMAN_TRANSLATION_LOCKED");

    // 3. Late candidate arrival AFTER source_text changed -> marked stale_candidate & blocked from apply!
    await tplAdmin.fetch(
      "/staff/admin/translations/request",
      {
        mode: "single_field",
        purpose_code: "KNOWLEDGE_TRANSLATION_DRAFT",
        entity_type: "defect_type",
        entity_id: entId,
        fields: [{ field_key: "severity_note", source_text: "原始严重度说明 A", source_revision: 1 }],
      },
      "POST",
      200,
    );
    // Human updates source text to rev 2 BEFORE worker finishes rev 1 job!
    const v2Human = await tplAdmin.fetch(
      "/staff/admin/i18n/translations",
      {
        entity_type: "defect_type",
        entity_id: entId,
        field_key: "severity_note",
        locale: "en-US",
        source_locale: "zh-CN",
        source_revision: 2,
        source_text: "修改后严重度说明 B",
        translated_text: "Revised Severity Note B",
        translator_kind: "human",
      },
      "POST",
      201,
    );
    await workOnce();

    const staleDiff = await reviewer.fetch(`/staff/admin/translations/${v2Human.translation.id}/diff`);
    assert.equal(staleDiff.current_text, "Revised Severity Note B");
    assert.equal(staleDiff.candidate_status, "stale_candidate");
    const applyStale = await reviewer.fetch(
      `/staff/admin/translations/${v2Human.translation.id}/apply-candidate`,
      { expected_revision: Number(v2Human.translation.revision), confirm_overwrite_human_lock: true },
      "POST",
      409,
    );
    assert.equal(applyStale.error.code, "STALE_TRANSLATION_CANDIDATE");
  });

  await suite.test("T03: stale-on-source-edit, publication completeness gate, and SoD publish", async () => {
    const entId = randomUUID();
    const f1 = await tplAdmin.fetch(
      "/staff/admin/i18n/translations",
      {
        entity_type: "service_offer",
        entity_id: entId,
        field_key: "title",
        locale: "en-US",
        source_locale: "zh-CN",
        source_revision: 1,
        source_text: "标准逐件查验",
        translated_text: "Standard Item Inspection",
        translator_kind: "human",
        submit_for_review: true,
      },
      "POST",
      201,
    );

    // Missing `summary` field blocks entity publish (409 LOCALE_PUBLICATION_BLOCKED)
    const missingBlock = await reviewer.fetch(
      "/staff/admin/translations/publish-entity",
      {
        entity_type: "service_offer",
        entity_id: entId,
        required_fields: ["title", "summary"],
        required_locales: ["en-US"],
      },
      "POST",
      409,
    );
    assert.equal(missingBlock.error.code, "LOCALE_PUBLICATION_BLOCKED");

    // Even if `summary` exists as machine_draft / pending AI, publish-entity blocks it; once human-reviewed & different author, reviewer publishes cleanly!
    const summary = await tplAdmin.fetch(
      "/staff/admin/i18n/translations",
      {
        entity_type: "service_offer",
        entity_id: entId,
        field_key: "summary",
        locale: "en-US",
        source_locale: "zh-CN",
        source_revision: 1,
        source_text: "逐件尺量与拍照",
        translated_text: "Piece-by-piece measurement & photos",
        translator_kind: "human",
        submit_for_review: true,
      },
      "POST",
      201,
    );

    // Author (`tplAdmin` doesn't have reviewer role; test `admin1` authoring & failing SoD self-publish vs `reviewer` publishing)
    const selfDoc = await admin1.fetch(
      "/staff/admin/i18n/translations",
      {
        entity_type: "service_offer",
        entity_id: entId,
        field_key: "disclaimer",
        locale: "en-US",
        source_locale: "zh-CN",
        source_revision: 1,
        source_text: "非破坏性查验",
        translated_text: "Non-destructive inspection",
        translator_kind: "human",
        submit_for_review: true,
      },
      "POST",
      201,
    );
    const unreviewed = await reviewer.fetch(
      "/staff/admin/translations/publish-entity",
      { entity_type: "service_offer", entity_id: entId, required_fields: ["title", "summary", "disclaimer"], required_locales: ["en-US"] },
      "POST",
      409,
    );
    assert.equal(unreviewed.error.code, "LOCALE_PUBLICATION_BLOCKED");
    for (const { translation } of [f1, summary, selfDoc]) {
      await reviewer.fetch(`/staff/admin/i18n/translations/${translation.id}/decide`, { decision: "approve" }, "POST", 200);
    }
    const selfPub = await admin1.fetch(
      "/staff/admin/translations/publish-entity",
      {
        entity_type: "service_offer",
        entity_id: entId,
        required_fields: ["title", "summary", "disclaimer"],
        required_locales: ["en-US"],
      },
      "POST",
      403,
    );
    assert.equal(selfPub.error.code, "SOD_VIOLATION");

    const pubOk = await reviewer.fetch(
      "/staff/admin/translations/publish-entity",
      {
        entity_type: "service_offer",
        entity_id: entId,
        required_fields: ["title", "summary", "disclaimer"],
        required_locales: ["en-US"],
      },
      "POST",
      200,
    );
    assert.equal(pubOk.published_count, 3);
    void f1;
    void selfDoc;

    // Editing source marks published translation `stale` & blocks re-publish check until updated
    await admin1.fetch(
      "/staff/admin/i18n/translations/mark-stale",
      { entity_type: "service_offer", entity_id: entId, field_key: "title", new_source_text: "升级版逐件查验" },
      "POST",
      200,
    );
    const checkAfterStale = await reviewer.fetch(
      "/staff/admin/translations/publish-check",
      {
        entity_type: "service_offer",
        entity_id: entId,
        required_fields: ["title", "summary"],
        required_locales: ["en-US"],
      },
      "POST",
      200,
    );
    assert.equal(checkAfterStale.ready, false);
    assert.equal(checkAfterStale.blockers[0].status, "stale");

    // Re-translating stale `title` preserves v1 history cleanly and creates v2 without falsely flagging stale_candidate
    await tplAdmin.fetch(
      "/staff/admin/translations/request",
      {
        mode: "single_field",
        purpose_code: "KNOWLEDGE_TRANSLATION_DRAFT",
        entity_type: "service_offer",
        entity_id: entId,
        fields: [{ field_key: "title", source_text: "升级版逐件查验", source_revision: 2 }],
      },
      "POST",
      200,
    );
    while (await workOnce()) {}
    const titleHist = await admin1.fetch(
      `/staff/admin/i18n/translations?entity_type=service_offer&entity_id=${entId}&locale=en-US`,
    );
    const titleRows = titleHist.translations.filter((t: any) => t.field_key === "title");
    assert.equal(titleRows.length, 2);
    const latestTitle = titleRows[0];
    assert.equal(latestTitle.status, "machine_draft");
    assert.notEqual(latestTitle.candidate_status, "stale_candidate");
    const olderTitle = titleRows[1];
    assert.equal(olderTitle.source_text, "标准逐件查验", "Historical source_text must never be mutated in-place");

    // Staged candidate rejected via reject-candidate MUST NOT be applicable later (409 RECORD_CONFLICT)
    const sumDraft = await admin1.fetch(
      `/staff/admin/i18n/translations?entity_type=service_offer&entity_id=${entId}&locale=en-US`,
    );
    const sumRow = sumDraft.translations.find((t: any) => t.field_key === "summary");
    await admin1.fetch(
      "/staff/admin/translations/request",
      {
        mode: "force_retranslate",
        purpose_code: "KNOWLEDGE_TRANSLATION_DRAFT",
        entity_type: "service_offer",
        entity_id: entId,
        fields: [{ field_key: "summary", source_text: "逐件尺量与拍照", source_revision: 1 }],
      },
      "POST",
      200,
    );
    while (await workOnce()) {}
    await reviewer.fetch(`/staff/admin/translations/${sumRow.id}/reject-candidate`, {}, "POST", 200);
    const applyRej = await reviewer.fetch(
      `/staff/admin/translations/${sumRow.id}/apply-candidate`,
      { confirm_overwrite_human_lock: true },
      "POST",
      409,
    );
    assert.equal(applyRej.error.code, "RECORD_CONFLICT");
  });

  await suite.test("T04: multi-entity batch preview (cost + protected skip), pause/resume/retry-failed, cancel & CSV formula-safe export", async () => {
    const eProtected = randomUUID();
    const locked = await tplAdmin.fetch(
      "/staff/admin/i18n/translations",
      {
        entity_type: "batch_doc",
        entity_id: eProtected,
        field_key: "safe_title",
        locale: "en-US",
        source_locale: "zh-CN",
        source_revision: 1,
        source_text: "人工已审词条",
        translated_text: "Verified Manual Title",
        translator_kind: "human",
      },
      "POST",
      201,
    );
    await reviewer.fetch(`/staff/admin/i18n/translations/${locked.translation.id}/decide`, { decision: "lock_human" }, "POST", 200);

    const eItem1 = randomUUID();
    const preview = await tplAdmin.fetch(
      "/staff/admin/translations/batches/preview",
      {
        purpose_code: "KNOWLEDGE_TRANSLATION_DRAFT",
        source_locale: "zh-CN",
        target_locale: "en-US",
        items: [
          { entity_type: "batch_doc", entity_id: eProtected, field_key: "safe_title", source_text: "人工已审词条" },
          { entity_type: "batch_doc", entity_id: eItem1, field_key: "pom_label", source_text: "平铺半胸宽" },
          { entity_type: "batch_doc", entity_id: eItem1, field_key: "fail_then_ok", source_text: "=CMD('calc') 缝线公差 1.5 cm" },
        ],
      },
      "POST",
      200,
    );
    assert.equal(preview.skipped_protected_items, 1);
    assert.equal(preview.glossary_hits, 1);
    assert.equal(preview.total_to_process, 2);
    assert.equal(typeof preview.estimated_cost_cents, "number");

    // Launch batch while `fail_then_ok` will fail first, then pause -> verify pause blocks worker execution
    const bKey = `batch-w20-${randomUUID()}`;
    const createdBatch = await tplAdmin.fetch(
      "/staff/admin/translations/batches",
      {
        idempotency_key: bKey,
        purpose_code: "KNOWLEDGE_TRANSLATION_DRAFT",
        source_locale: "zh-CN",
        target_locale: "en-US",
        items: [
          { entity_type: "batch_doc", entity_id: eProtected, field_key: "safe_title", source_text: "人工已审词条" },
          { entity_type: "batch_doc", entity_id: eItem1, field_key: "pom_label", source_text: "平铺半胸宽" },
          { entity_type: "batch_doc", entity_id: eItem1, field_key: "fail_then_ok", source_text: "=CMD('calc') 缝线公差 1.5 cm" },
        ],
      },
      "POST",
      201,
    );
    const batchId = createdBatch.batch.id as string;

    // Pause before worker runs -> worker must NOT call AI while paused!
    await tplAdmin.fetch(`/staff/admin/translations/batches/${batchId}/pause`, {}, "POST", 200);
    const aiBeforePause = aiCallCount;
    while (await workOnce()) {}
    assert.equal(aiCallCount, aiBeforePause, "Paused batch job must not call upstream AI provider");

    // Resume + simulate failure on `fail_then_ok`, verify `partial_failed` or `failed`, then retry failed!
    failFields = new Set(["fail_then_ok"]);
    await tplAdmin.fetch(`/staff/admin/translations/batches/${batchId}/resume`, {}, "POST", 200);
    while (await workOnce()) {}
    failFields = new Set();

    const detailFail = await tplAdmin.fetch(`/staff/admin/translations/batches/${batchId}`);
    assert.equal(detailFail.batch.status, "partial_failed");

    await tplAdmin.fetch(`/staff/admin/translations/batches/${batchId}/retry-failed`, {}, "POST", 200);
    while (await workOnce()) {}

    const detailDone = await tplAdmin.fetch(`/staff/admin/translations/batches/${batchId}`);
    assert.equal(detailDone.batch.status, "completed");

    // Verify CSV export requires super_admin + MFA and neutralizes formula injection `=CMD(...)`
    await tplAdmin.fetch(`/staff/admin/translations/batches/${batchId}/export`, undefined, "GET", 403);
    const csvText = (await admin1.fetch(`/staff/admin/translations/batches/${batchId}/export`, undefined, "GET", 200)) as string;
    assert(csvText.includes(`"'=CMD('calc')`), "CSV formula injection trigger must be neutralized with leading single quote");

    // Cancel a fresh queued batch before worker execution -> queued job cancelled cleanly
    const cancelBatch = await tplAdmin.fetch(
      "/staff/admin/translations/batches",
      {
        idempotency_key: `batch-cancel-${randomUUID()}`,
        purpose_code: "KNOWLEDGE_TRANSLATION_DRAFT",
        source_locale: "zh-CN",
        target_locale: "en-US",
        items: [{ entity_type: "batch_doc", entity_id: randomUUID(), field_key: "note", source_text: "待取消批量条目" }],
      },
      "POST",
      201,
    );
    await tplAdmin.fetch(`/staff/admin/translations/batches/${cancelBatch.batch.id}/cancel`, {}, "POST", 200);
    const aiBeforeCancel = aiCallCount;
    while (await workOnce()) {}
    assert.equal(aiCallCount, aiBeforeCancel);
    const cancelledDetail = await tplAdmin.fetch(`/staff/admin/translations/batches/${cancelBatch.batch.id}`);
    assert.equal(cancelledDetail.batch.status, "cancelled");

    // Multi-entity batch where two entities fail on SAME field_key (`name`) -> retryFailedBatchItems splits per entity without colliding!
    const multiA = randomUUID();
    const multiB = randomUUID();
    const multiBatch = await tplAdmin.fetch(
      "/staff/admin/translations/batches",
      {
        idempotency_key: `batch-multi-retry-${randomUUID()}`,
        purpose_code: "KNOWLEDGE_TRANSLATION_DRAFT",
        source_locale: "zh-CN",
        target_locale: "en-US",
        items: [
          { entity_type: "pom", entity_id: multiA, field_key: "name", source_text: "前衣长 A 68.5 cm" },
          { entity_type: "pom", entity_id: multiB, field_key: "name", source_text: "后衣长 B 70.0 cm" },
        ],
      },
      "POST",
      201,
    );
    failFields = new Set(["name"]);
    while (await workOnce()) {}
    failFields = new Set();
    const multiFailed = await tplAdmin.fetch(`/staff/admin/translations/batches/${multiBatch.batch.id}`);
    assert.equal(multiFailed.batch.status, "failed");

    const multiRetry = await tplAdmin.fetch(`/staff/admin/translations/batches/${multiBatch.batch.id}/retry-failed`, {}, "POST", 200);
    assert.equal(multiRetry.retried_count, 2);
    assert.equal(multiRetry.jobs.length, 2, "Retried multi-entity items must split per entity cleanly");
    while (await workOnce()) {}

    const multiDone = await tplAdmin.fetch(`/staff/admin/translations/batches/${multiBatch.batch.id}`);
    assert.equal(multiDone.batch.status, "completed");
    const trA = await admin1.fetch(`/staff/admin/i18n/translations?entity_type=pom&entity_id=${multiA}&locale=en-US`);
    const trB = await admin1.fetch(`/staff/admin/i18n/translations?entity_type=pom&entity_id=${multiB}&locale=en-US`);
    assert(trA.translations[0].translated_text.includes("68.5"));
    assert(trB.translations[0].translated_text.includes("70.0"));
  });

  await suite.test("T05: PAGE-M43 RBAC, customer workflow isolation & real catalog/template consumer bilingual flow", async () => {
    // Route RBAC parity for PAGE-M43 (`/admin/translations`)
    const route = resolvePortalRoute("/admin/translations");
    assert(route && route.view === "admin-translations");
    assert.equal(canOpenStaffPage("/admin/translations", route, ["template_admin"]), true);
    assert.equal(canOpenStaffPage("/admin/translations", route, ["reviewer"]), true);
    assert.equal(canOpenStaffPage("/admin/translations", route, ["inspector"]), false);

    // Pure inspector and customers are blocked across workflow, diff, publish-check & batch endpoints
    await inspector.fetch("/staff/admin/translations/batches", undefined, "GET", 403);
    await inspector.fetch(
      "/staff/admin/translations/request",
      { mode: "single_field", purpose_code: "KNOWLEDGE_TRANSLATION_DRAFT", entity_type: "pom", entity_id: randomUUID(), fields: [{ field_key: "name", source_text: "Test" }] },
      "POST",
      403,
    );
    await inspector.fetch(
      "/staff/admin/translations/publish-check",
      { entity_type: "pom", entity_id: randomUUID(), required_fields: ["name"], required_locales: ["en-US"] },
      "POST",
      403,
    );
    await customer.fetch(
      "/staff/admin/translations/publish-check",
      { entity_type: "pom", entity_id: randomUUID(), required_fields: ["name"], required_locales: ["en-US"] },
      "POST",
      403,
    );
    // Customer cannot spoof internal workflow prefix to pollute global i18n_dynamic_translations
    const spoofRes = await customer.fetch(
      "/ai/translations/jobs",
      {
        idempotency_key: `wf:${randomUUID()}`,
        purpose_code: "SUPPORT_INBOUND_TRANSLATE",
        entity_type: "ticket",
        entity_id: randomUUID(),
        source_locale: "en-US",
        target_locale: "zh-CN",
        items: [{ field_id: "body", source_text: "Customer private message must never leak" }],
      },
      "POST",
      403,
    );
    assert.equal(spoofRes.error.code, "FORBIDDEN");

    // Real category consumer created through `/staff/admin/categories` uses `BilingualEntityPanel` API flow end-to-end
    const catRes = await tplAdmin.fetch(
      "/staff/admin/categories",
      { slug: `knitwear-w20-${randomUUID().slice(0, 6)}`, labels: { "zh-CN": "针织运动上衣", en: "Knit Active Tops" } },
      "POST",
      200,
    );
    const deskAfter = await admin1.fetch("/staff/admin/desk");
    const createdCat = deskAfter.categories.find((c: any) => c.slug === catRes.slug);
    assert(createdCat, "Category created via business route must appear on /staff/admin/desk");

    await tplAdmin.fetch(
      "/staff/admin/translations/request",
      {
        mode: "whole_form",
        purpose_code: "KNOWLEDGE_TRANSLATION_DRAFT",
        entity_type: "category",
        entity_id: createdCat.id,
        fields: [
          { field_key: "display_name", source_text: "针织运动上衣" },
          { field_key: "scope_note", source_text: "仅开放成人常规款查验" },
        ],
      },
      "POST",
      200,
    );
    while (await workOnce()) {}

    const catTranslations = await admin1.fetch(
      `/staff/admin/i18n/translations?entity_type=category&entity_id=${createdCat.id}&locale=en-US`,
    );
    assert.equal(catTranslations.translations.length >= 2, true);
    for (const row of catTranslations.translations) {
      await reviewer.fetch(`/staff/admin/i18n/translations/${row.id}/decide`, { decision: "approve" }, "POST", 200);
    }
    const pubCat = await reviewer.fetch(
      "/staff/admin/translations/publish-entity",
      {
        entity_type: "category",
        entity_id: createdCat.id,
        required_fields: ["display_name", "scope_note"],
        required_locales: ["en-US"],
      },
      "POST",
      200,
    );
    assert.equal(pubCat.published_count, 2);
  });

  await suite.test("T06: publish the exact bilingual name through the catalog; inquiries retain the approved snapshot", async()=>{
    const slug="catalog-rain-shells";
    const initial={slug,source_locale:"zh-CN",source_text:"防雨外套",translated_text:"Rain shells",base_revision:0};
    const other={slug:"catalog-other",base_revision:0,source_text:"其他",source_locale:"zh-CN",auto_fill:false};
    for(const denied of [inspector,customer]) {
      await denied.fetch(names,undefined,"GET",403);
      await denied.fetch(names,initial,"POST",403);
    }
    await reviewer.fetch(names,initial,"POST",403);
    const authorView=await tplAdmin.fetch(names);
    assert.equal(authorView.canEdit,true); assert.equal(authorView.canPublish,false);
    const before=await options();
    const draft=await tplAdmin.fetch(names,initial);
    assert.equal(draft.translation,"manual_submitted");
    const desk=await reviewer.fetch(names);
    const row=desk.versions.find((v:{id:string})=>v.id===draft.id);
    assert.equal(desk.canPublish,true); assert.equal(desk.canEdit,false);
    assert.equal(row.en,initial.translated_text); assert.equal(row.zh,initial.source_text);
    assert(!JSON.stringify(desk).includes("admission_snapshot"));
    assert.deepEqual(await options(),before);
    const tr=(await labelsFor(draft.id))[0];
    const body={entity_type:entity,entity_id:draft.id,required_fields:["display_name"],required_locales:["en-US"]};
    const record=manual(draft.id,1,initial.source_text,initial.translated_text);
    await publish(draft.id,tr.id,409);
    await tplAdmin.fetch(`${editor}/${tr.id}/decide`,{decision:"approve"},"POST",403);
    await approve(tr.id);
    await reviewer.fetch(`${editor}/${tr.id}/decide`,{decision:"publish"},"POST",409);
    await reviewer.fetch(`${actions}/publish-entity`,body,"POST",409);
    await tplAdmin.fetch(`${names}/${draft.id}/publish`,{translation_id:tr.id},"POST",403);
    await tplAdmin.fetch(editor,{...record,source_revision:2},"POST",409);
    await tplAdmin.fetch(editor,{...record,source_text:"另一个名称"},"POST",409);
    await tplAdmin.fetch(editor,{...record,locale:"zh-CN"},"POST",409);
    await tplAdmin.fetch(editor,{...record,field_key:"scope_note"},"POST",409);
    await tplAdmin.fetch(`${actions}/request`,{entity_type:entity,entity_id:draft.id,
      fields:[{field_key:"display_name",source_text:"其他原文"}]},"POST",409);
    await tplAdmin.fetch(`${editor}/mark-stale`,{entity_type:entity,entity_id:draft.id,new_source_text:"错误原文"},"POST",409);
    assert.equal((await labelsFor(draft.id))[0].status,"approved");
    const otherDraft=await tplAdmin.fetch(names,other);
    await publish(otherDraft.id,tr.id,409);
    assert.deepEqual(await options(),before);

    // Fall back to a real staff invitation, not a manufactured permission or a borrowed admin session.
    const workEmail=`catalog-support-${randomUUID().slice(0,8)}@qcw.test`;
    const invitation=await admin1.fetch("/staff/admin/employees",{
      display_name:"Catalog Inquiry Support",work_email:workEmail,roles:["support"],
    },"POST",201);
    const token=invitation.activation_token;
    const setup=await support.fetch("/staff/invitations/start-mfa",{token});
    const password=`W20a!${randomUUID()}`;
    const generateTotp=(offset:number)=>{
      const slot=Buffer.alloc(8);
      slot.writeBigUInt64BE(BigInt(Math.floor((Date.now()+offset)/30000)));
      const h=createHmac("sha1",Buffer.from(setup.totp_secret_hex,"hex")).update(slot).digest();
      return String((h.readUInt32BE(h[19]!&15)&0x7fffffff)%1000000).padStart(6,"0");
    };
    await support.fetch("/staff/invitations/accept",{token,password,totp_code:generateTotp(-30000)});
    await support.fetch("/staff/auth/login",{email:workEmail,password,otp:generateTotp(0)});
    await support.fetch(names,undefined,"GET",403);
    assert.deepEqual((await support.fetch(`${editor}?entity_type=${entity}`)).translations,[]);
    await support.fetch(`${actions}/${tr.id}/diff`,undefined,"GET",403);
    await support.fetch(`${actions}/publish-check`,body,"POST",403);
    await support.fetch(editor,record,"POST",403);
    const existing=await support.fetch(`${editor}?entity_type=category`);
    assert(existing.translations.some((r:{field_key:string})=>r.field_key==="display_name"));
    assert.equal((await support.fetch(`${actions}/${existing.translations[0].id}/diff`)).translation.entity_type,"category");

    const release=await publish(draft.id,tr.id), categoryId=release.category_id;
    const findPublished=async()=>(await options()).find(c=>c.id===categoryId);
    const first={id:categoryId,label:initial.translated_text,label_zh:initial.source_text};
    assert.deepEqual(await findPublished(),first);
    const readCategory=async()=>(await pool.query("select labels,status,admission_snapshot,revision from categories where id=$1",[categoryId])).rows[0];
    const firstCategory=await readCategory();
    assert.equal(firstCategory.status,"PLANNED"); assert.equal(firstCategory.admission_snapshot,null);
    await admin1.fetch(`/staff/admin/categories/${categoryId}/status`,{status:"ACTIVE"},"POST",422);
    await tplAdmin.fetch(editor,record,"POST",409);
    assert.equal((await labelsFor(draft.id))[0].status,"published");

    const inquiry={email:"catalog-frozen@qcw.test",category_id:categoryId,sample_count:101,
      description:"Please estimate outerwear lining checks for 101 garments."};
    const legacy=await visitor.fetch("/public/inquiries",inquiry,"POST",201);
    const structured=await visitor.fetch("/public/inquiries/structured",{...inquiry,
      inquiry_type:"over_online_limit",subject:"Rain shell inspection",locale:"zh-CN",source_route:"/contact"},"POST",201);
    assert.equal(structured.is_order_created,false);
    const readSnapshots=async()=>(await pool.query(`select public_no,details->'category_labels' as labels from tickets
      where public_no=any($1::text[]) order by public_no`,[[legacy.public_no,structured.ticket_public_no]])).rows;
    const snapshots=await readSnapshots();
    assert.equal(snapshots.length,2);
    for(const snap of snapshots) assert.deepEqual(snap.labels,firstCategory.labels);

    // The catalog owner repeats a PLANNED status command while an edit is under review.
    // This must keep the old translation, old status, and existing tickets fully intact.
    const edit={slug,base_revision:firstCategory.revision,category_id:categoryId,
      source_locale:"en-US",source_text:"Packable rain shells",translated_text:"轻便防雨外套"};
    const editDraft=await admin1.fetch(names,edit);
    const editTr=(await labelsFor(editDraft.id))[0];
    await approve(editTr.id);
    await admin1.fetch(`${names}/${editDraft.id}/publish`,{translation_id:editTr.id},"POST",403);
    const updated=await admin1.fetch(`/staff/admin/categories/${categoryId}/status`,{status:"PLANNED"});
    const prior=await readCategory();
    assert.equal(prior.revision,updated.revision);
    assert.deepEqual(prior.labels,firstCategory.labels);
    await publish(editDraft.id,editTr.id,409);
    assert.deepEqual(await findPublished(),first); assert.deepEqual(await readCategory(),prior);
    assert.equal((await labelsFor(editDraft.id))[0].status,"approved");
    assert.deepEqual(await readSnapshots(),snapshots);
    const corrected=await admin1.fetch(names,{...edit,base_revision:updated.revision,draft_id:editDraft.id});
    await publish(editDraft.id,editTr.id,409);
    const current=(await labelsFor(corrected.id))[0];
    assert.equal(current.source_revision,3); assert.equal(current.locale,"zh-CN");
    await approve(current.id);
    await publish(corrected.id,editTr.id,409);
    assert.deepEqual(await findPublished(),first);
    await publish(corrected.id,current.id);
    assert.deepEqual(await findPublished(),{id:categoryId,label:edit.source_text,label_zh:edit.translated_text});
    assert.deepEqual(await readSnapshots(),snapshots);
    const latest=await readCategory();
    assert.equal(latest.revision,updated.revision+1); assert.equal(latest.status,prior.status);
    assert.deepEqual(latest.admission_snapshot,prior.admission_snapshot);
    const history=(await reviewer.fetch(names)).versions.filter((v:{slug:string})=>v.slug===slug);
    assert.deepEqual(history.map((v:{state:string})=>v.state),["published","superseded","published"]);
    assert.equal(history[2].en,first.label); assert.equal(history[2].zh,first.label_zh);
  });

  const categoryInput=(slug:string,source_text:string,auto_fill=true)=>({
    slug,base_revision:0,source_locale:"zh-CN",source_text,auto_fill,
  });
  const categoryItem=(id:string,source_text:string)=>({
    entity_type:entity,entity_id:id,field_key:"display_name",source_revision:1,source_text,
  });
  const categoryBatch=(client:Client,id:string,text:string,extra={})=>
    client.fetch(actions+"/batches",{idempotency_key:randomUUID(),items:[categoryItem(id,text)],...extra},"POST",201);
  const expectSkip=async (id:string,text:string,extra={})=>{
    const preview=await tplAdmin.fetch(actions+"/batches/preview",{items:[categoryItem(id,text)],...extra});
    assert.equal(preview.total_to_process,0);
    assert.equal(preview.skipped_protected_items,1);
    const duplicate=await categoryBatch(tplAdmin,id,text,extra);
    assert.equal(duplicate.batch.skipped_protected_items,1);
    assert.equal(duplicate.items.length,0);
  };
  const jobReceipt=async (id:string)=>(await pool.query(`select j.status,j.last_error_code,j.created_by,
      j.provider_calls,j.used_fallback_route,i.status item_status,i.candidate_text,
      (select count(*)::int from ai_invocations v where v.logical_task_id=j.id) as calls,
      (select count(*)::int from ai_budget_reservations b where b.reservation_key like 'job:'||j.id::text||':%'
        and b.status='reserved') as pending_funds
      from ai_translation_jobs j join ai_translation_job_items i on i.job_id=j.id where j.id=$1`,[id])).rows[0];
  const expectStop=async (jobId:string,reason:string,calls=0)=>{
    const receipt=await jobReceipt(jobId);
    const status=reason==="CATEGORY_SOURCE_CHANGED"?"stale":reason==="PERMISSION_REVOKED"?"cancelled":"failed";
    assert.equal(receipt.last_error_code,reason);
    assert.equal(receipt.status,status); assert.equal(receipt.item_status,status);
    assert.equal(receipt.provider_calls,calls); assert.equal(receipt.calls,calls);
    assert.equal(receipt.pending_funds,0); assert.equal(receipt.candidate_text,null);
  };

  await suite.test("T07: the category translation worker respects source rollover, manual edits and closure", async()=>{
    const payload={slug:"catalog-job-w20",base_revision:0,source_text:"长袖抓绒上衣",source_locale:"zh-CN"};
    const draft=await tplAdmin.fetch(names,payload);
    assert.equal(draft.translation,"queued");
    const tr=(await labelsFor(draft.id))[0];
    assert.equal(tr.status,"queued"); assert.ok(tr.ai_job_id);
    const field={field_key:"display_name",source_revision:1,source_text:payload.source_text};
    const input={entity_type:entity,entity_id:draft.id,source_locale:"zh-CN",target_locale:"en-US",fields:[field]};
    const oldJob=`/ai/translations/jobs/${tr.ai_job_id}`;
    assert.equal((await reviewer.fetch(oldJob)).items[0].source_text,payload.source_text);
    for(const denied of [inspector,customer,support]) await denied.fetch(oldJob,undefined,"GET",403);
    for(const denied of [support,reviewer]) {
      await denied.fetch(`/staff/admin/ai/jobs/${tr.ai_job_id}/cancel`,{},"POST",403);
      await denied.fetch(`/staff/admin/ai/jobs/${tr.ai_job_id}/retry`,{},"POST",403);
    }
    await tplAdmin.fetch("/ai/translations/jobs",{...input,idempotency_key:randomUUID(),
      purpose_code:"KNOWLEDGE_TRANSLATION_DRAFT",items:[{field_id:"display_name",source_text:payload.source_text}]},"POST",403);
    const dup=await tplAdmin.fetch(actions+"/request",{...input,mode:"auto_blur"});
    assert.equal(dup.queued,false);
    assert.equal((await labelsFor(draft.id)).length,1);
    await expectSkip(draft.id,payload.source_text);
    const beforeRollover=aiCallCount;
    const next=await tplAdmin.fetch(names,{...payload,draft_id:draft.id,source_text:"抓绒夹克",translated_text:"Fleece jackets"});
    await reviewer.fetch(oldJob,undefined,"GET",409);
    await tplAdmin.fetch(actions+"/request",{...input,mode:"single_field"},"POST",409);
    await tplAdmin.fetch(actions+"/batches/preview",{
      items:[{entity_type:entity,entity_id:draft.id,...field}]},"POST",409);
    while(await workOnce()) {}
    assert.equal(aiCallCount,beforeRollover);
    await expectStop(tr.ai_job_id,"CATEGORY_SOURCE_CHANGED");
    const late=(await labelsFor(draft.id))[0];
    assert.equal(late.candidate_status,"stale_candidate");
    assert.equal(late.translated_text,null); assert.equal(late.candidate_text,null);
    const current=(await labelsFor(next.id))[0];
    assert.equal(current.source_revision,2);
    assert.equal(current.translated_text,"Fleece jackets");
    await approve(current.id);
    const live=await publish(next.id,current.id);
    assert.deepEqual((await options()).find(c=>c.id===live.category_id),
      {id:live.category_id,label:"Fleece jackets",label_zh:"抓绒夹克"});

    const open={...payload,slug:"catalog-human-w20",source_text:"速干长裤"};
    const hand=await tplAdmin.fetch(names,open);
    assert.equal(hand.translation,"queued");
    const human=(await tplAdmin.fetch(editor,manual(hand.id,1,open.source_text,"Quick-dry trousers"),"POST",201)).translation;
    await reviewer.fetch(`${editor}/${human.id}/decide`,{decision:"lock_human"});
    await approve(human.id);
    while(await workOnce()) {}
    const kept=(await labelsFor(hand.id))[0];
    assert.equal(kept.id,human.id); assert.equal(kept.status,"approved");
    assert.equal(kept.candidate_status,"pending_apply"); assert.equal(kept.human_locked,true);
    assert.equal(kept.translated_text,"Quick-dry trousers");
    const res=await publish(hand.id,kept.id);
    await reviewer.fetch(`${actions}/${kept.id}/apply-candidate`,{confirm_overwrite_human_lock:true},"POST",409);
    assert.equal((await options()).find(c=>c.id===res.category_id)?.label,"Quick-dry trousers");

    // Exercise the same approved route with a real empty field, then the formal
    // approval and projection steps. A generated draft is never a publication.
    const auto=await tplAdmin.fetch(names,{...payload,slug:"catalog-auto-w20",source_text:"轻便运动背心"});
    assert.equal(auto.translation,"queued");
    while(await workOnce()) {}
    const autoTarget=(await labelsFor(auto.id))[0];
    assert.equal(autoTarget.translated_text,"Translated 轻便运动背心");
    assert.equal(autoTarget.translator_kind,"ai");
    assert(["pending_review","machine_draft"].includes(autoTarget.status));
    await expectSkip(auto.id,"轻便运动背心");
    await publish(auto.id,autoTarget.id,409);
    await approve(autoTarget.id);
    const autoPublished=await publish(auto.id,autoTarget.id);
    assert.equal((await options()).find(c=>c.id===autoPublished.category_id)?.label,autoTarget.translated_text);

    const batchDraft=await tplAdmin.fetch(names,{...payload,slug:"catalog-batch-w20",source_text:"越野跑外套",auto_fill:false});
    const batch=await tplAdmin.fetch(actions+"/batches",{
      idempotency_key:randomUUID(),items:[{entity_type:entity,entity_id:batchDraft.id,...field,source_text:"越野跑外套"}],
    },"POST",201);
    const batchPath=`${actions}/batches/${batch.batch.id}`;
    assert.equal((await reviewer.fetch(batchPath)).items[0].source_text,"越野跑外套");
    assert.deepEqual((await support.fetch(batchPath)).items,[]);
    const beforeWithdraw=aiCallCount;
    await expectSkip(batchDraft.id,"越野跑外套");
    await tplAdmin.fetch(`${names}/${batchDraft.id}/withdraw`,{});
    while(await workOnce()) {}
    assert.equal(aiCallCount,beforeWithdraw);
    await expectStop(batch.items[0].ai_job_id,"CATEGORY_SOURCE_CHANGED");
    assert.equal((await reviewer.fetch(batchPath)).items[0].status,"stale_candidate");
    assert.equal((await labelsFor(batchDraft.id))[0].translated_text,null);
  });

  await suite.test("T08: one slug reservation and one terminal decision under competing requests", async()=>{
    const input={slug:"catalog-concurrent",base_revision:0,source_locale:"zh-CN",
      source_text:"可逆棉服",translated_text:"Reversible jackets"};
    const draft=await tplAdmin.fetch(names,input);
    const tr=(await labelsFor(draft.id))[0];
    await approve(tr.id);
    await race(publish(draft.id,tr.id),tplAdmin.fetch(`${names}/${draft.id}/withdraw`,{}));
    const terminal=(await reviewer.fetch(names)).versions.find((v:{id:string})=>v.id===draft.id);
    assert(["published","withdrawn"].includes(terminal.state));
    const count=(await options()).filter(c=>c.label===input.translated_text).length;
    assert.equal(count,terminal.state==="published"?1:0);
    assert.equal((await labelsFor(draft.id))[0].status,terminal.state==="published"?"published":"approved");

    const slug="catalog-concurrent-slug";
    await race(tplAdmin.fetch(names,{...input,slug}),
      admin1.fetch("/staff/admin/categories",{slug,labels:{"zh-CN":"经典羽绒服",en:"Classic down jackets"}}));
    const view=await reviewer.fetch(names);
    const open=view.versions.filter((v:{slug:string;state:string})=>v.slug===slug && v.state==="draft");
    const accepted=view.categories.filter((v:{slug:string})=>v.slug===slug);
    assert.equal(open.length+accepted.length,1);
    const visible=(await options()).filter(c=>c.label==="Classic down jackets");
    assert.equal(visible.length,accepted.length);
    if(accepted.length) assert.equal(visible[0].id,accepted[0].id);
    else await tplAdmin.fetch(`${names}/${open[0].id}/withdraw`,{});

    const both={...input,slug:"catalog-concurrent-drafts"};
    await race(tplAdmin.fetch(names,both),admin1.fetch(names,{...both,source_text:"天蓝色棉服",translated_text:"Blue jackets"}));
    assert.equal((await reviewer.fetch(names)).versions.filter((v:{slug:string})=>v.slug===both.slug).length,1);
  });

  await suite.test("T09: exact active category provenance, batch concurrency, real in-flight withdrawal and retry", async()=>{
    const inferred=()=>tplAdmin.fetch(actions+"/batches/preview",{entity_types:[entity]});
    const beforeSave=await inferred();
    const auto=categoryInput("catalog-stop-before","休闲衬衣");
    const unopened=await tplAdmin.fetch(names,auto);
    const old=(await labelsFor(unopened.id))[0];
    const afterSave=await inferred();
    assert.equal(afterSave.total_to_process,beforeSave.total_to_process);
    assert.equal(afterSave.skipped_protected_items,beforeSave.skipped_protected_items+1);
    const count=aiCallCount;
    await tplAdmin.fetch(`${names}/${unopened.id}/withdraw`,{});
    while(await workOnce()) {}
    assert.equal(aiCallCount,count);
    await expectStop(old.ai_job_id,"CATEGORY_SOURCE_CHANGED");
    const queued=categoryInput("catalog-only-once","百褶半身裙",false);
    const fresh=await tplAdmin.fetch(names,queued);
    assert.equal((await inferred()).total_to_process,beforeSave.total_to_process+1);
    const item=categoryItem(fresh.id,queued.source_text);
    const preview=await tplAdmin.fetch(actions+"/batches/preview",{items:[item,item]});
    assert.equal(preview.total_to_process,1);
    assert.equal(preview.skipped_protected_items,1);
    const competing=await Promise.all([categoryBatch(tplAdmin,fresh.id,item.source_text),categoryBatch(tplAdmin,fresh.id,item.source_text)]);
    assert.deepEqual(competing.map(b=>b.items.length).sort(),[0,1]);
    assert.equal((await inferred()).total_to_process,beforeSave.total_to_process);
    await expectSkip(fresh.id,item.source_text);
    while(await workOnce()) {}
    assert.equal(aiCallCount,count+1);
    assert.equal((await labelsFor(fresh.id))[0].translated_text,"Translated 百褶半身裙");
    assert.equal((await inferred()).total_to_process,beforeSave.total_to_process);
    await expectSkip(fresh.id,item.source_text);

    const late=await tplAdmin.fetch(names,categoryInput("catalog-sent-before","圆领开衫"));
    const lateTarget=(await labelsFor(late.id))[0];
    duringCatalogCall=async()=>{await tplAdmin.fetch(`${names}/${late.id}/withdraw`,{})};
    while(await workOnce()) {}
    assert.ifError(callbackError); assert.equal(duringCatalogCall,undefined);
    assert.equal(aiCallCount,count+2);
    await expectStop(lateTarget.ai_job_id,"CATEGORY_SOURCE_CHANGED",1);
    const discarded=(await labelsFor(late.id))[0];
    assert.equal(discarded.candidate_status,"stale_candidate");
    assert.equal(discarded.translated_text,null); assert.equal(discarded.candidate_text,null);
    // The earlier response cannot prime a cache for a newly authorized request.
    const replacement=await tplAdmin.fetch(names,categoryInput("catalog-reissued","圆领开衫"));
    while(await workOnce()) {}
    assert.equal(aiCallCount,count+3);
    assert.equal((await labelsFor(replacement.id))[0].translated_text,"Translated 圆领开衫");

    const retry=await tplAdmin.fetch(names,categoryInput("catalog-retry-withdraw","低腰短裤"));
    const doneByHand=await tplAdmin.fetch(names,categoryInput("catalog-retry-manual","长袖亚麻衫"));
    failFields.add("display_name");
    try { while(await workOnce()) {} } finally {failFields.clear();}
    const failed=(await labelsFor(retry.id))[0], other=(await labelsFor(doneByHand.id))[0];
    assert.equal(failed.status,"failed"); assert.equal(other.status,"failed");
    const afterFailures=aiCallCount;
    await tplAdmin.fetch(editor,manual(doneByHand.id,1,"长袖亚麻衫","Linen shirts"),"POST",201);
    await tplAdmin.fetch(`/staff/admin/ai/jobs/${other.ai_job_id}/retry`,{},"POST",409);
    await tplAdmin.fetch(`/staff/admin/ai/jobs/${failed.ai_job_id}/retry`,{});
    await tplAdmin.fetch(`${names}/${retry.id}/withdraw`,{});
    while(await workOnce()) {}
    assert.equal(aiCallCount,afterFailures);
    await expectStop(failed.ai_job_id,"CATEGORY_SOURCE_CHANGED",1);
    assert.equal((await labelsFor(doneByHand.id))[0].translated_text,"Linen shirts");
  });

  await suite.test("T09b: individual cancellation releases exactly its slot and serializes with batch and worker decisions",async()=>{
    const count=aiCallCount;
    const cancel=(id:string)=>tplAdmin.fetch(`/staff/admin/ai/jobs/${id}/cancel`,{});
    const readBatch=(id:string)=>reviewer.fetch(`${actions}/batches/${id}`);
    const direct=await tplAdmin.fetch(names,categoryInput("catalog-direct-cancel","阔腿运动裤"));
    const old=(await labelsFor(direct.id))[0];
    await cancel(old.ai_job_id);
    const released=(await labelsFor(direct.id))[0];
    assert.equal(released.id,old.id); assert.equal(released.status,"untranslated");
    assert.equal((await jobReceipt(old.ai_job_id)).item_status,"cancelled");
    const requeue=()=>tplAdmin.fetch(actions+"/request",{mode:"auto_blur",entity_type:entity,
      entity_id:direct.id,fields:[{field_key:"display_name",source_text:"阔腿运动裤"}]});
    const retried=await Promise.all([requeue(),requeue()]);
    assert.deepEqual(retried.map(item=>item.queued).sort(),[false,true]);
    while(await workOnce()) {}
    assert.equal(aiCallCount,count+1);
    assert.equal((await jobReceipt(old.ai_job_id)).calls,0);
    assert.equal((await labelsFor(direct.id))[0].translated_text,"Translated 阔腿运动裤");

    const batchInput=categoryInput("catalog-item-cancel","针织背心裙",false);
    const target=await tplAdmin.fetch(names,batchInput);
    const batch=await categoryBatch(tplAdmin,target.id,batchInput.source_text);
    const oldChild=batch.items[0].ai_job_id;
    await cancel(oldChild);
    const terminal=await readBatch(batch.batch.id);
    assert.equal(terminal.batch.status,"cancelled"); assert.ok(terminal.batch.completed_at);
    assert.equal(terminal.items[0].status,"cancelled");
    assert.equal((await jobReceipt(oldChild)).status,"cancelled");
    const created=await categoryBatch(tplAdmin,target.id,batchInput.source_text);
    assert.equal(created.items.length,1); assert.notEqual(created.items[0].ai_job_id,oldChild);
    await expectSkip(target.id,batchInput.source_text);
    while(await workOnce()) {}
    assert.equal(aiCallCount,count+2); assert.equal((await jobReceipt(oldChild)).calls,0);
    assert.equal((await readBatch(created.batch.id)).items[0].status,"applied");

    const open=await tplAdmin.fetch(names,categoryInput("catalog-both-cancel","连帽上衣",false));
    const both=await categoryBatch(tplAdmin,open.id,"连帽上衣");
    await race(cancel(both.items[0].ai_job_id),tplAdmin.fetch(`${actions}/batches/${both.batch.id}/cancel`,{}));
    const cancelResult=await readBatch(both.batch.id);
    assert.equal(cancelResult.batch.status,"cancelled"); assert.equal(cancelResult.items[0].status,"cancelled");
    while(await workOnce()) {}
    const closed=await tplAdmin.fetch(names,categoryInput("catalog-worker-race","厚底短袜",false));
    const expiring=await categoryBatch(tplAdmin,closed.id,"厚底短袜");
    await tplAdmin.fetch(`${names}/${closed.id}/withdraw`,{});
    const [worker,pause]=await Promise.allSettled([workOnce(),
      tplAdmin.fetch(`${actions}/batches/${expiring.batch.id}/pause`,{})]);
    assert.equal(worker.status,"fulfilled");
    if(pause.status==="fulfilled") await tplAdmin.fetch(`${actions}/batches/${expiring.batch.id}/resume`,{});
    else assert.match(pause.reason.message,/expected 200, got 409:/);
    while(await workOnce()) {}
    const finished=await readBatch(expiring.batch.id);
    assert.equal(finished.batch.status,"completed");
    assert.equal(finished.items[0].status,"stale_candidate");
    assert.equal(aiCallCount,count+2);
    await expectStop(expiring.items[0].ai_job_id,"CATEGORY_SOURCE_CHANGED");
    const pending=await pool.query(`select id from outbox_events where type='ai.translate'
      and payload->>'job_id'=$1 and (processed_at is null or last_error is not null)`,[expiring.items[0].ai_job_id]);
    assert.equal(pending.rowCount,0);
  });

  // Observe only this fixture's lock wait chain. Never inspect query text,
  // use sleeps as ordering evidence, or write an artificial business state.
  const waitFor=async (pid:number,targetCount:number)=>{
    const until=Date.now()+5000;
    do {
      assert.ifError(callbackError);
      const count=await pool.query(`with recursive scoped as materialized (
        select pid from pg_stat_activity where datname=current_database() and usename=current_user and wait_event_type='Lock'
      ), waiting(pid) as (
        select $1::int union select s.pid from scoped s join waiting w on w.pid=any(pg_blocking_pids(s.pid))
      ) select (count(*)-1)::int n from waiting`,[pid]);
      if(count.rows[0].n>=targetCount) return;
    } while(Date.now()<until);
    assert.fail(`Did not observe ${targetCount} dependent lock waiters within 5s`);
  };

  await suite.test("T09c: direct receipt owns the job before its draft; concurrent managers cannot cancel or retry the sent attempt",async()=>{
    const before=aiCallCount;
    const draft=await tplAdmin.fetch(names,categoryInput("catalog-receipt-race","户外保暖帽"));
    const row=(await labelsFor(draft.id))[0];
    const jobId=row.ai_job_id;
    assert.equal(row.status,"queued"); assert.ok(jobId);
    const barrier=await pool.connect();
    const pid=(await barrier.query("select pg_backend_pid() pid")).rows[0].pid;
    // Only take the stand-in editor lock after the loopback has received
    // the request. The real reply then waits for the draft; both independent
    // role sessions must queue behind its job, not acquire it in reverse.
    duringCatalogCall=async()=>{
      await barrier.query("begin");
      const locked=await barrier.query("select id from category_label_drafts where id=$1 for update",[draft.id]);
      assert.equal(locked.rowCount,1);
    };
    const worker=workOnce();
    let managers:Promise<PromiseSettledResult<unknown>[]>|undefined;
    try {
      await waitFor(pid,1);
      assert.equal(aiCallCount,before+1);
      assert.equal((await jobReceipt(jobId)).status,"running");
      const path=`/staff/admin/ai/jobs/${jobId}`;
      managers=Promise.allSettled([
        tplAdmin.fetch(path+"/cancel",{},"POST",409),
        admin2.fetch(path+"/retry",{},"POST",409),
      ]);
      await waitFor(pid,3);
    } finally {
      duringCatalogCall=undefined;
      await barrier.query("rollback");
      barrier.release();
      await worker;
      for(const result of await (managers??[])) if(result.status==="rejected") throw result.reason;
    }
    assert.ifError(callbackError);
    while(await workOnce()) {}
    assert.equal(aiCallCount,before+1);
    const finished=await jobReceipt(jobId);
    assert.equal(finished.status,"succeeded"); assert.equal(finished.item_status,"succeeded");
    assert.equal(finished.provider_calls,1); assert.equal(finished.calls,1); assert.equal(finished.pending_funds,0);
    const invoice=await pool.query(`select i.status,i.usage_source,i.input_tokens,i.output_tokens,i.cost_cents,
        b.status settlement,b.settled_cents
      from ai_invocations i join ai_budget_reservations b on b.id=i.reservation_id
      where i.logical_task_id=$1`,[jobId]);
    assert.equal(invoice.rowCount,1);
    const cost=invoice.rows[0];
    assert.equal(cost.status,"succeeded"); assert.equal(cost.usage_source,"provider_reported");
    assert.equal(cost.input_tokens,70); assert.equal(cost.output_tokens,30);
    assert.equal(cost.settlement,"settled"); assert.equal(cost.settled_cents,cost.cost_cents);
    const namesAfter=await labelsFor(draft.id);
    assert.equal(namesAfter.length,1); assert.equal(namesAfter[0].id,row.id);
    assert.equal(namesAfter[0].translated_text,"Translated 户外保暖帽");
    assert.equal(namesAfter[0].candidate_status,"applied");
    const queued=await pool.query(`select processed_at,last_error from outbox_events
      where type='ai.translate' and payload->>'job_id'=$1`,[jobId]);
    assert.equal(queued.rowCount,1); assert.ok(queued.rows[0].processed_at);
    assert.equal(queued.rows[0].last_error,null);
  });

  await suite.test("T10: glossary approval is not self-approval or permission to replace protected category names", async()=>{
    const calls=aiCallCount;
    const term=await admin2.fetch("/staff/admin/ai/glossary",{
      domain:"apparel_qc",term_key:"catalog_w20_linen",source_locale:"zh-CN",target_locale:"en-US",
      source_term:"轻薄亚麻短袖",target_term:"Light linen shirts",
    },"POST",201);
    await admin1.fetch(`/staff/admin/ai/glossary/${term.term.id}/approve`,{});
    for(const isBatch of [false,true]) {
      const draft=await admin1.fetch(names,categoryInput(isBatch?"catalog-conflict-batch":"catalog-conflict-one","轻薄亚麻短袖",!isBatch));
      if(isBatch) await categoryBatch(admin1,draft.id,"轻薄亚麻短袖");
      const translated=(await labelsFor(draft.id))[0];
      assert.equal(translated.translated_text,"Light linen shirts");
      assert.equal(translated.status,"pending_review"); assert.equal(translated.approved_by,null);
      await publish(draft.id,translated.id,409);
      await admin1.fetch(`${editor}/${translated.id}/decide`,{decision:"approve"},"POST",403);
      await approve(translated.id);
      await publish(draft.id,translated.id);
    }
    const separate=await tplAdmin.fetch(names,categoryInput("catalog-glossary-independent","轻薄亚麻短袖"));
    assert.equal((await labelsFor(separate.id))[0].status,"approved");

    const input=categoryInput("catalog-glossary-human","平铺半胸宽",false);
    const d=await tplAdmin.fetch(names,{...input,translated_text:"Approved dimensional checks"});
    const human=(await labelsFor(d.id))[0];
    const forced={only_missing_or_stale:false,protect_human_locked:false};
    await expectSkip(d.id,input.source_text,forced);
    await reviewer.fetch(`${editor}/${human.id}/decide`,{decision:"lock_human"});
    await approve(human.id);
    await expectSkip(d.id,input.source_text,forced);
    await tplAdmin.fetch(actions+"/request",{mode:"single_field",entity_type:entity,entity_id:d.id,
      fields:[{field_key:"display_name",source_text:input.source_text}]});
    const prior=(await labelsFor(d.id))[0];
    assert.equal(prior.id,human.id); assert.equal(prior.status,"approved");
    assert.equal(prior.translated_text,"Approved dimensional checks");
    assert.equal(prior.candidate_status,"pending_apply"); assert.equal(prior.candidate_text,"1/2 Flat Chest Width");
    const apply=`${actions}/${human.id}/apply-candidate`;
    await tplAdmin.fetch(apply,{confirm_overwrite_human_lock:true},"POST",409);
    await tplAdmin.fetch(apply,{expected_revision:prior.revision},"POST",409);
    await tplAdmin.fetch(apply,{expected_revision:prior.revision,lock_human:false,confirm_overwrite_human_lock:true});
    const applied=(await labelsFor(d.id))[0];
    assert.notEqual(applied.id,human.id); assert.equal(applied.human_locked,true);
    assert.equal(applied.status,"pending_review"); assert.equal(applied.approved_by,null);
    await publish(d.id,applied.id,409);
    await approve(applied.id);
    await publish(d.id,applied.id);
    await tplAdmin.fetch(apply,{expected_revision:prior.revision,confirm_overwrite_human_lock:true},"POST",409);
    assert.equal(aiCallCount,calls);
  });

  const purpose="KNOWLEDGE_TRANSLATION_DRAFT";
  const blockedPair=async (client:Client,tag:string,text:string)=>{
    const auto=await client.fetch(names,categoryInput(`catalog-${tag}-one`,text));
    const direct=(await labelsFor(auto.id))[0];
    assert.equal(direct.status,"queued");
    const input=categoryInput(`catalog-${tag}-batch`,text+"套装",false);
    const fresh=await client.fetch(names,input);
    const batch=await categoryBatch(client,fresh.id,input.source_text);
    assert.equal(batch.items.length,1);
    return {auto,direct,batch};
  };
  const verifyBlockedPair=async (pair:Awaited<ReturnType<typeof blockedPair>>,reason:string)=>{
    const count=aiCallCount;
    while(await workOnce()) {}
    assert.equal(aiCallCount,count);
    await expectStop(pair.direct.ai_job_id,reason);
    const target=(await labelsFor(pair.auto.id))[0];
    assert.equal(target.id,pair.direct.id); assert.equal(target.status,"failed");
    assert.equal(target.translated_text,null); assert.equal(target.candidate_text,null);
    await expectStop(pair.batch.items[0].ai_job_id,reason);
    const detail=await reviewer.fetch(`${actions}/batches/${pair.batch.batch.id}`);
    assert.equal(detail.batch.status,"failed"); assert.equal(detail.items[0].status,"failed");
    assert.equal(detail.items[0].error_code,reason);
  };
  await suite.test("T11: retiring a route stops unsent jobs; a real primary failure cannot authorize fallback after withdrawal",async()=>{
    const retired=await blockedPair(tplAdmin,"route","针织休闲裤");
    const old=(await pool.query(`select primary_instance_id,primary_model_id,prompt_version_id from ai_purpose_routes
      where status='published' and purpose_code=$1`,[purpose])).rows[0];
    const instance=(await admin1.fetch("/staff/admin/ai/instances",{
      instance_key:"w20-fallback",display_name:"W20 local backup",adapter_type:"openai_compatible",
      api_protocol:"openai_chat_completions",environment:"production",base_url:`${aiOrigin}/fallback/v1`,
      data_region_policy:"US-ZDR",allowed_purposes:[purpose],
    },"POST",201)).instance;
    const instanceApi=`/staff/admin/ai/instances/${instance.id}`;
    await admin1.fetch(instanceApi+"/secrets",{secret_name:"api_key",secret_value:"sk-w20-test-fallback"},"POST",201);
    await admin1.fetch(instanceApi+"/probe",{});
    await admin2.fetch(instanceApi+"/approve",{});
    const model=(await admin1.fetch(instanceApi+"/models",{
      requested_model_id:"gpt-4o-mini",supports_structured_output:true,
    },"POST",201)).model;
    const modelApi=`/staff/admin/ai/models/${model.id}`;
    await admin1.fetch(modelApi+"/rates",{currency:"USD",input_micros_per_1k_tokens:150,
      output_micros_per_1k_tokens:600,rate_source:"official_schedule"},"POST",201);
    await admin1.fetch(modelApi+"/test",{target_locale:"en-US"});
    await admin2.fetch(modelApi+"/approve",{});
    const route=(await admin1.fetch("/staff/admin/ai/routes",{...old,purpose_code:purpose,timeout_ms:3000,
      fallback_instance_id:instance.id,fallback_model_id:model.id},"POST",201)).route;
    const review=(await admin1.fetch("/staff/admin/ai/evals/run",{
      purpose_code:purpose,route_version_id:route.id,candidates_by_case_code:{
        "EVAL-POM-HALF-CHEST":"Flat 1/2 chest width measured 2.5 cm below armhole, tolerance -0.5 cm to +0.5 cm.",
      }},"POST",201)).eval_run;
    await reviewer.fetch(`/staff/admin/ai/evals/${review.id}/review`,{decision:"approved",notes:"Local test only"});
    await admin2.fetch(`/staff/admin/ai/routes/${route.id}/publish`,{});
    await verifyBlockedPair(retired,"AI_ROUTE_OR_PROMPT_INACTIVE");

    const active=await tplAdmin.fetch(names,categoryInput("catalog-stopped-fallback","透气运动短裤"));
    const prior=(await labelsFor(active.id))[0];
    const before=aiCallCount, beforeFallback=fallbackCalls;
    duringCatalogCall=async()=>{await tplAdmin.fetch(`${names}/${active.id}/withdraw`,{})};
    failPrimary=true;
    try {
      while(await workOnce()) {}
      assert.ifError(callbackError); assert.equal(duringCatalogCall,undefined);
      assert.equal(aiCallCount,before+1); assert.equal(fallbackCalls,beforeFallback);
      await expectStop(prior.ai_job_id,"CATEGORY_SOURCE_CHANGED",1);
      const valid=await tplAdmin.fetch(names,categoryInput("catalog-allowed-fallback","翻领运动套头衫"));
      const request=(await labelsFor(valid.id))[0];
      // The real primary has responded with a 500. A fallback reservation is
      // not permission to send while the source is locked. Keep the real 120s
      // lease; exercise a bounded wait, not an artificial clock or expiry.
      const barrier=await pool.connect();
      const pid=(await barrier.query("select pg_backend_pid() pid")).rows[0].pid;
      duringCatalogCall=async()=>{
        await barrier.query("begin");
        const locked=await barrier.query("select id from category_label_drafts where id=$1 for update",[valid.id]);
        assert.equal(locked.rowCount,1);
      };
      const worker=workOnce();
      let verifiedLease=false;
      try {
        await waitFor(pid,1);
        const held=await jobReceipt(request.ai_job_id);
        assert.equal(held.status,"running"); assert.equal(held.calls,1); assert.equal(held.pending_funds,1);
        assert.equal(aiCallCount,before+2); assert.equal(fallbackCalls,beforeFallback);
        const running=await pool.query(`select attempts,lease_owner,lease_token from ai_translation_jobs
          where id=$1 and status='running' and lease_expires_at>clock_timestamp()`,[request.ai_job_id]);
        assert.equal(running.rowCount,1);
        const original=running.rows[0];
        duringCatalogCall=async()=>{
          const same=await pool.query(`select 1 from ai_translation_jobs
            where id=$1 and status='running' and attempts=$2 and lease_owner=$3 and lease_token=$4
            and lease_expires_at>clock_timestamp()`,[request.ai_job_id,original.attempts,original.lease_owner,original.lease_token]);
          verifiedLease=same.rowCount===1;
        };
      } finally {
        await barrier.query("rollback");
        barrier.release();
        await worker;
      }
      assert.ifError(callbackError); assert.equal(verifiedLease,true);
      while(await workOnce()) {}
      assert.equal(aiCallCount,before+3); assert.equal(fallbackCalls,beforeFallback+1);
      const receipt=await jobReceipt(request.ai_job_id);
      assert.equal(receipt.used_fallback_route,true);
      assert.equal(receipt.provider_calls,2); assert.equal(receipt.calls,2);
      assert.equal(receipt.pending_funds,0);
      assert.equal((await labelsFor(valid.id))[0].translated_text,"Translated 翻领运动套头衫");
      // A real policy rejection in fallback preparation is not a provider
      // invocation. Disable the test cap again through the same policy API.
      const policy=(id:string,approved:boolean)=>admin1.fetch("/staff/admin/ai/budget-policies",{
        scope_type:"instance",scope_key:id,period_type:"daily",hard_limit_cents:0,approved,
      });
      const blocked=await tplAdmin.fetch(names,categoryInput("catalog-fallback-budget","套头冲锋衣"));
      const fallbackJob=(await labelsFor(blocked.id))[0].ai_job_id;
      await policy(instance.id,true);
      try { while(await workOnce()) {} } finally {await policy(instance.id,false);}
      await expectStop(fallbackJob,"AI_BUDGET_EXCEEDED",1);
      assert.equal((await jobReceipt(fallbackJob)).used_fallback_route,false);
      assert.equal(aiCallCount,before+4); assert.equal(fallbackCalls,beforeFallback+1);
      assert.equal((await labelsFor(blocked.id))[0].status,"failed");

      const denied=await tplAdmin.fetch(names,categoryInput("catalog-primary-budget","束脚训练裤"));
      const primaryJob=(await labelsFor(denied.id))[0].ai_job_id;
      await policy(old.primary_instance_id,true);
      try { while(await workOnce()) {} } finally {await policy(old.primary_instance_id,false);}
      await expectStop(primaryJob,"AI_BUDGET_EXCEEDED");
      assert.equal(aiCallCount,before+4); assert.equal(fallbackCalls,beforeFallback+1);
      assert.equal((await labelsFor(denied.id))[0].status,"failed");
    } finally {failPrimary=false;duringCatalogCall=undefined;}
  });

  const expectPendingCharge = async (jobId: string, fallback: boolean, code: string, requestId: string | null) => {
    const rows = (await pool.query(`select v.id, v.status invocation, v.cost_status, v.cost_cents, v.usage_source, v.error_code,
        v.provider_request_id, v.cache_hit, v.used_fallback_route, r.status, r.reserved_cents, r.settled_cents, r.settled_at
      from ai_invocations v join ai_budget_reservations r on r.id=v.reservation_id
      where v.logical_task_id=$1 and v.attempt_key=$2`, [jobId, `job:${jobId}:a1:${fallback ? "fallback" : "primary"}`])).rows;
    assert.equal(rows.length, 1);
    const charge = rows[0];
    assert.equal(charge.cost_status, "unknown_pending");
    assert.equal(charge.cost_cents, null);
    assert.equal(charge.usage_source, "unknown");
    assert.equal(charge.error_code, code);
    assert.equal(charge.provider_request_id, requestId);
    assert.equal(charge.cache_hit, false);
    assert.equal(charge.used_fallback_route, fallback);
    assert.equal(charge.status, "unknown_pending");
    assert.ok(charge.reserved_cents > 0);
    assert.equal(charge.settled_cents, null);
    assert.equal(charge.settled_at, null);
    if (code !== "AI_OUTPUT_MALFORMED") {
      assert.equal(charge.invocation, code === "AI_TIMEOUT_UNKNOWN" ? "timeout_unknown" : "failed");
      const audit = await pool.query(`select after from audit_events
        where entity_type='ai_translation_jobs' and entity_id=$1 and action='category_translation_outcome_unknown'`, [jobId]);
      assert.deepEqual(audit.rows.map(row => row.after), [{
        attempt: 1, invocation_id: charge.id, error_code: code, used_fallback_route: fallback,
      }]);
    } else {
      assert.equal(charge.invocation, "invalid_output");
    }
  };
  const firstDelivery = async (jobId: string) => (await pool.query(
    `select id, attempts, outcome_state, last_error, processed_at, finished_at, cancelled_at,
            lease_token, lease_owner, lease_expires_at, next_attempt_at
       from outbox_events where type='ai.translate' and payload->>'job_id'=$1 order by id limit 1`, [jobId],
  )).rows[0];
  const expectOpsDelivery = async (eventId: string, jobId: string, outcome: string, status: string) => {
    const ops = await admin1.fetch("/staff/admin/jobs/overview");
    const row = ops.actionable_jobs.find((e: { id: string }) => e.id === eventId);
    assert.ok(row);
    assert.equal(row.outcome_state, outcome);
    assert.equal(row.translation_entity_type, "category_label_draft");
    assert.equal(row.translation_status, status);
    assert.deepEqual(row.payload_summary, { job_id: jobId });
    assert.equal(row.lease_token, undefined);
    assert.equal(row.payload, undefined);
  };
  const expectQuarantinedDelivery = async (jobId: string, code: string, fallback = false, priorAttempts = 0) => {
    const event = await firstDelivery(jobId);
    assert.equal(event.outcome_state, "unknown_outcome");
    assert.equal(event.processed_at, null);
    assert.equal(event.cancelled_at, null);
    assert.ok(event.finished_at);
    assert.equal(event.attempts, priorAttempts + 1);
    assert.equal(event.last_error, code);
    assert.equal(event.lease_owner, null);
    assert.equal(event.lease_token, null);
    assert.equal(event.lease_expires_at, null);
    const evidence = (await pool.query(`select a.event_type, a.error_code, a.details,
          v.id invocation_id, v.reservation_id
        from worker_execution_audit_logs a
        join ai_invocations v on v.logical_task_id=$2 and v.attempt_key=$3
        where a.outbox_event_id=$1 and a.event_type in ('unknown_outcome_marked','completed')`,
      [event.id, jobId, `job:${jobId}:a1:${fallback ? "fallback" : "primary"}`])).rows;
    assert.equal(evidence.length, 1);
    const row = evidence[0];
    assert.equal(row.event_type, "unknown_outcome_marked");
    assert.equal(row.error_code, code);
    assert.equal(row.details.job_id, jobId);
    assert.equal(row.details.attempt, 1);
    assert.equal(row.details.invocation_id, row.invocation_id);
    assert.equal(row.details.reservation_id, row.reservation_id);
    assert.equal(row.details.auto_replay_blocked, true);
    return event;
  };

  await suite.test("T11b: a lost primary receipt holds the budget and requires an explicitly authorized retry", async () => {
    const input = categoryInput("catalog-lost-receipt", "轻薄防风长外套");
    const draft = await tplAdmin.fetch(names, input);
    const jobId = (await labelsFor(draft.id))[0].ai_job_id;
    const jobPath = `/staff/admin/ai/jobs/${jobId}`;
    const before = aiCallCount, backups = fallbackCalls;
    breakResponse = "primary";
    try { while (await workOnce()) {} } finally { breakResponse = undefined; }
    assert.equal(aiCallCount, before + 1);
    assert.equal(fallbackCalls, backups);
    const receipt = await jobReceipt(jobId);
    assert.equal(receipt.status, "unknown_outcome");
    assert.equal(receipt.last_error_code, "AI_NETWORK_ERROR");
    assert.equal(receipt.provider_calls, 1);
    assert.equal(receipt.calls, 1);
    assert.equal(receipt.used_fallback_route, false);
    assert.equal(receipt.candidate_text, null);
    await expectPendingCharge(jobId, false, "AI_NETWORK_ERROR", null);
    const event = await expectQuarantinedDelivery(jobId, "AI_NETWORK_ERROR");
    const queuePath = `/staff/admin/jobs/${event.id}`;
    await reviewer.fetch("/staff/admin/jobs/overview", undefined, "GET", 403);
    await expectOpsDelivery(event.id, jobId, "unknown_outcome", "unknown_outcome");
    await admin1.fetch(queuePath + "/retry", { attempts: 1, reason: "Check delivery" }, "POST", 409);
    await admin1.fetch(queuePath + "/cancel", { reason: "Check delivery" }, "POST", 409);
    const verify = (external_status: string, operator_approved_replay: boolean, status: number) =>
      admin1.fetch(queuePath + "/reconcile-unknown", {
        external_status, operator_approved_replay, evidence_note: "Synthetic W20 provider status check",
      }, "POST", status);
    await verify("still_unknown", false, 409);
    await verify("still_unknown", true, 409);
    await verify("confirmed_not_sent", true, 409);
    assert.deepEqual(await firstDelivery(jobId), event);
    await expectSkip(draft.id, input.source_text);
    for (const mode of ["auto_blur", "whole_form", "single_field", "force_retranslate"]) {
      const auto = mode === "auto_blur" || mode === "whole_form";
      const result = await tplAdmin.fetch(actions + "/request", { mode, entity_type: entity, entity_id: draft.id,
        fields: [{ field_key: "display_name", source_text: input.source_text }] }, "POST", auto ? 200 : 409);
      if (auto) assert.equal(result.queued, false);
    }
    await tplAdmin.fetch(jobPath + "/cancel", {}, "POST", 409);
    for (const [client, confirm] of [[tplAdmin, true], [admin1, false]] as const) {
      const denied = await client.fetch(jobPath + "/retry", { confirm_unknown_retry: confirm }, "POST", 409);
      assert.equal(denied.error.code, "AI_UNKNOWN_OUTCOME_RETRY_REQUIRES_CONFIRMATION");
    }
    while (await workOnce()) {}
    assert.equal(aiCallCount, before + 1);
    assert.equal((await jobReceipt(jobId)).status, "unknown_outcome");
    const confirmRetry = () => admin1.fetch(jobPath + "/retry", { confirm_unknown_retry: true });
    await race(confirmRetry(), confirmRetry());
    assert.deepEqual(await firstDelivery(jobId), event);
    // Verifying the old delivery must never enqueue that row as a second
    // carrier for a separately approved attempt on the same logical job.
    await verify("confirmed_not_sent", false, 200);
    const resolved = await firstDelivery(jobId);
    assert.ok(resolved.processed_at);
    assert.equal(resolved.outcome_state, "reconciled");
    assert.equal(resolved.attempts, 1);
    assert.equal((await jobReceipt(jobId)).status, "queued");
    await verify("confirmed_not_sent", false, 409);
    while (await workOnce()) {}
    assert.deepEqual(await firstDelivery(jobId), resolved);
    const newDelivery = await pool.query(`select id from outbox_events where type='ai.translate'
      and payload->>'job_id'=$1 and id<>$2 and processed_at is not null and outcome_state='normal'`, [jobId, event.id]);
    assert.equal(newDelivery.rowCount, 1);
    assert.equal(aiCallCount, before + 2);
    assert.equal(fallbackCalls, backups);
    assert.equal((await jobReceipt(jobId)).provider_calls, 2);
    assert.equal((await labelsFor(draft.id))[0].translated_text, "Translated " + input.source_text);
    // A later success is not billing evidence for the first attempt.
    await expectPendingCharge(jobId, false, "AI_NETWORK_ERROR", null);
  });

  await suite.test("T11c: fallback transport loss does not permit an ordinary batch retry", async () => {
    const input = categoryInput("catalog-lost-backup", "针织羊绒套衫", false);
    const draft = await tplAdmin.fetch(names, input);
    const batch = await categoryBatch(tplAdmin, draft.id, input.source_text);
    const jobId = batch.items[0].ai_job_id;
    const before = aiCallCount, backups = fallbackCalls;
    failPrimary = true;
    breakResponse = "fallback";
    try { while (await workOnce()) {} } finally { failPrimary = false; breakResponse = undefined; }
    const receipt = await jobReceipt(jobId);
    assert.equal(receipt.status, "unknown_outcome");
    assert.equal(receipt.last_error_code, "AI_NETWORK_ERROR");
    assert.equal(receipt.provider_calls, 2);
    assert.equal(receipt.calls, 2);
    assert.equal(receipt.used_fallback_route, true);
    assert.equal(receipt.candidate_text, null);
    await expectPendingCharge(jobId, true, "AI_NETWORK_ERROR", null);
    const event = await expectQuarantinedDelivery(jobId, "AI_NETWORK_ERROR", true);
    const batchPath = `${actions}/batches/${batch.batch.id}`;
    assert.equal((await reviewer.fetch(batchPath)).items[0].error_code, "AI_NETWORK_ERROR");
    await tplAdmin.fetch(batchPath + "/retry-failed", {}, "POST", 409);
    await expectSkip(draft.id, input.source_text);
    // No retry is also a valid decision: the manual route stays open without
    // cancelling the sent attempt or erasing its outstanding charge.
    await tplAdmin.fetch(editor, manual(draft.id, 1, input.source_text, "Cashmere pullovers"), "POST", 201);
    await admin1.fetch(`/staff/admin/jobs/${event.id}/reconcile-unknown`, {
      external_status: "confirmed_applied", evidence_note: "Synthetic W20 fallback processing confirmed",
    });
    const resolved = await firstDelivery(jobId);
    assert.equal(resolved.outcome_state, "reconciled");
    assert.ok(resolved.processed_at);
    await admin1.fetch(`/staff/admin/ai/jobs/${jobId}/retry`, { confirm_unknown_retry: true }, "POST", 409);
    while (await workOnce()) {}
    assert.equal((await labelsFor(draft.id))[0].translated_text, "Cashmere pullovers");
    assert.equal((await jobReceipt(jobId)).status, "unknown_outcome");
    await expectPendingCharge(jobId, true, "AI_NETWORK_ERROR", null);
    assert.equal(aiCallCount, before + 2);
    assert.equal(fallbackCalls, backups + 1);
  });

  await suite.test("T11d: interrupted or stalled 2xx bodies differ from a complete invalid reply; all keep unreported usage pending", async () => {
    const before = aiCallCount, backups = fallbackCalls;
    for (const [fault, text, code] of [
      ["body", "翻领牛仔衬衫", "AI_NETWORK_ERROR"],
      ["stall", "拼色滑雪外套", "AI_TIMEOUT_UNKNOWN"],
      ["malformed", "细条纹长裤", "AI_OUTPUT_MALFORMED"],
    ] as const) {
      const draft = await tplAdmin.fetch(names, categoryInput("catalog-response-" + fault, text));
      const jobId = (await labelsFor(draft.id))[0].ai_job_id;
      breakResponse = fault;
      try { while (await workOnce()) {} } finally { breakResponse = undefined; }
      const receipt = await jobReceipt(jobId);
      assert.equal(receipt.last_error_code, code);
      assert.equal(receipt.status, fault === "malformed" ? "failed" : "unknown_outcome");
      assert.equal(receipt.provider_calls, 1);
      assert.equal(receipt.candidate_text, null);
      await expectPendingCharge(jobId, false, code, "req_w20_partial");
      if (fault === "malformed") {
        const event = await firstDelivery(jobId);
        assert.equal(event.outcome_state, "normal");
        assert.ok(event.processed_at, "known invalid output is not an unknown delivery");
      } else await expectQuarantinedDelivery(jobId, code);
    }
    assert.equal(aiCallCount, before + 3);
    assert.equal(fallbackCalls, backups);
  });

  await suite.test("T11e: a reclaimed event waits for the active category lease, then quarantines the expired attempt (controlled clock)", async () => {
    const input = categoryInput("catalog-lease-reclaim", "双层轻薄马甲");
    const draft = await tplAdmin.fetch(names, input);
    const jobId = (await labelsFor(draft.id))[0].ai_job_id;
    const before = aiCallCount, backups = fallbackCalls;
    const read = async () => {
      const rows = (await pool.query(`select e.id, e.processed_at, e.outcome_state, e.attempts, e.last_error,
          e.lease_token, e.next_attempt_at=j.lease_expires_at deferred, j.status, j.attempts job_attempts,
          j.lease_token job_token, j.lease_expires_at>clock_timestamp() live, j.last_error_code, j.provider_calls,
          r.id reservation_id, r.status reservation, r.reserved_cents, r.settled_cents
        from outbox_events e join ai_translation_jobs j on j.id::text=e.payload->>'job_id'
          join ai_budget_reservations r on r.reservation_key='job:'||j.id::text||':a1:primary'
        where e.type='ai.translate' and j.id=$1`, [jobId])).rows;
      assert.equal(rows.length, 1);
      return rows[0];
    };
    const reclaim = () => workPoolOnce("translation_batch", { workerId: "w20-reclaimer" });
    duringCatalogCall = async () => {
      const sent = await read();
      assert.equal(sent.status, "running");
      assert.ok(sent.job_token && sent.lease_token);
      assert.equal(sent.job_attempts, 1);
      assert.equal(sent.reservation, "reserved");
      // Let the real short queue lease lapse before the 120s business lease.
      await pool.query(`select pg_sleep(greatest(0, extract(epoch from lease_expires_at-clock_timestamp())))
        from outbox_events where id=$1`, [sent.id]);
      assert.equal(await reclaim(), true);
      const active = await read();
      assert.equal(active.processed_at, null);
      assert.equal(active.lease_token, null);
      assert.equal(active.outcome_state, "normal");
      assert.equal(active.attempts, sent.attempts);
      assert.equal(active.deferred, true);
      assert.equal(active.status, "running");
      assert.equal(active.job_token, sent.job_token);
      assert.equal(active.job_attempts, 1);
      assert.equal(active.live, true);
      assert.equal(active.reservation, "reserved");
      assert.equal(await reclaim(), false, "deferred event must not cause a busy loop");

      // Advance only this synthetic attempt's two deadlines, as in W73. No
      // status, token, receipt, financial entry, or worker audit is fabricated.
      const advanced = await pool.query(`with due as (
          update ai_translation_jobs set lease_expires_at=clock_timestamp()-interval '1 second'
          where id=$1 and status='running' and lease_token=$2 and attempts=1 returning lease_expires_at)
        update outbox_events set next_attempt_at=due.lease_expires_at from due
        where id=$3 and processed_at is null and lease_token is null`, [jobId, sent.job_token, sent.id]);
      assert.equal(advanced.rowCount, 1);
      const stale = () => processTranslationJob(jobId, "w20-original", { id: sent.id, lease_token: sent.lease_token });
      await assert.rejects(stale, { code: "STALE_QUEUE_LEASE" });
      assert.equal((await read()).status, "running");
      assert.equal((await read()).reservation, "reserved");
      assert.equal(await reclaim(), true);
      const lost = await read();
      assert.equal(lost.status, "unknown_outcome");
      assert.equal(lost.last_error_code, "AI_LEASE_OUTCOME_UNKNOWN");
      assert.equal(lost.outcome_state, "unknown_outcome");
      assert.equal(lost.last_error, lost.last_error_code);
      assert.equal(lost.processed_at, null);
      assert.equal(lost.job_token, null);
      assert.equal(lost.lease_token, null);
      assert.equal(lost.job_attempts, 1);
      assert.equal(lost.provider_calls, 0, "reclaim must not invent a confirmed submission");
      assert.equal(lost.reservation_id, sent.reservation_id);
      assert.equal(lost.reservation, "unknown_pending");
      assert.ok(lost.reserved_cents > 0);
      assert.equal(lost.settled_cents, null);
      assert.equal((await jobReceipt(jobId)).calls, 0);
      await assert.rejects(stale, { code: "STALE_QUEUE_LEASE" });
      assert.equal(await reclaim(), false);
      await tplAdmin.fetch(`/staff/admin/ai/jobs/${jobId}/retry`, {}, "POST", 409);
      await expectSkip(draft.id, input.source_text);
    };
    // The original worker gets a real success only after the replacement
    // has removed its business and queue leases. Only its receipt is valid.
    const result = await workPoolOnce("translation_batch", { workerId: "w20-original", leaseSecondsOverride: 1 })
      .then(() => null, error => error);
    assert.ifError(callbackError);
    assert.equal(duringCatalogCall, undefined);
    assert.equal(result?.code, "STALE_QUEUE_LEASE");
    const final = await read();
    assert.equal(final.processed_at, null);
    assert.equal(final.outcome_state, "unknown_outcome");
    assert.equal(final.status, "unknown_outcome");
    assert.equal(final.reservation, "settled");
    assert.ok(final.settled_cents > 0);
    const actual = await jobReceipt(jobId);
    assert.equal(actual.calls, 1);
    assert.equal(actual.provider_calls, 1, "only the real late receipt increments the provider count");
    assert.equal(actual.candidate_text, null);
    const label = (await labelsFor(draft.id))[0];
    assert.equal(label.translated_text, null);
    assert.equal(label.candidate_text, null);
    const history = await pool.query(`select event_type from worker_execution_audit_logs
      where outbox_event_id=$1 order by created_at`, [final.id]);
    assert.deepEqual(history.rows.map(row => row.event_type),
      ["leased", "lease_reclaimed", "retry_scheduled", "leased", "unknown_outcome_marked"]);
    const audit = await pool.query(`select action from audit_events where entity_id=$1
      and action in ('category_translation_outcome_unknown','category_superseded_execution_receipt')
      order by id`, [jobId]);
    assert.deepEqual(audit.rows.map(row => row.action),
      ["category_translation_outcome_unknown", "category_superseded_execution_receipt"]);
    assert.equal(await reclaim(), false);
    assert.equal(aiCallCount, before + 1);
    assert.equal(fallbackCalls, backups);
  });

  // Optional wall-clock companion to T11e. The regular regression above
  // always runs; this one additionally waits for both production durations.
  if (process.env.QCW_W20_REAL_LEASE === "1") {
    await suite.test("T11f: actual process loss, unmodified 90s queue and 120s category deadlines", async () => {
      const draft = await tplAdmin.fetch(names, categoryInput("catalog-crash-clock", "羊毛套头毛衣"));
      const jobId = (await labelsFor(draft.id))[0].ai_job_id;
      const before = aiCallCount;
      const source = `
        import { registerTestAllowedAiEndpointOrigin } from "./packages/core/ai-adapter.ts";
        import { workPoolOnce } from "./packages/core/worker.ts";
        registerTestAllowedAiEndpointOrigin(process.env.W20_ORIGIN);
        process.stdin.once("data", () => process.exit(71));
        await workPoolOnce("translation_batch", {workerId: "w20-process-loss"});
        process.exit(1);
      `;
      // Stop only this child, after the loopback server has parsed its POST
      // and before the server can return a single byte of the response.
      const child = spawn(process.execPath, ["--import", "tsx", "--input-type=module", "-e", source], {
        env: { ...process.env, W20_ORIGIN: aiOrigin }, stdio: ["pipe", "inherit", "inherit"],
      });
      const exited = once(child, "exit");
      duringCatalogCall = async () => { child.stdin.end("stop"); await exited; };
      const [exitCode] = await exited;
      assert.equal(exitCode, 71);
      assert.equal(duringCatalogCall, undefined);
      assert.equal(aiCallCount, before + 1);
      const row = (await pool.query(`select e.id, e.lease_expires_at-e.started_at=interval '90 seconds' queue_default,
          j.lease_expires_at-j.updated_at=interval '120 seconds' job_default, j.lease_token
        from outbox_events e join ai_translation_jobs j on j.id::text=e.payload->>'job_id'
        where e.type='ai.translate' and j.id=$1 and j.status='running'`, [jobId])).rows[0];
      assert.ok(row?.queue_default && row.job_default && row.lease_token);
      await pool.query(`select pg_sleep(greatest(0,extract(epoch from lease_expires_at-clock_timestamp())))
        from outbox_events where id=$1`, [row.id]);
      const claim = () => workPoolOnce("translation_batch", { workerId: "w20-clock-recovery" });
      assert.equal(await claim(), true);
      const delayed = await pool.query(`select 1 from outbox_events e join ai_translation_jobs j on j.id=$1
        where e.id=$2 and e.next_attempt_at=j.lease_expires_at and e.processed_at is null
        and e.attempts=0 and j.status='running' and j.lease_token=$3 and j.attempts=1`, [jobId, row.id, row.lease_token]);
      assert.equal(delayed.rowCount, 1);
      assert.equal(await claim(), false);
      await pool.query(`select pg_sleep(greatest(0,extract(epoch from next_attempt_at-clock_timestamp())))
        from outbox_events where id=$1`, [row.id]);
      assert.equal(await claim(), true);
      const pending = await pool.query(`select 1 from outbox_events e join ai_translation_jobs j on j.id=$1
        join ai_budget_reservations r on r.reservation_key='job:'||j.id::text||':a1:primary'
        where e.id=$2 and e.outcome_state='unknown_outcome' and e.processed_at is null
          and j.status='unknown_outcome' and j.provider_calls=0 and j.attempts=1
          and r.status='unknown_pending' and r.reserved_cents>0 and r.settled_cents is null`, [jobId, row.id]);
      assert.equal(pending.rowCount, 1);
      assert.equal((await jobReceipt(jobId)).calls, 0);
      assert.equal(await claim(), false);
      assert.equal(aiCallCount, before + 1);
    });
  }

  // The isolated provider received this POST. Advance the two deadlines,
  // never the result, then let the normal recovery worker quarantine it.
  const reclaimLate = async (jobId: string, owner: string) => {
    const due = await pool.query(`with expired as (
        update ai_translation_jobs set lease_expires_at=clock_timestamp()-interval '1 second'
        where id=$1 and status='running' and lease_owner=$2 and attempts=1 returning id)
      update outbox_events e set lease_expires_at=clock_timestamp()-interval '1 second'
      from expired where e.type='ai.translate' and e.payload->>'job_id'=expired.id::text
        and e.lease_owner=$2 and e.processed_at is null`, [jobId, owner]);
    assert.equal(due.rowCount, 1);
    assert.equal(await workPoolOnce("translation_batch", { workerId: "w20-late-reclaimer" }), true);
    const held = await jobReceipt(jobId);
    assert.equal(held.status, "unknown_outcome");
    assert.equal(held.calls, held.provider_calls);
    return held;
  };

  await suite.test("T11g: late primary and fallback receipts count exactly once without reopening a fenced attempt", async () => {
    const run = (workerId: string) => workPoolOnce("translation_batch", { workerId });
    for (const latePrimary of [true, false]) {
      const input = latePrimary ? categoryInput("catalog-late-primary", "绗缝保暖夹克")
        : categoryInput("catalog-late-fallback", "半拉链运动卫衣");
      const draft = await tplAdmin.fetch(names, input);
      const jobId = (await labelsFor(draft.id))[0].ai_job_id;
      const before = aiCallCount, backups = fallbackCalls;
      let latest;
      const reclaim = async () => {
        const held = await reclaimLate(jobId, "w20-late-original");
        assert.equal(held.provider_calls, latePrimary ? 0 : 1);
        if (latePrimary) {
          // A separately approved second attempt can finish before the old
          // HTTP 500 arrives. Its success and target must remain untouched.
          await admin1.fetch(`/staff/admin/ai/jobs/${jobId}/retry`, { confirm_unknown_retry: true });
          failPrimary = false;
          try { assert.equal(await run("w20-approved-retry"), true); } finally { failPrimary = true; }
          latest = (await labelsFor(draft.id))[0];
          assert.equal(latest.translated_text, "Translated " + input.source_text);
        }
      };
      failPrimary = true;
      duringCatalogCall = latePrimary ? reclaim : async () => { duringCatalogCall = reclaim; };
      try { await assert.rejects(run("w20-late-original"), { code: "STALE_QUEUE_LEASE" }); }
      finally { failPrimary = false; }
      assert.ifError(callbackError);
      assert.equal(duringCatalogCall, undefined);
      assert.equal(await run("w20-late-reclaimer"), false);
      assert.equal(aiCallCount, before + 2);
      assert.equal(fallbackCalls, backups + (latePrimary ? 0 : 1));
      const final = await jobReceipt(jobId);
      const target = (await labelsFor(draft.id))[0];
      if (latePrimary) {
        const reservations = await pool.query(`select reservation_key, status, settled_cents from ai_budget_reservations
          where reservation_key like $1 order by reservation_key`, [`job:${jobId}:a1:%`]);
        assert.deepEqual(reservations.rows, [{
          reservation_key: `job:${jobId}:a1:primary`, status: "unknown_pending", settled_cents: null,
        }], "a stale 500 neither proves zero usage nor justifies even a temporary fallback hold");
        assert.equal(final.status, "succeeded");
        assert.deepEqual(target, latest);
      } else {
        assert.equal(final.status, "unknown_outcome");
        assert.equal(final.candidate_text, null);
        assert.equal(target.translated_text, null);
      }
      assert.equal(final.calls, 2);
      assert.equal(final.provider_calls, final.calls);
      const receipt = await pool.query(`select i.used_fallback_route, i.provider_request_id, i.cost_cents, i.cost_status
        from audit_events a join ai_invocations i on i.id::text=a.after->>'invocation_id'
        where a.entity_id=$1 and a.action='category_superseded_execution_receipt' and i.logical_task_id=$1`, [jobId]);
      assert.equal(receipt.rowCount, 1);
      assert.equal(receipt.rows[0].used_fallback_route, !latePrimary);
      if (latePrimary) {
        assert.equal(receipt.rows[0].provider_request_id, "req_w20_500");
        assert.equal(receipt.rows[0].cost_cents, null);
        assert.equal(receipt.rows[0].cost_status, "unknown_pending");
      } else {
        assert.ok(receipt.rows[0].cost_cents > 0);
        assert.equal(receipt.rows[0].cost_status, "estimated");
      }
    }
  });

  const priorFailure = async (jobId: string) => {
    // Fail the actual outbox claim before any provider work and advance only
    // its retry deadline, not the business job or the worker attempt count.
    const claim = await claimNextOutboxJobForPool("translation_batch", "w20-prior");
    assert.equal(claim?.payload.job_id, jobId);
    assert.ok(claim);
    const result = await failOutboxJobFenced(claim.id, claim.lease_token, claim.pool, "w20-prior", "W20_TRANSIENT", 1);
    assert.equal(result.outcome, "retry_scheduled");
    const due = await pool.query(`update outbox_events set next_attempt_at=clock_timestamp()-interval '1 second'
      where id=$1 and attempts=1 and lease_token is null`, [claim.id]);
    assert.equal(due.rowCount, 1);
  };
  const operatorRetries = (id: string) => [`/staff/admin/jobs/${id}/retry`, `/staff/admin/monitoring/jobs/${id}/safe-retry`];
  const failedRow = async (id: string, jobId: string) => {
    const failed = (await admin1.fetch("/staff/admin/jobs")).rows.find((r: { id: string }) => r.id === id);
    assert.ok(failed);
    assert.equal(failed.attempts, 1);
    assert.equal(failed.outcome_state, "normal");
    assert.deepEqual(failed.payload_summary, { job_id: jobId });
    assert.equal(failed.lease_token, undefined);
    assert.equal(failed.payload, undefined);
    return failed;
  };
  const rejectOperatorRetries = async (jobId: string, code: string) => {
    const before = await firstDelivery(jobId);
    for (const path of operatorRetries(before.id)) {
      const denied = await admin1.fetch(path, { attempts: 1, reason: "Verify W20 queue fence" }, "POST", 409);
      assert.equal(denied.error.code, code);
    }
    assert.deepEqual(await firstDelivery(jobId), before);
    const retried = await pool.query(`select 1 from worker_execution_audit_logs
      where outbox_event_id=$1 and event_type='operator_retried'`, [before.id]);
    assert.equal(retried.rowCount, 0);
  };

  await suite.test("T11h: a lost queue lease cannot erase a real ambiguous receipt or deliver the next approved attempt", async () => {
    await reviewer.fetch("/staff/admin/jobs", undefined, "GET", 403);
    for (const prior of [0, 1]) for (const deferred of [false, true]) {
      const draft = await tplAdmin.fetch(names, deferred
        ? categoryInput("catalog-deferred-unknown" + prior, prior ? "带帽长款风衣" : "宽松连帽风衣")
        : categoryInput("catalog-expired-unknown" + prior, prior ? "羊毛开襟背心" : "落肩针织背心"));
      const jobId = (await labelsFor(draft.id))[0].ai_job_id;
      if (prior) await priorFailure(jobId);
      const before = aiCallCount, backups = fallbackCalls;
      const run = (workerId: string) => workPoolOnce("translation_batch", { workerId });
      const retry = (status: number) =>
        admin1.fetch(`/staff/admin/ai/jobs/${jobId}/retry`, { confirm_unknown_retry: true }, "POST", status);
      duringCatalogCall = async () => {
        const sent = await firstDelivery(jobId);
        await expectOpsDelivery(sent.id, jobId, "normal", "running");
        const due = await pool.query(`update outbox_events set lease_expires_at=clock_timestamp()-interval '1 second'
          where id=$1 and lease_owner='w20-ambiguous' and lease_token=$2 and processed_at is null`,
          [sent.id, sent.lease_token]);
        assert.equal(due.rowCount, 1);
        if (deferred) assert.equal(await run("w20-deferrer"), true);
        await admin1.fetch(`/staff/admin/jobs/${sent.id}/cancel`, {reason:"In-flight W20 attempt"}, "POST", 409);
        if (prior && deferred) {
          const listed = await failedRow(sent.id, jobId);
          await rejectOperatorRetries(jobId, "UNKNOWN_OUTCOME_REQUIRES_RECONCILE");
          assert.equal(listed.lease_active, false);
          assert.equal(listed.translation_entity_type, entity);
          assert.equal(listed.translation_status, "running");
        }
      };
      breakResponse = "primary";
      try { await assert.rejects(run("w20-ambiguous"), { code: "STALE_QUEUE_LEASE" }); }
      finally { breakResponse = undefined; }
      assert.ifError(callbackError);
      assert.equal(duringCatalogCall, undefined);
      const pending = await firstDelivery(jobId);
      assert.equal(pending.processed_at, null);
      assert.equal(pending.outcome_state, "normal", "the expired owner cannot transition the queue");
      assert.equal(pending.attempts, prior);
      assert.equal((await jobReceipt(jobId)).status, "unknown_outcome");
      if (prior) {
        const listed = await failedRow(pending.id, jobId);
        await rejectOperatorRetries(jobId, "UNKNOWN_OUTCOME_REQUIRES_RECONCILE");
        assert.equal(listed.lease_active, false);
        assert.equal(listed.translation_entity_type, entity);
        assert.equal(listed.translation_status, "unknown_outcome");
      }
      await expectPendingCharge(jobId, false, "AI_NETWORK_ERROR", null);
      await admin1.fetch(`/staff/admin/jobs/${pending.id}/cancel`, {reason:"Pending W20 receipt"}, "POST", 409);
      await retry(409);
      if (deferred) {
        assert.equal(await run("w20-recover-unknown"), false);
        const due = await pool.query(`update outbox_events set next_attempt_at=clock_timestamp()-interval '1 second'
          where id=$1 and processed_at is null and lease_token is null`, [pending.id]);
        assert.equal(due.rowCount, 1);
      }
      assert.equal(await run("w20-recover-unknown"), true);
      assert.equal(await run("w20-recover-unknown"), false);
      const first = await expectQuarantinedDelivery(jobId, "AI_NETWORK_ERROR", false, prior);
      assert.equal(aiCallCount, before + 1);
      assert.equal((await jobReceipt(jobId)).provider_calls, 1);
      await retry(200);
      assert.equal(await run("w20-approved-after-reclaim"), true);
      assert.equal(await run("w20-approved-after-reclaim"), false);
      assert.deepEqual(await firstDelivery(jobId), first);
      assert.equal((await jobReceipt(jobId)).status, "succeeded");
      await expectOpsDelivery(first.id, jobId, "unknown_outcome", "succeeded");
      await expectPendingCharge(jobId, false, "AI_NETWORK_ERROR", null);
      assert.equal(aiCallCount, before + 2);
      assert.equal(fallbackCalls, backups);
    }
  });

  await suite.test("T11i: an expired queue owner cannot acknowledge a valid category receipt (controlled clock)", async () => {
    const draft = await tplAdmin.fetch(names, categoryInput("catalog-expired-success", "可拆卸羽绒内胆"));
    const jobId = (await labelsFor(draft.id))[0].ai_job_id;
    const event = await firstDelivery(jobId);
    const before = aiCallCount;
    duringCatalogCall = async () => {
      const due = await pool.query(`update outbox_events set lease_expires_at=clock_timestamp()-interval '1 second'
        where id=$1 and lease_owner='w20-expired-success' and processed_at is null`, [event.id]);
      assert.equal(due.rowCount, 1);
    };
    const run = (workerId: string) => workPoolOnce("translation_batch", { workerId });
    const [expired] = await Promise.allSettled([run("w20-expired-success")]);
    assert.ifError(callbackError);
    assert.equal(duringCatalogCall, undefined);
    const receipt = await jobReceipt(jobId);
    assert.equal(receipt.status, "succeeded");
    assert.equal(receipt.provider_calls, 1);
    assert.equal(receipt.calls, 1);
    assert.equal((await firstDelivery(jobId)).processed_at, null);
    assert.equal(expired.status, "rejected");
    assert.equal(expired.reason.code, "STALE_QUEUE_LEASE");
    assert.equal(await run("w20-ack-success"), true);
    assert.equal(await run("w20-ack-success"), false);
    assert.ok((await firstDelivery(jobId)).processed_at);
    assert.deepEqual(await jobReceipt(jobId), receipt);
    assert.equal(aiCallCount, before + 1);
    const log = await pool.query(`select worker_id from worker_execution_audit_logs
      where outbox_event_id=$1 and event_type='completed'`, [event.id]);
    assert.deepEqual(log.rows, [{ worker_id: "w20-ack-success" }]);
  });

  await suite.test("T11j: generic recovery respects a live lease without treating other translations as catalog work", async () => {
    const entityId = randomUUID();
    const before = aiCallCount;
    await tplAdmin.fetch(actions + "/request", {
      mode: "whole_form", purpose_code: "KNOWLEDGE_TRANSLATION_DRAFT", entity_type: "inspection_template",
      entity_id: entityId, fields: [{ field_key: "description", source_text: "下摆拉链张开后量取总长", source_revision: 1 }],
    });
    const jobId = (await pool.query("select id from ai_translation_jobs where entity_id=$1", [entityId])).rows[0].id;
    await priorFailure(jobId);
    const claim = await claimNextOutboxJobForPool("translation_batch", "w20-normal");
    assert.ok(claim && claim.payload.job_id === jobId);
    const listed = await failedRow(claim.id, jobId);
    await rejectOperatorRetries(jobId, "JOB_NOT_RETRYABLE");
    assert.equal(listed.lease_active, true);
    assert.equal(listed.translation_entity_type, undefined);
    assert.equal(listed.translation_status, undefined);
    const released = await failOutboxJobFenced(claim.id, claim.lease_token, claim.pool, "w20-normal", "W20_TRANSIENT", 1);
    assert.equal(released.outcome, "retry_scheduled");
    const res = await admin1.fetch(operatorRetries(claim.id)[1], { attempts: 2, reason: "Retry after release" });
    assert.equal(res.state, "pending");
    assert.equal(await workPoolOnce("translation_batch", { workerId: "w20-retry-normal" }), true);
    assert.equal(aiCallCount, before + 1);
    assert.ok((await firstDelivery(jobId)).processed_at);
  });

  await suite.test("T11k: a late receipt waits for a competing reservation close and never overwrites it", async () => {
    for (const [status, cents, source] of [["settled", 17, "斜纹衬衫式外套"], ["released", 0, "无袖立领棉衣"]] as const) {
      const draft = await tplAdmin.fetch(names, categoryInput("catalog-finance-" + status, source));
      const jobId = (await labelsFor(draft.id))[0].ai_job_id;
      const key = `job:${jobId}:a1:primary`;
      const before = aiCallCount, backups = fallbackCalls;
      const barrier = await pool.connect();
      const pid = (await barrier.query("select pg_backend_pid() pid")).rows[0].pid;
      let closure: { id: string; status: string; settled_cents: number; settled_at: string } | undefined;
      let committed = false;
      duringCatalogCall = async () => {
        const lost = await reclaimLate(jobId, "w20-competing-close");
        assert.equal(lost.calls, 0);
        // Synthetic competing writer, not a billing API or evidence of a
        // real charge. Keep its row lock until the receipt actually waits.
        await barrier.query("begin");
        const result = await barrier.query(`update ai_budget_reservations
          set status=$2, settled_cents=$3, settled_at=clock_timestamp()
          where reservation_key=$1 and status='unknown_pending' and settled_cents is null
          returning id, status, settled_cents, settled_at::text`, [key, status, cents]);
        assert.equal(result.rowCount, 1);
        closure = result.rows[0];
      };
      if (status === "released") breakResponse = "primary";
      const worker = workPoolOnce("translation_batch", { workerId: "w20-competing-close" })
        .then(() => null, error => error);
      try {
        await waitFor(pid, 1);
        assert.ok(closure);
        assert.equal((await jobReceipt(jobId)).calls, 0);
        await barrier.query("commit");
        committed = true;
      } finally {
        duringCatalogCall = undefined;
        breakResponse = undefined;
        if (!committed) await barrier.query("rollback");
        barrier.release();
        await worker;
      }
      assert.ifError(callbackError);
      assert.equal((await worker)?.code, "STALE_QUEUE_LEASE");
      const final = (await pool.query(`select id, status, settled_cents, settled_at::text
        from ai_budget_reservations where reservation_key=$1`, [key])).rows[0];
      assert.deepEqual(final, closure);
      const invoices = await pool.query(`select v.status, v.usage_source, v.input_tokens, v.output_tokens,
          v.cost_cents, v.cost_status, v.error_code from ai_invocations v
        join audit_events a on a.after->>'invocation_id'=v.id::text and a.entity_id=v.logical_task_id
        where v.reservation_id=$1 and v.attempt_key=$2 and v.logical_task_id=$3
          and a.action='category_superseded_execution_receipt'`, [final.id, key, jobId]);
      assert.equal(invoices.rowCount, 1);
      const receipt = invoices.rows[0];
      if (status === "settled") {
        assert.equal(receipt.status, "succeeded");
        assert.equal(receipt.usage_source, "provider_reported");
        assert.equal(receipt.input_tokens, 70);
        assert.equal(receipt.output_tokens, 30);
        assert.equal(receipt.cost_status, "estimated");
        assert.ok(receipt.cost_cents > 0 && receipt.cost_cents !== cents);
      } else {
        assert.equal(receipt.error_code, "AI_NETWORK_ERROR");
        assert.equal(receipt.usage_source, "unknown");
        assert.equal(receipt.cost_status, "unknown_pending");
        assert.equal(receipt.cost_cents, null);
      }
      const job = await jobReceipt(jobId);
      assert.equal(job.status, "unknown_outcome");
      assert.equal(job.calls, 1);
      assert.equal(job.provider_calls, 1);
      assert.equal(job.candidate_text, null);
      assert.equal((await firstDelivery(jobId)).outcome_state, "unknown_outcome");
      assert.equal((await labelsFor(draft.id))[0].translated_text, null);
      assert.equal(await workPoolOnce("translation_batch", { workerId: "w20-no-replay" }), false);
      assert.equal(aiCallCount, before + 1);
      assert.equal(fallbackCalls, backups);
    }
  });

  await suite.test("T11l: receipt and verified billing compete in both lock orders; each attempt contributes one cost", async () => {
    const costs = "/staff/admin/ai/costs";
    const reconcile = costs + "/reconcile";
    const metrics = async () => (await admin1.fetch("/staff/admin/ai/overview")).metrics;
    for (const [order, source] of [
      ["charge-first", "直筒休闲长裤"], ["no-charge-first", "复合针织开衫"], ["receipt-first", "高腰慢跑短裤"],
    ] as const) {
      const fallback = order === "no-charge-first", billingFirst = order !== "receipt-first";
      const cents = fallback ? 0 : 17, leg = fallback ? "fallback" : "primary";
      const draft = await tplAdmin.fetch(names, categoryInput("catalog-billing-" + order, source));
      const jobId = (await labelsFor(draft.id))[0].ai_job_id;
      const key = `job:${jobId}:a1:${leg}`;
      const before = await metrics(), calls = aiCallCount, backups = fallbackCalls;
      const barrier = await pool.connect();
      const pid = (await barrier.query("select pg_backend_pid() pid")).rows[0].pid;
      const hold = async () => (await admin1.fetch(costs)).open_reservations
        .find((h: {job_id: string}) => h.job_id === jobId);
      let ready: Awaited<ReturnType<typeof hold>>, post: ReturnType<Client["fetch"]> | undefined;
      const submit = () => admin1.fetch(reconcile, {
        instance_id: ready.instance_id, reservation_id: ready.reservation_id, evidence_id: ready.evidence_id,
      }, "POST", billingFirst ? 201 : 409).catch(error => { callbackError = error; });
      const firstWriter = async () => {
        const lost = await reclaimLate(jobId, "w20-racing-receipt");
        assert.equal(lost.calls, fallback ? 1 : 0);
        const initial = await hold();
        assert.equal(initial.reconciliation_state, "evidence_required");
        assert.equal(initial.leg, leg);
        // Only the external statement line is synthetic. The reservation,
        // recovery audit, requests and receipt are from the running services.
        await pool.query(`insert into ai_reservation_billing_evidence (reservation_id,instance_id,recovery_audit_id,
            provider_invoice_ref,provider_line_ref,line_sha256,billing_period,currency,outcome,billed_cents,verified_at)
          values ($1,$2,$3,$4,'line-1',$5,$6,'USD',$7,$8,clock_timestamp())`, [
          initial.reservation_id, initial.instance_id, initial.recovery_audit_id, "INV-" + jobId, sha256(key),
          initial.period_month, cents ? "charged" : "confirmed_no_charge", cents,
        ]);
        ready = await hold();
        assert.equal(ready.reconciliation_state, "ready");
        await barrier.query("begin");
        await barrier.query("select id from ai_budget_reservations where id=$1 for update", [ready.reservation_id]);
        if (billingFirst) {
          post = submit();
          await waitFor(pid, 1);
        }
      };
      failPrimary = fallback;
      if (order !== "charge-first") breakResponse = leg;
      duringCatalogCall = fallback ? async () => { duringCatalogCall = firstWriter; } : firstWriter;
      const worker = workPoolOnce("translation_batch", { workerId: "w20-racing-receipt" })
        .then(() => null, error => error);
      try {
        if (!billingFirst) {
          // The receipt keeps the reservation unknown and appends a real
          // invocation. Finance must re-read that fact after the row lock.
          await waitFor(pid, 1);
          post = submit();
        }
        await waitFor(pid, 2);
      } finally {
        await barrier.query("rollback");
        barrier.release();
        await Promise.all([post, worker]);
        failPrimary = false;
        breakResponse = undefined;
        duringCatalogCall = undefined;
      }
      assert.ifError(callbackError);
      assert.equal((await worker)?.code, "STALE_QUEUE_LEASE");
      assert.ok(post);
      const response = await post;
      if (billingFirst) assert.equal(response.adjustment.billed_cents, cents);
      else assert.equal(response.error.code, "AI_HOLD_NOT_OPEN");
      assert.equal(await hold(), undefined);
      const receipt = (await admin1.fetch("/staff/admin/ai/invocations")).invocations
        .find((v: {attempt_key: string}) => v.attempt_key === key);
      assert.equal(receipt.reservation_id, ready.reservation_id);
      assert.equal(receipt.receipt_cost_status, order === "charge-first" ? "estimated" : "unknown_pending");
      assert.equal(receipt.cost_status, billingFirst ? "reconciled" : "unknown_pending");
      const closure = (await pool.query(`select r.status, r.settled_cents, d.evidence_id
        from ai_budget_reservations r left join ai_cost_reconciliation_adjustments d on d.reservation_id=r.id
        where r.id=$1`, [ready.reservation_id])).rows;
      assert.deepEqual(closure, [{
        status: billingFirst ? (cents ? "settled" : "released") : "unknown_pending",
        settled_cents: billingFirst ? cents : null, evidence_id: billingFirst ? ready.evidence_id : null,
      }]);
      if (billingFirst) {
        const duplicate = await admin1.fetch(reconcile, { instance_id: ready.instance_id, invocation_id: receipt.id,
          billed_cents: cents, billing_period: ready.period_month }, "POST", 409);
        assert.equal(duplicate.error.code, "AI_ATTEMPT_RECONCILED");
      }
      const after = await metrics();
      assert.equal(after.total_calls, before.total_calls + (fallback ? 2 : 1));
      assert.equal(after.estimated_cost_cents, before.estimated_cost_cents);
      assert.equal(after.reconciled_billed_cents, before.reconciled_billed_cents + (billingFirst ? cents : 0));
      assert.equal(after.unknown_pending_count, before.unknown_pending_count + (billingFirst ? 0 : 1));
      assert.equal(after.unknown_reserved_cents, before.unknown_reserved_cents + (billingFirst ? 0 : ready.reserved_cents));
      const job = await jobReceipt(jobId);
      assert.equal(job.status, "unknown_outcome");
      assert.equal(job.calls, fallback ? 2 : 1);
      assert.equal(job.provider_calls, job.calls);
      assert.equal(job.candidate_text, null);
      assert.equal((await firstDelivery(jobId)).outcome_state, "unknown_outcome");
      assert.equal((await labelsFor(draft.id))[0].translated_text, null);
      assert.equal(aiCallCount, calls + job.calls);
      assert.equal(fallbackCalls, backups + Number(fallback));
    }
  });

  await suite.test("T12: retaining general translation access after catalog role loss and retiring the prompt both fail closed",async()=>{
    const revoked=await blockedPair(tplAdmin,"revoked","防风棉服");
    const owner=(await jobReceipt(revoked.direct.ai_job_id)).created_by;
    await admin1.fetch(`/staff/users/${owner}/roles`,{roles:["support"],reason:"Reassign catalog author to customer support"});
    await verifyBlockedPair(revoked,"PERMISSION_REVOKED");
    await admin1.fetch(`/staff/admin/ai/jobs/${revoked.direct.ai_job_id}/retry`,{},"POST",409);
    const retired=await blockedPair(admin1,"prompt","高领针织衫");
    const replacement=(await admin1.fetch("/staff/admin/ai/prompts",{purpose_code:purpose,
      title:"Knowledge translation v2",semantic_guidance:"Translate garment terms exactly, without editorial changes."},"POST",201)).prompt;
    await admin2.fetch(`/staff/admin/ai/prompts/${replacement.id}/publish`,{});
    await verifyBlockedPair(retired,"AI_ROUTE_OR_PROMPT_INACTIVE");
  });

  await suite.test("T13: all remaining S12 dynamic translation entities (reports/freight/storage/notifications/support/labels/terms) support AI draft, placeholders, human lock, SoD publish & manual fallback", async () => {
    const instRes = await admin1.fetch(
      "/staff/admin/ai/instances",
      {
        instance_key: "w20-t13",
        display_name: "W20 T13 All-Entities AI",
        adapter_type: "openai_compatible",
        api_protocol: "openai_chat_completions",
        environment: "production",
        base_url: `${aiOrigin}/v1`,
        data_region_policy: "US-ZDR",
        allowed_purposes: [
          "REPORT_TEXT_LOCALIZE",
          "KNOWLEDGE_TRANSLATION_DRAFT",
          "NOTIFICATION_TRANSLATE",
          "SUPPORT_OUTBOUND_TRANSLATE",
          "CMS_TEMPLATE_TRANSLATION_DRAFT",
        ],
      },
      "POST",
      201,
    );
    await admin1.fetch(`/staff/admin/ai/instances/${instRes.instance.id}/secrets`, { secret_name: "api_key", secret_value: "sk-w20-t13" }, "POST", 201);
    await admin1.fetch(`/staff/admin/ai/instances/${instRes.instance.id}/probe`, {}, "POST", 200);
    await admin2.fetch(`/staff/admin/ai/instances/${instRes.instance.id}/approve`, {}, "POST", 200);
    const modRes = await admin1.fetch(
      `/staff/admin/ai/instances/${instRes.instance.id}/models`,
      { requested_model_id: "gpt-4o-mini", supports_structured_output: true },
      "POST",
      201,
    );
    await admin1.fetch(
      `/staff/admin/ai/models/${modRes.model.id}/rates`,
      { currency: "USD", input_micros_per_1k_tokens: 150, output_micros_per_1k_tokens: 600, rate_source: "official_schedule" },
      "POST",
      201,
    );
    await admin1.fetch(`/staff/admin/ai/models/${modRes.model.id}/test`, { target_locale: "en-US" }, "POST", 200);
    await admin2.fetch(`/staff/admin/ai/models/${modRes.model.id}/approve`, {}, "POST", 200);

    const evalCandidatesByPurpose: Record<string, Record<string, string>> = {
      REPORT_TEXT_LOCALIZE: {
        "EVAL-UNINSPECTED-BOUNDARY":
          "Wash fastness and chemical composition were not inspected; sample S-10023 shows a suspected slight oil stain with no visible open seams.",
        "EVAL-CARE-LABEL-BOUNDARY":
          "Care label states 95% cotton, 5% spandex (transcribed from visible label only; no fiber testing performed).",
        "EVAL-SAMPLING-SCOPE":
          "Only the 5 received samples were visually inspected and measured; no pass/fail judgment is made on unshipped bulk inventory.",
      },
      SUPPORT_OUTBOUND_TRANSLATE: {
        "EVAL-SUPPORT-REFUND-VAR":
          "Refund {amount} for order {order_no} will return to the original payment method without affecting the other two retained samples.",
      },
      KNOWLEDGE_TRANSLATION_DRAFT: {
        "EVAL-POM-HALF-CHEST":
          "Flat 1/2 chest width measured 2.5 cm below armhole, tolerance -0.5 cm to +0.5 cm.",
      },
    };

    for (const pCode of [
      "REPORT_TEXT_LOCALIZE",
      "KNOWLEDGE_TRANSLATION_DRAFT",
      "NOTIFICATION_TRANSLATE",
      "SUPPORT_OUTBOUND_TRANSLATE",
      "CMS_TEMPLATE_TRANSLATION_DRAFT",
    ]) {
      const existingPrompts = (await admin1.fetch(`/staff/admin/ai/prompts?purpose_code=${pCode}`)).prompts;
      const publishedPrompt = existingPrompts.find((p: { status: string }) => p.status === "published") ?? existingPrompts[0];
      assert(publishedPrompt, `Expected prompt for ${pCode}`);
      if (publishedPrompt.status !== "published") {
        await admin2.fetch(`/staff/admin/ai/prompts/${publishedPrompt.id}/publish`, {}, "POST", 200);
      }
      const route = await admin1.fetch(
        "/staff/admin/ai/routes",
        {
          purpose_code: pCode,
          primary_instance_id: instRes.instance.id,
          primary_model_id: modRes.model.id,
          prompt_version_id: publishedPrompt.id,
          requires_human_confirmation: true,
        },
        "POST",
        201,
      );
      if (evalCandidatesByPurpose[pCode]) {
        const ev = await admin1.fetch(
          "/staff/admin/ai/evals/run",
          { purpose_code: pCode, route_version_id: route.route.id, candidates_by_case_code: evalCandidatesByPurpose[pCode] },
          "POST",
          201,
        );
        await reviewer.fetch(`/staff/admin/ai/evals/${ev.eval_run.id}/review`, { decision: "approved", notes: "T13 route check" }, "POST", 200);
      }
      await admin2.fetch(`/staff/admin/ai/routes/${route.route.id}/publish`, {}, "POST", 200);
    }

    const cases = [
      {
        entityType: "report_template_version",
        purposeCode: "REPORT_TEXT_LOCALIZE",
        sourceLocale: "zh-CN",
        targetLocale: "en-US",
        fieldKey: "report_title",
        sourceText: "标准成衣质检报告（视觉与尺码抽检）",
        placeholders: [] as string[],
        humanEdit: "Standard Garment QC Report (Visual & Measurement Check)",
      },
      {
        entityType: "freight_rate_template",
        purposeCode: "KNOWLEDGE_TRANSLATION_DRAFT",
        sourceLocale: "zh-CN",
        targetLocale: "en-US",
        fieldKey: "name",
        sourceText: "顺丰标准陆运模板",
        placeholders: [] as string[],
        humanEdit: "SF Express Standard Ground Freight Template",
      },
      {
        entityType: "storage_policy_version",
        purposeCode: "KNOWLEDGE_TRANSLATION_DRAFT",
        sourceLocale: "zh-CN",
        targetLocale: "en-US",
        fieldKey: "notes",
        sourceText: "报告发布后享 15 天免费仓储看护期",
        placeholders: [] as string[],
        humanEdit: "15 free storage days apply after reviewed report publication",
      },
      {
        entityType: "notification_template",
        purposeCode: "NOTIFICATION_TRANSLATE",
        sourceLocale: "en-US",
        targetLocale: "zh-CN",
        fieldKey: "body_template",
        sourceText: "Inspection report ready for {{ref}}. Review at {{link}}",
        placeholders: ["ref", "link"],
        humanEdit: "质检报告 {{ref}} 已就绪，请访问 {{link}} 查看",
      },
      {
        entityType: "support_category",
        purposeCode: "KNOWLEDGE_TRANSLATION_DRAFT",
        sourceLocale: "zh-CN",
        targetLocale: "en-US",
        fieldKey: "name",
        sourceText: "尺寸复核与尺码异议",
        placeholders: [] as string[],
        humanEdit: "Measurement Review & Tolerance Dispute",
      },
      {
        entityType: "support_macro",
        purposeCode: "KNOWLEDGE_TRANSLATION_DRAFT",
        sourceLocale: "zh-CN",
        targetLocale: "en-US",
        fieldKey: "body",
        sourceText: "已为您登记核实请求，客服将在 1 个工作日内同步复测进度。",
        placeholders: [] as string[],
        humanEdit: "Your verification request is logged; support will share the recheck progress within 1 business day.",
      },
      {
        entityType: "label_template",
        purposeCode: "CMS_TEMPLATE_TRANSLATION_DRAFT",
        sourceLocale: "zh-CN",
        targetLocale: "en-US",
        fieldKey: "name",
        sourceText: "逐件实物唯一条码标签",
        placeholders: [] as string[],
        humanEdit: "Per-Item Serialized Barcode Label",
      },
      {
        entityType: "terms_version",
        purposeCode: "CMS_TEMPLATE_TRANSLATION_DRAFT",
        sourceLocale: "en-US",
        targetLocale: "zh-CN",
        fieldKey: "content_md",
        sourceText: "All inspection services cover visual and non-destructive dimensional checks only.",
        placeholders: [] as string[],
        humanEdit: "所有质检服务仅涵盖非破坏性的外观目测与尺寸核验。",
      },
    ];

    for (const c of cases) {
      const entityId = randomUUID();
      const reqRes = await admin1.fetch(
        `${actions}/request`,
        {
          mode: "single_field",
          purpose_code: c.purposeCode,
          entity_type: c.entityType,
          entity_id: entityId,
          source_locale: c.sourceLocale,
          target_locale: c.targetLocale,
          fields: [{
            field_key: c.fieldKey,
            source_revision: 1,
            source_text: c.sourceText,
            placeholders: c.placeholders,
          }],
        },
        "POST",
        200,
      );
      assert.equal(reqRes.queued, true, `Expected AI translation job queued for ${c.entityType}`);
      while (await workPoolOnce("translation_batch", { workerId: "w20-t13" })) {}

      const rowsRes = await admin1.fetch(
        `${editor}?entity_type=${encodeURIComponent(c.entityType)}&entity_id=${entityId}`,
      );
      const aiDraft = rowsRes.translations.find((r: { field_key: string; locale: string }) => r.field_key === c.fieldKey && r.locale === c.targetLocale);
      assert(aiDraft && typeof aiDraft.translated_text === "string" && aiDraft.translated_text.length > 0, `Expected AI draft text for ${c.entityType}`);
      for (const ph of c.placeholders) {
        assert(aiDraft.translated_text.includes(ph), `Expected placeholder ${ph} preserved in AI draft for ${c.entityType}`);
      }

      // Human edit + lock + SoD review + publish-entity
      await admin1.fetch(
        `${actions}/${aiDraft.id}/apply-candidate`,
        { edited_text: c.humanEdit, lock_human: true, submit_for_review: true },
        "POST",
        200,
      );
      const pending = (await reviewer.fetch(`${editor}?entity_type=${encodeURIComponent(c.entityType)}&entity_id=${entityId}`))
        .translations.sort((a: { revision: number }, b: { revision: number }) => b.revision - a.revision)[0];
      assert.equal(pending.human_locked, true);
      await reviewer.fetch(`${editor}/${pending.id}/decide`, { decision: "approve" }, "POST", 200);
      const pubRes = await reviewer.fetch(
        `${actions}/publish-entity`,
        {
          entity_type: c.entityType,
          entity_id: entityId,
          required_fields: [c.fieldKey],
          required_locales: [c.targetLocale],
          source_locale: c.sourceLocale,
        },
        "POST",
        200,
      );
      assert.equal(pubRes.published_count, 1);
    }

    // Manual fallback when purpose route is absent/disabled (INSPECTION_REQUIREMENT_TRANSLATE has no published route here)
    const manualEntityId = randomUUID();
    const fallbackRes = await admin1.fetch(
      `${actions}/request`,
      {
        mode: "single_field",
        purpose_code: "INSPECTION_REQUIREMENT_TRANSLATE",
        entity_type: "support_macro",
        entity_id: manualEntityId,
        source_locale: "zh-CN",
        target_locale: "en-US",
        fields: [{ field_key: "title", source_revision: 1, source_text: "人工备用翻译标题", placeholders: [] }],
      },
      "POST",
      409,
    );
    assert.equal(fallbackRes.error.code, "AI_ROUTE_NOT_CONFIGURED");
    await admin1.fetch(editor, {
      entity_type: "support_macro",
      entity_id: manualEntityId,
      field_key: "title",
      source_revision: 1,
      source_text: "人工备用翻译标题",
      source_locale: "zh-CN",
      locale: "en-US",
      translated_text: "Manual Fallback Translation Title",
      translator_kind: "human",
      submit_for_review: true,
    }, "POST", 201);
    const manualRow = (await reviewer.fetch(`${editor}?entity_type=support_macro&entity_id=${manualEntityId}`)).translations[0];
    await reviewer.fetch(`${editor}/${manualRow.id}/decide`, { decision: "approve" }, "POST", 200);
    const pubManual = await reviewer.fetch(
      `${actions}/publish-entity`,
      {
        entity_type: "support_macro",
        entity_id: manualEntityId,
        required_fields: ["title"],
        required_locales: ["en-US"],
        source_locale: "zh-CN",
      },
      "POST",
      200,
    );
    assert.equal(pubManual.published_count, 1);
  });
});
