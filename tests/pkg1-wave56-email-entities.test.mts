import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomUUID, createHmac, randomBytes } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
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
const origin = new URL(process.env.APP_URL ?? "http://localhost:3000").origin;
const { handle } = await import("../packages/core/http");
const { pool, transaction } = await import("../packages/db");
const { addEmailOtpIdentity } = await import("../packages/core/auth");
const { renderTransactionalEmailFromTemplate } = await import("../packages/core/email");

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
    ["receiving", "inspector", "reviewer", "admin"].map((n) => n + "@qcw.test"),
  ]);
});

after(() => pool.end());

class Client {
  private jar = new Map<string, string>();
  async fetch(path: string, body?: unknown, method = body === undefined ? "GET" : "POST", expected = 200, key = randomUUID()) {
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
    assert.equal(res.status, expected, path + " " + (path === "/staff/admin/bootstrap" || path.startsWith("/staff/invitations/") ? data?.error?.code : JSON.stringify(data)));
    return data;
  }
  async login(email: string) {
    const otp = await this.fetch("/auth/otp/request", { email }, "POST", 202);
    return this.fetch("/auth/otp/verify", { challenge_id: otp.challenge_id, code: otp.demo_code });
  }
}

async function createStaffAdmin(emailPrefix: string) {
  const email = `${emailPrefix}-${randomUUID().slice(0, 6)}@qcw.test`;
  const userId = randomUUID();
  await transaction(async (db) => {
    await db.query("insert into users(id,display_name,locale) values($1,$2,'zh-CN')", [userId, "Backup Owner"]);
    const ver = await db.query<{ id: string }>(
      `insert into user_emails(user_id,original_email,normalized_email,verified_at,is_primary,login_enabled)
       values($1,$2::text,($2::text)::citext,now(),true,true) returning id`,
      [userId, email],
    );
    await addEmailOtpIdentity(db, userId, ver.rows[0].id);
    await db.query("insert into staff_roles(user_id,role) values($1,'super_admin')", [userId]);
  });
  const c = new Client();
  await c.login(email);
  return { client: c, userId, email };
}

test("TASK-194B: bilingual notification templates enforce SoD publish, XSS guard & honest email readiness", async () => {
  const admin = new Client();
  await admin.login("admin@qcw.test");
  const { client: admin2, userId: admin2Id } = await createStaffAdmin("owner2");
  const receiver = new Client();
  await receiver.login("receiving@qcw.test");

  // 1) Ordinary receiver is blocked from reading/editing templates & email readiness
  await receiver.fetch("/staff/admin/notification-templates", undefined, "GET", 403);
  await receiver.fetch("/staff/admin/email-readiness", undefined, "GET", 403);

  // 2) Seeded bilingual published templates exist (payment.confirmed en-US + zh-CN)
  const list = await admin.fetch("/staff/admin/notification-templates");
  assert(list.templates.some((t: { template_code: string; locale: string; status: string }) => t.template_code === "payment.confirmed" && t.locale === "zh-CN" && t.status === "published"));
  assert(list.templates.some((t: { template_code: string; locale: string; status: string }) => t.template_code === "payment.confirmed" && t.locale === "en-US" && t.status === "published"));

  // 3) Reject unsafe HTML/script tags and unsupported runtime placeholders in template body
  await admin.fetch(
    "/staff/admin/notification-templates",
    {
      template_code: "payment.confirmed",
      locale: "zh-CN",
      subject_template: "Bad <script>alert(1)</script> {ref}",
      body_template: "Open {link}",
      allowed_variables: ["ref", "link"],
    },
    "POST",
    422,
  );
  await admin.fetch(
    "/staff/admin/notification-templates",
    {
      template_code: "payment.confirmed",
      locale: "zh-CN",
      subject_template: "Bad {secretToken}",
      body_template: "Open {link}",
      allowed_variables: ["ref", "link"],
    },
    "POST",
    422,
  );

  // 4) Create v2 zh-CN draft, reject author self-publish (SoD), expire admin2 MFA -> 403, refresh MFA -> publish v2
  const draft = await admin.fetch(
    "/staff/admin/notification-templates",
    {
      template_code: "payment.confirmed",
      locale: "zh-CN",
      subject_template: "V2 付款已核收{ref}",
      body_template: "V2 专属对账链接：{link}",
      allowed_variables: ["ref", "link"],
    },
    "POST",
    201,
  );
  assert.equal(draft.version, 2);
  await admin.fetch(`/staff/admin/notification-templates/${draft.id}/publish`, {}, "POST", 403);

  await pool.query("update sessions set mfa_at = now() - interval '30 minutes' where user_id = $1", [admin2Id]);
  await admin2.fetch(`/staff/admin/notification-templates/${draft.id}/publish`, {}, "POST", 403);
  await pool.query("update sessions set mfa_at = now() where user_id = $1", [admin2Id]);

  const pub = await admin2.fetch(`/staff/admin/notification-templates/${draft.id}/publish`, {}, "POST", 200);
  assert.equal(pub.status, "published");

  const rendered = await renderTransactionalEmailFromTemplate(pool, {
    templateCode: "payment.confirmed",
    locale: "zh",
    orderPublicNo: "QW261127001",
    isTest: false,
  });
  assert.equal(rendered.locale, "zh-CN");
  assert.equal(rendered.templateVersion, 2);
  assert.match(rendered.subject, /^V2 付款已核收/);

  // 5) Readiness strictly never conflates connection test with live delivery
  const readiness = await admin.fetch("/staff/admin/email-readiness");
  assert.equal(readiness.connection_test_equals_live_delivery, false);
});

test("TASK-178: legal entities, merchant instances (accepting_new vs legacy_only) & opening readiness matrix", async () => {
  const admin = new Client();
  await admin.login("admin@qcw.test");
  const receiver = new Client();
  await receiver.login("receiving@qcw.test");

  await receiver.fetch("/staff/admin/legal-entities", undefined, "GET", 403);
  await receiver.fetch("/staff/admin/merchant-instances", undefined, "GET", 403);
  await receiver.fetch("/staff/admin/opening-readiness", undefined, "GET", 403);
  await receiver.fetch("/staff/admin/setup", undefined, "GET", 403);
  await receiver.fetch("/staff/admin/bootstrap", {}, "POST", 403);
  await admin.fetch("/staff/admin/bootstrap", {}, "POST", 403);
  const inspector = new Client();
  await inspector.login("inspector@qcw.test");
  await inspector.fetch("/staff/admin/opening-readiness", undefined, "GET", 403);
  await inspector.fetch("/staff/admin/merchant-instances", undefined, "GET", 403);

  // 1) Company without registration_no is rejected, whereas individual_operator needs no fake BR
  await admin.fetch(
    "/staff/admin/legal-entities",
    {
      entity_code: "CO_MISSING_BR",
      entity_type: "company",
      public_trade_name: "Test Co",
      legal_name: "Test Co Limited",
      jurisdiction: "HK",
      contact_email: "ops@example.com",
      service_address: "Room 101, HK",
    },
    "POST",
    422,
  );

  const ind = await admin.fetch(
    "/staff/admin/legal-entities",
    {
      entity_code: "IND_HK_01",
      entity_type: "individual_operator",
      public_trade_name: "QC Studio Operator",
      legal_name: "Individual Operator HK",
      jurisdiction: "HK",
      contact_email: "owner@example.com",
      service_address: "Workshop 2, Kowloon, HK",
    },
    "POST",
    201,
  );
  const co = await admin.fetch(
    "/staff/admin/legal-entities",
    {
      entity_code: "HK_CORP_02",
      entity_type: "company",
      public_trade_name: "QC Warehouse HK",
      legal_name: "QC Warehouse Testing Limited",
      jurisdiction: "HK",
      registration_no: "BR-99887766",
      contact_email: "corp@example.com",
      service_address: "Unit 5, New Territories, HK",
    },
    "POST",
    201,
  );

  await admin.fetch(`/staff/admin/legal-entities/${ind.id}/activate`, {});
  await admin.fetch(`/staff/admin/legal-entities/${ind.id}/retire`, {}, "POST", 409); // active default cannot retire
  await admin.fetch(`/staff/admin/legal-entities/${co.id}/activate`, {}); // switches default cleanly
  await admin.fetch(`/staff/admin/legal-entities/${ind.id}/retire`, {}); // now allowed; historical data preserved

  const entities = await admin.fetch("/staff/admin/legal-entities");
  const coRow = entities.entities.find((e: { id: string }) => e.id === co.id);
  const indRow = entities.entities.find((e: { id: string }) => e.id === ind.id);
  assert.equal(coRow.is_default_for_new_orders, true);
  assert.equal(indRow.status, "retired");
  assert.equal(indRow.legal_name, "Individual Operator HK");

  // 2) Dual Stripe merchant instances: switch primary and retire legacy to legacy_only without losing account record
  const m1 = await admin.fetch(
    "/staff/admin/merchant-instances",
    {
      instance_code: "stripe-hk-legacy",
      provider: "stripe",
      environment: "live",
      legal_entity_id: co.id,
      external_account_id: "acct_legacy_001",
      supported_currencies: ["USD"],
      settlement_account_masked: "ZA ****1111",
      status: "accepting_new",
      is_primary_for_new_orders: true,
    },
    "POST",
    201,
  );
  const m2 = await admin.fetch(
    "/staff/admin/merchant-instances",
    {
      instance_code: "stripe-hk-new",
      provider: "stripe",
      environment: "live",
      legal_entity_id: co.id,
      external_account_id: "acct_new_002",
      supported_currencies: ["USD", "CNY"],
      settlement_account_masked: "HSBC ****2222",
      status: "accepting_new",
      is_primary_for_new_orders: true,
    },
    "POST",
    201,
  );
  await admin.fetch(`/staff/admin/merchant-instances/${m1.id}/status`, {
    status: "legacy_only",
    reason: "Cut over new orders to stripe-hk-new while preserving legacy refunds/disputes",
  });

  const instances = await admin.fetch("/staff/admin/merchant-instances");
  const m1After = instances.instances.find((m: { id: string }) => m.id === m1.id);
  const m2After = instances.instances.find((m: { id: string }) => m.id === m2.id);
  assert.equal(m1After.status, "legacy_only");
  assert.equal(m1After.is_primary_for_new_orders, false);
  assert.equal(m2After.status, "accepting_new");
  assert.equal(m2After.is_primary_for_new_orders, true);

  // 3) Opening readiness capability matrix separates required/conditional/optional cleanly
  const readiness = await admin.fetch("/staff/admin/opening-readiness");
  assert.equal(readiness.capabilities.google_oidc.tier, "required");
  assert.equal(readiness.capabilities.microsoft_oidc.tier, "required");
  assert.equal(readiness.capabilities.legal_entity.configured, true);
  assert.equal(readiness.capabilities.paypal_manual.default_off, true);
  assert.equal(readiness.capabilities.ocr_paddle.blocks_manual_workflow, false);
  assert.equal(readiness.opening_approved, false);
});

test("TASK-178 / 180A · first Owner: installation-only grant, expiry, target, MFA, atomic completion and restart", async t => {
  const { ownerEntry, requireUninitialized } = await import("../packages/core/owner-bootstrap");
  const { resolvePortalRoute, staffTabs } = await import("../packages/core/portal-routes");
  const { assertLastOwnerPreserved } = await import("../packages/core/authz-contract");
  const { hash } = await import("../packages/core/common");
  assert.equal(resolvePortalRoute("/admin/setup")?.area, "admin");
  assert(!resolvePortalRoute("/admin/setup/anything"));
  assert(staffTabs("admin", ["super_admin"]).some(([path]) => path === "/admin/setup"));
  assert(!staffTabs("admin", ["receiver"]).some(([path]) => path === "/admin/setup"));
  const directory = mkdtempSync(join(tmpdir(), "qcw-first-owner-"));
  const email = "verified-owner@qcw.test";
  const path = "/staff/admin/bootstrap";
  const priorDemo = process.env.QCW_DEMO;
  const priorApp = process.env.APP_URL;
  process.env.QCW_DEMO = "0";
  process.env.APP_URL = origin;
  const issue = (ttl = 900, extra: Record<string,string> = {}) => {
    const file = join(directory, randomUUID());
    const log = execFileSync(process.execPath, ["--import","tsx","scripts/provision-first-owner.mts","--issue"], {
      env: { ...process.env, QCW_OWNER_TARGET_ORIGIN: origin, QCW_OWNER_TARGET_DATABASE: databaseName,
        QCW_OWNER_VERIFIED_EMAIL: email, QCW_OWNER_BOOTSTRAP_FILE: file, QCW_OWNER_TTL_SECONDS: String(ttl), ...extra },
      encoding: "utf8", stdio: "pipe",
    });
    const credential = readFileSync(file, "utf8");
    assert.equal(statSync(file).mode & 0o777, 0o600);
    assert(!log.includes(credential) && !log.includes(email));
    return { action: "begin", email, credential };
  };
  const state = (client: Client) => transaction(db => ownerEntry(db, client.jar.get("qcw_owner_setup") ?? ""));
  function otp(secret: string, delta = 0) {
    const bytes = Buffer.alloc(8);
    bytes.writeBigUInt64BE(BigInt(Math.floor(Date.now()/30000)+delta));
    const digest = createHmac("sha1",Buffer.from(secret, "hex")).update(bytes).digest();
    return String((digest.readUInt32BE(digest[19] & 15) & 0x7fffffff) % 1000000).padStart(6,"0");
  }
  try {
    const first = new Client();
    assert.equal(await state(first), null);
    assert.throws(() => issue(), "An existing organization cannot be bootstrapped");
    await resetTestPublicSchema(pool);
    execFileSync(process.execPath, ["scripts/migrate.mjs"], {env: process.env, stdio: "pipe"});
    assert.equal(await state(first), null);
    await first.fetch("/staff/admin/setup", undefined, "GET", 401);
    assert.throws(() => issue(600,{QCW_OWNER_TARGET_DATABASE:"qcw_test-wrong"}));
    assert.throws(() => issue(600,{QCW_OWNER_TARGET_ORIGIN:"https://different.example.invalid"}));
    const expired = issue(1);
    await new Promise(resolve => setTimeout(resolve,1100));
    await first.fetch(path, expired, "POST", 403);
    const replaced = issue();
    const grant = issue();
    assert.equal((await state(first))?.stage,"begin");
    await first.fetch(path, replaced, "POST", 403);
    await first.fetch(path, {...grant,email:"other@qcw.test"}, "POST", 403);
    await first.fetch(path, {...grant,credential:randomBytes(32).toString("base64url")}, "POST", 403);
    const challenge = await first.fetch(path, grant);
    assert.equal((await state(first))?.stage,"complete");
    assert.equal(await state(new Client()),null);
    await new Client().fetch(path,grant,"POST",403);
    const secret = challenge.totp_secret_hex;
    const password = randomBytes(25).toString("hex") + "Az9";
    const completion = {
      action:"complete", display_name:"Isolated test Owner", password, locale:"zh-CN", confirm_identity:true,
      entity:{ entity_code:"TEST-ONLY", entity_type:"individual_operator", contact_email:email, legal_name:"Isolated test individual",
        public_trade_name:"Test only warehouse", jurisdiction:"Test region", service_address:"Test only, no live business" },
    };
    await new Client().fetch(path,{...completion,totp_code:otp(secret)},"POST",403);
    await first.fetch(path,{...completion,password:"weak",totp_code:otp(secret)},"POST",422);
    const deniedCode = Array.from({length:12},(_,n)=>String(n).padStart(6,"0"))
      .find(code=>![-1,0,1,2].some(d=>otp(secret,d)===code))!;
    await first.fetch(path,{...completion,totp_code:deniedCode},"POST",422);
    await first.fetch(path,{...completion,entity:{...completion.entity,entity_type:"company"},totp_code:otp(secret)},"POST",422);
    assert.equal((await pool.query("SELECT id FROM users")).rowCount,0, "No partial Owner or session after draft failure");
    const rival = new Client();
    rival.jar = new Map(first.jar);
    const finish = {...completion,totp_code:otp(secret)};
    const concurrent = await Promise.all([first,rival].map(async client => {
      const res = await handle(new Request(origin + "/api/v1" + path, {method:"POST", headers:{
        origin, "content-type":"application/json", cookie:[...client.jar].map(([k,v])=>k+"="+v).join("; "),
        "x-csrf-token":client.jar.get("qcw_csrf")!,
      },body:JSON.stringify(finish)}),path);
      if(res.status===201) for (const line of res.headers.getSetCookie()) {
        const part = line.match(/^([^=]+)=([^;]*)/);
        if (part) client.jar.set(part[1],part[2]);
      }
      return { status:res.status,client,body:await res.json() };
    }));
    assert.deepEqual(concurrent.map(r=>r.status).sort(),[201,403]);
    const winner = concurrent.find(r=>r.status===201)!;
    assert.equal(winner.body.recovery_codes.length,8);
    const owner = winner.client;
    const onboarded = await owner.fetch("/staff/admin/setup");
    assert.equal(onboarded.entities[0].status,"draft");
    assert.equal(onboarded.entities[0].registration_no,null);
    assert.equal(onboarded.readiness.opening_approved,false);
    assert.equal(onboarded.commercial.production,"PRODUCTION_NOT_READY");
    assert.equal(onboarded.counts.other_admins,0);
    assert.equal((await pool.query("SELECT id FROM sessions WHERE kind='staff' AND mfa_at IS NOT NULL")).rowCount,1);
    const receipts = await pool.query("SELECT * FROM owner_bootstrap_audit");
    assert.equal(receipts.rowCount,1);
    await assert.rejects(transaction(db=>assertLastOwnerPreserved(db,receipts.rows[0].bootstrapped_user_id)),/last remaining active/);
    const closed = await pool.query("SELECT state,grant_digest,browser_digest,pending_mfa FROM owner_setup_grants WHERE state='consumed'");
    assert.deepEqual(closed.rows,[{ state:"consumed",grant_digest:null,browser_digest:null,pending_mfa:null }]);
    const log = JSON.stringify((await pool.query("SELECT * FROM audit_events")).rows);
    assert([grant.credential,secret,password,winner.body.recovery_codes[0]].every(v=>!log.includes(v)));
    assert.equal((await pool.query("SELECT id FROM sessions WHERE token_hash=$1", [hash(owner.jar.get("session")!)])).rowCount,1);
    assert.equal(await state(new Client()),null);
    assert.throws(()=>issue());
    await new Client().fetch(path,grant,"POST",403);
    const resumed = new Client();
    await resumed.fetch("/staff/auth/login",{ email, password, otp:otp(secret,1) });
    assert.equal((await resumed.fetch("/staff/admin/setup")).entities[0].id,onboarded.entities[0].id);

    await t.test("TASK-179: only a password and MFA enabled Owner can preserve administrative access", async () => {
      const { pendingStaffInvitationLink } = await import("../packages/core/staff-invitation-link");
      const { actorForSession, staffUpdateUserStatus } = await import("../packages/core/auth");
      const { revokeStaffActiveLeases } = await import("../packages/core/scheduling-dispatch");
      const { OWNER_LIFECYCLE_LOCK_KEY } = await import("../packages/core/authz-contract");
      const { Problem } = await import("../packages/core/common");
      const originalId = receipts.rows[0].bootstrapped_user_id;
      const protectedOwner = (e: unknown) => e instanceof Problem && e.code === "LAST_OWNER_PROTECTED" && e.status === 409;
      const secondEmail = "second-owner@qcw.test";
      const invited = await resumed.fetch("/staff/admin/employees", {
        display_name: "Second test Owner", work_email: secondEmail, roles: ["super_admin"], locale: "zh-CN",
      }, "POST", 201);
      assert(!("activation_token" in invited));
      // Resolve the same one-use link as the mail sender, without sending to an external service.
      const link = await pendingStaffInvitationLink(pool, invited.invitation_id, invited.user_id, secondEmail, origin);
      assert(link);
      const token = new URLSearchParams(new URL(link.url).hash.slice(1)).get("invite");
      assert(token);
      const second = new Client();
      const enrollment = await second.fetch("/staff/invitations/start-mfa", { token });
      await transaction(db => assertLastOwnerPreserved(db, invited.user_id));
      await assert.rejects(transaction(db => assertLastOwnerPreserved(db, originalId)), protectedOwner);
      const secondPassword = randomBytes(25).toString("hex") + "Bz9";
      await second.fetch("/staff/invitations/accept", {
        token, password: secondPassword, totp_code: otp(enrollment.totp_secret_hex),
      });
      // Enrollment is durable and does not require the replacement to keep a session open.
      await transaction(db => assertLastOwnerPreserved(db, originalId));
      await second.fetch("/staff/auth/login", { email: secondEmail, password: secondPassword, otp: otp(enrollment.totp_secret_hex, 1) });
      const session = second.jar.get("session");
      const actor = await actorForSession(session);
      assert(session && actor && actor.id === invited.user_id && actor.roles.includes("super_admin"));

      // Rollback-only corruption fixtures on the genuinely activated second Owner.
      // The role and an MFA-authenticated session still exist throughout these checks.
      await transaction(async db => {
        for (const sql of [
          "UPDATE users SET password_hash = NULL, mfa_secret_enc = NULL WHERE id = $1",
          "UPDATE users SET password_hash = NULL WHERE id = $1",
          "UPDATE users SET password_hash = 'not-a-password-hash' WHERE id = $1",
          "UPDATE users SET mfa_secret_enc = NULL WHERE id = $1",
          "UPDATE users SET mfa_secret_enc = repeat('A', 91) WHERE id = $1",
          "UPDATE staff_profiles SET mfa_enrolled_at = NULL WHERE user_id = $1",
          "UPDATE staff_profiles SET account_security_status = 'locked' WHERE user_id = $1",
          "UPDATE staff_profiles SET employment_status = 'offboarded' WHERE user_id = $1",
          "UPDATE user_emails SET login_enabled = false WHERE user_id = $1",
        ]) {
          await db.query("SAVEPOINT damaged_owner");
          assert.equal((await db.query(sql, [actor.id])).rowCount, 1);
          await assert.rejects(assertLastOwnerPreserved(db, originalId), protectedOwner);
          await db.query("ROLLBACK TO SAVEPOINT damaged_owner");
          await db.query("RELEASE SAVEPOINT damaged_owner");
        }
        await db.query("SAVEPOINT historical_owner");
        await db.query("UPDATE staff_profiles SET employment_status = 'on_leave' WHERE user_id = $1", [actor.id]);
        await assertLastOwnerPreserved(db, originalId);
        // Legacy profile-less credentials remain valid; the role alone still does not.
        await db.query("DELETE FROM staff_profiles WHERE user_id = $1", [actor.id]);
        await assertLastOwnerPreserved(db, originalId);
        await db.query("UPDATE users SET mfa_secret_enc = NULL WHERE id = $1", [actor.id]);
        await assert.rejects(assertLastOwnerPreserved(db, originalId), protectedOwner);
        await db.query("ROLLBACK TO SAVEPOINT historical_owner");
      });

      // Hold the real disable transaction open. A concurrent removal has to see
      // the committed status, not the old active row from before its lock wait.
      const contender = await pool.connect();
      try {
        await contender.query("BEGIN");
        let competing: Promise<unknown> | undefined;
        await transaction(async db => {
          // Mirror the admin status route's emergency lease revocation on this same transaction.
          let revokedFor: string | undefined;
          await staffUpdateUserStatus(db, actor, originalId, { status: "disabled", reason: "Test Owner handover" }, hash(session),
            async (lockedDb, admin, userId) => {
              assert.equal(lockedDb, db);
              await revokeStaffActiveLeases(lockedDb, admin, userId, "staff_security_disabled", true);
              revokedFor = userId;
            });
          assert.equal(revokedFor, originalId);
          const lock = await contender.query("SELECT pg_try_advisory_xact_lock(hashtextextended($1,0)) AS acquired", [OWNER_LIFECYCLE_LOCK_KEY]);
          assert.equal(lock.rows[0].acquired, false);
          competing = assertLastOwnerPreserved(contender, actor.id).then(() => null, error => error);
        });
        assert.ok(protectedOwner(await competing));
      } finally {
        await contender.query("ROLLBACK");
        contender.release();
      }
      await transaction(async db => {
        await db.query("SAVEPOINT no_usable_owner");
        await db.query("UPDATE users SET mfa_secret_enc = NULL WHERE id = $1", [actor.id]);
        await assert.rejects(assertLastOwnerPreserved(db, originalId), protectedOwner);
        assert.equal(await ownerEntry(db, ""), null);
        await assert.rejects(requireUninitialized(db), e => e instanceof Problem && e.code === "OWNER_BOOTSTRAP_CLOSED");
        await db.query("ROLLBACK TO SAVEPOINT no_usable_owner");
      });
      await resumed.fetch("/staff/admin/setup", undefined, "GET", 401);
      assert.equal((await second.fetch("/staff/admin/setup")).entities[0].id, onboarded.entities[0].id);
      assert.equal(await state(new Client()), null);
      assert.throws(() => issue());
    });
  } finally {
    if(priorDemo===undefined) delete process.env.QCW_DEMO; else process.env.QCW_DEMO=priorDemo;
    if(priorApp===undefined) delete process.env.APP_URL; else process.env.APP_URL=priorApp;
    rmSync(directory,{recursive:true,force:true});
  }
});
