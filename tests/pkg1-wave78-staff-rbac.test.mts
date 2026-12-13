import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { execFileSync } from "node:child_process";
import { createHmac, randomBytes, randomUUID } from "node:crypto";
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
const { seal } = await import("../packages/core/crypto");
const { addEmailOtpIdentity, passwordHash } = await import("../packages/core/auth");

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

function generateTotp(secretHex: string, offsetSeconds = 0) {
  const counter = Math.floor((Date.now() + offsetSeconds * 1000) / 30000);
  const bytes = Buffer.alloc(8);
  bytes.writeBigUInt64BE(BigInt(counter));
  const h = createHmac("sha1", Buffer.from(secretHex, "hex")).update(bytes).digest();
  const num = (h.readUInt32BE(h[19]! & 15) & 0x7fffffff) % 1000000;
  return String(num).padStart(6, "0");
}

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
              ...(body instanceof FormData ? {} : { "content-type": "application/json" }),
            }
          : {}),
      },
      ...(body !== undefined ? { body: body instanceof FormData ? body : JSON.stringify(body) } : {}),
    });
    const res = await handle(req, path.split("?")[0]);
    for (const c of res.headers.getSetCookie()) {
      const m = c.match(/^([^=]+)=([^;]*)/);
      if (m) this.jar.set(m[1], m[2]);
    }
    const data = await res.json();
    assert.equal(res.status, expected, path + " " + JSON.stringify(data));
    return data;
  }
  // A real streaming request: the staff identity has already been read when
  // the handler asks for the body, but the control write has not begun.
  async pendingControl(path:string,body:unknown,key=randomUUID(),method:'POST'|'DELETE'='POST') {
    let reading!:()=>void,deliver!:()=>void;
    const ready=new Promise<void>(resolve=>{reading=resolve;});
    const release=new Promise<void>(resolve=>{deliver=resolve;});
    const stream=new ReadableStream<Uint8Array>({
      async pull(controller) {
        reading();
        await release;
        controller.enqueue(new TextEncoder().encode(JSON.stringify(body)));
        controller.close();
      },
    },{highWaterMark:0});
    const result=handle(new Request(origin+"/api/v1"+path,{
      method,duplex:"half",headers:{origin,"content-type":"application/json","idempotency-key":key,
        cookie:[...this.jar].map(([k,v])=>k+"="+v).join("; "),"x-csrf-token":this.jar.get("qcw_csrf")??""},
      body:stream,
    } as RequestInit),path);
    await Promise.race([ready,result.then(()=>{throw new Error("Control request did not reach its body.");})]);
    return async()=>{deliver();return result;};
  }
  // Keep the old jar for post-rotation revocation assertions. Do not print
  // credentials or cookies on failure or assume which racing request wins.
  async changePassword(fields:Record<string,string>,withCsrf=true) {
    const path="/staff/me/password";
    const response=await handle(new Request(origin+"/api/v1"+path,{
      method:"POST",headers:{origin,"content-type":"application/json",
        cookie:[...this.jar].map(([k,v])=>k+"="+v).join("; "),
        ...(withCsrf?{"x-csrf-token":this.jar.get("qcw_csrf")??""}:{}),
      },body:JSON.stringify(fields),
    }),path);
    if(response.ok) {
      assert(response.headers.getSetCookie().some(c=>c.startsWith("session=;")&&c.includes("Max-Age=0")));
      assert(response.headers.getSetCookie().some(c=>c.startsWith("qcw_csrf=;")&&c.includes("Max-Age=0")));
    } else assert.equal(response.headers.getSetCookie().length,0);
    return {status:response.status,body:await response.json()};
  }
  async loginOtp(email: string) {
    const otp = await this.fetch("/auth/otp/request", { email }, "POST", 202);
    return this.fetch("/auth/otp/verify", { challenge_id: otp.challenge_id, code: otp.demo_code });
  }
}

// Synthetic pre-onboarding owners still need a usable password + second factor;
// a demo role or an old session alone must not satisfy the last-owner check.
async function loginLegacyOwner(client:Client,email:string) {
  const password="W78-Owner-"+randomUUID(), secret=randomBytes(20).toString("hex");
  const initialized = await pool.query(
    `update users u set password_hash=$2,mfa_secret_enc=$3
       from user_emails e where u.id=e.user_id and e.normalized_email=$1 and e.login_enabled and e.verified_at is not null
         and exists(select 1 from staff_roles s where s.user_id=u.id and s.role='super_admin')
         and not exists(select 1 from staff_profiles p where p.user_id=u.id)`,
    [email,passwordHash(password),seal(secret).toString("base64url")]);
  assert.equal(initialized.rowCount,1);
  assert.equal((await client.fetch("/staff/auth/login",{email,password,otp:generateTotp(secret)})).kind,"staff");
  return password;
}

async function createSuperAdmin(prefix: string) {
  const email = `${prefix}-${randomUUID().slice(0, 6)}@qcw.test`;
  const userId = randomUUID();
  await transaction(async (db) => {
    await db.query("insert into users(id,display_name,locale) values($1,$2,'zh-CN')", [userId, "Second Admin"]);
    const ver = await db.query<{ id: string }>(
      `insert into user_emails(user_id,original_email,normalized_email,verified_at,is_primary,login_enabled)
       values($1,$2::text,($2::text)::citext,now(),true,true) returning id`,
      [userId, email],
    );
    await addEmailOtpIdentity(db, userId, ver.rows[0].id);
    await db.query("insert into staff_roles(user_id,role) values($1,'super_admin')", [userId]);
  });
  const c = new Client();
  const password=await loginLegacyOwner(c,email);
  return { client: c, userId, email, password };
}

test("TASK-179 & TASK-180: staff invite/MFA/offboard lifecycle and dynamic RBAC with instant revocation", async () => {
  const admin = new Client();
  await loginLegacyOwner(admin,"admin@qcw.test");
  const { client: admin2 } = await createSuperAdmin("owner-rbac");
  const receiver = new Client();
  await receiver.loginOtp("receiving@qcw.test");

  // Non-super_admin cannot invite staff or manage RBAC
  await receiver.fetch("/staff/admin/employees", undefined, "GET", 403);
  await receiver.fetch("/staff/admin/rbac/roles", undefined, "GET", 403);

  // Email collision against existing account rejected 409
  await admin.fetch(
    "/staff/admin/employees",
    {
      display_name: "Duplicate Email Staff",
      work_email: "receiving@qcw.test",
      roles: ["receiver"],
      allowed_warehouse_ids: ["wh-sz-01"],
    },
    "POST",
    409,
  );

  // 1) Admin invites new inspector (with multi-warehouse profile scope)
  const workEmail = `new-insp-${randomUUID().slice(0, 6)}@qcw.test`;
  const invited = await admin.fetch(
    "/staff/admin/employees",
    {
      display_name: "Zhang Wei Inspector",
      work_email: workEmail,
      roles: ["inspector"],
      allowed_warehouse_ids: ["wh-sz-01", "wh-gz-02"],
      default_warehouse_id: "wh-sz-01",
      locale: "zh-CN",
    },
    "POST",
    201,
  );
  assert.equal(invited.employment_status, "pending_onboarding");
  assert.ok(invited.activation_token);

  // Verify email_deliveries queued for staff.invited on invite
  const queuedDeliveries = (
    await pool.query<{ count: string }>(
      `select count(*)::text as count
       from email_deliveries d join notifications n on n.id = d.notification_id
       where n.user_id = $1 and n.template = 'staff.invited'`,
      [invited.user_id],
    )
  ).rows[0];
  assert.equal(Number(queuedDeliveries.count), 1);

  // GET employee detail NEVER echoes activation tokens or hashes
  const detail = await admin.fetch(`/staff/admin/employees/${invited.user_id}`);
  assert.equal(detail.invitations.length, 1);
  assert.equal("token_hash" in detail.invitations[0], false);

  // Read-only GET preview is email-scanner safe (non-consuming)
  const anon = new Client();
  const prev1 = await anon.fetch(`/staff/invitations/preview?token=${encodeURIComponent(invited.activation_token)}`);
  const prev2 = await anon.fetch(`/staff/invitations/preview?token=${encodeURIComponent(invited.activation_token)}`);
  assert.equal(prev1.status, "pending");
  assert.equal(prev2.status, "pending");

  // Resend supersedes old invitation, enqueues a second delivery & issues a new valid token
  const resent = await admin.fetch(`/staff/admin/employees/${invited.user_id}/invitations/resend`, {});
  await anon.fetch("/staff/invitations/start-mfa", { token: invited.activation_token }, "POST", 409);
  const queuedAfterResend = (
    await pool.query<{ count: string }>(
      `select count(*)::text as count
       from email_deliveries d join notifications n on n.id = d.notification_id
       where n.user_id = $1 and n.template = 'staff.invited'`,
      [invited.user_id],
    )
  ).rows[0];
  assert.equal(Number(queuedAfterResend.count), 2);

  // Enroll TOTP & accept activation with strong password + live TOTP; verify hashed recovery codes at rest
  // Starting MFA and normal departure must not cross-lock or archive a
  // pending invitation. The same enrollment must still activate below.
  const [mfaSetup, refusedDeparture] = await Promise.all([
    anon.fetch("/staff/invitations/start-mfa", { token: resent.activation_token }),
    admin.fetch(`/staff/admin/employees/${invited.user_id}/offboard`, { reason: "Not yet onboarded" }, "POST", 409),
  ]);
  assert.equal(refusedDeparture.error.code,"STAFF_NOT_ACTIVATED");
  const totpEnrollCode = generateTotp(mfaSetup.totp_secret_hex, -30); // use offset slot -30s so real login slot (0s) stays unconsumed
  const password = "StrongStaff!Password2026";
  const accepted = await anon.fetch("/staff/invitations/accept", {
    token: resent.activation_token,
    password,
    totp_code: totpEnrollCode,
  });
  assert.equal(accepted.activated, true);
  assert.equal(accepted.recovery_codes_once.length, 8);
  const storedProfile = (
    await pool.query<{ recovery_code_hashes: string[] }>(
      "select recovery_code_hashes from staff_profiles where user_id = $1",
      [invited.user_id],
    )
  ).rows[0];
  assert.equal(storedProfile.recovery_code_hashes.length, 8);
  for (const plain of accepted.recovery_codes_once) {
    assert.equal(storedProfile.recovery_code_hashes.includes(plain), false);
  }

  // Expired, revoked, auth_version-invalidated & email-conflict invitation guards
  const expiredInvite = await admin.fetch(
    "/staff/admin/employees",
    { display_name: "Expired Staff", work_email: `exp-${randomUUID().slice(0, 6)}@qcw.test`, roles: ["receiver"] },
    "POST",
    201,
  );
  await pool.query("update staff_invitations set expires_at = now() - interval '2 hours' where id = $1", [
    expiredInvite.invitation_id,
  ]);
  const expPreview = await anon.fetch(`/staff/invitations/preview?token=${encodeURIComponent(expiredInvite.activation_token)}`);
  assert.equal(expPreview.status, "expired");
  await anon.fetch("/staff/invitations/start-mfa", { token: expiredInvite.activation_token }, "POST", 409);
  await anon.fetch(
    "/staff/invitations/accept",
    { token: expiredInvite.activation_token, password, totp_code: "123456" },
    "POST",
    409,
  );

  const revokableInvite = await admin.fetch(
    "/staff/admin/employees",
    { display_name: "Revoked Staff", work_email: `rev-${randomUUID().slice(0, 6)}@qcw.test`, roles: ["receiver"] },
    "POST",
    201,
  );
  await admin.fetch(`/staff/admin/employees/${revokableInvite.user_id}/invitations/revoke`, {});
  await anon.fetch("/staff/invitations/start-mfa", { token: revokableInvite.activation_token }, "POST", 409);

  // Revoke-sessions bumps auth_version, invalidates any open invitation snapshot
  const versionResetInvite = await admin.fetch(
    "/staff/admin/employees",
    { display_name: "Reset Invite Staff", work_email: `rst-${randomUUID().slice(0, 6)}@qcw.test`, roles: ["receiver"] },
    "POST",
    201,
  );
  await admin.fetch(`/staff/admin/employees/${versionResetInvite.user_id}/revoke-sessions`, { reason: "Security reset" });
  const rstPreview = await anon.fetch(
    `/staff/invitations/preview?token=${encodeURIComponent(versionResetInvite.activation_token)}`,
  );
  assert.equal(rstPreview.status, "revoked");
  await anon.fetch("/staff/invitations/start-mfa", { token: versionResetInvite.activation_token }, "POST", 409);

  // Email race conflict during acceptStaffInvitation fails loudly with 409 EMAIL_CONFLICT
  const conflictEmail = `conflict-${randomUUID().slice(0, 6)}@qcw.test`;
  const conflictInvite = await admin.fetch(
    "/staff/admin/employees",
    { display_name: "Conflict Staff", work_email: conflictEmail, roles: ["receiver"] },
    "POST",
    201,
  );
  const conflictMfa = await anon.fetch("/staff/invitations/start-mfa", { token: conflictInvite.activation_token });
  const squatterId = randomUUID();
  await transaction(async (db) => {
    await db.query("insert into users(id, display_name, locale) values($1, 'Squatter', 'en')", [squatterId]);
    await db.query(
      `insert into user_emails(user_id, original_email, normalized_email, verified_at, is_primary, login_enabled)
       values($1, $2::text, ($2::text)::citext, now(), true, true)`,
      [squatterId, conflictEmail],
    );
  });
  const conflictAccept = await anon.fetch(
    "/staff/invitations/accept",
    { token: conflictInvite.activation_token, password, totp_code: generateTotp(conflictMfa.totp_secret_hex) },
    "POST",
    409,
  );
  assert.equal(conflictAccept.error.code, "EMAIL_CONFLICT");

  // Replay accept rejected 409
  await anon.fetch(
    "/staff/invitations/accept",
    { token: resent.activation_token, password, totp_code: generateTotp(mfaSetup.totp_secret_hex) },
    "POST",
    409,
  );

  // Sign in via REAL production /staff/auth/login (password + TOTP)
  const staffSession = new Client();
  const loginRes = await staffSession.fetch("/staff/auth/login", {
    email: workEmail,
    password,
    otp: generateTotp(mfaSetup.totp_secret_hex),
  });
  assert.equal(loginRes.kind, "staff");

  // Revoke invitation on already-active staff is 409
  await admin.fetch(`/staff/admin/employees/${invited.user_id}/invitations/revoke`, {}, "POST", 409);

  // 2) TASK-180: Dynamic RBAC custom role lifecycle + scope intersection + instant session revocation
  const rolesHub = await admin.fetch("/staff/admin/rbac/roles");
  assert.ok(rolesHub.roles.filter((r: { is_system_preset: boolean }) => r.is_system_preset).length >= 8);

  // Reject arbitrary unknown permission string & reserved preset code
  await admin.fetch(
    "/staff/admin/rbac/roles",
    {
      role_code: "bad_custom",
      display_name_zh: "非法角色",
      display_name_en: "Bad Custom",
      permissions: ["hack.everything"],
    },
    "POST",
    422,
  );
  await admin.fetch(
    "/staff/admin/rbac/roles",
    {
      role_code: "super_admin",
      display_name_zh: "伪造超管",
      display_name_en: "Spoof Owner",
      permissions: ["warehouse.intake"],
    },
    "POST",
    409,
  );

  // Admin creates custom role, SoD blocks self-publish, Admin2 publishes cleanly
  const customDraft = await admin.fetch(
    "/staff/admin/rbac/roles",
    {
      role_code: "packer_specialist",
      display_name_zh: "拣货打包专员",
      display_name_en: "Packer Specialist",
      permissions: ["logistics.pick_pack", "warehouse.move"],
    },
    "POST",
    201,
  );
  await admin.fetch(`/staff/admin/rbac/roles/${customDraft.id}/publish`, { reason: "Self publish" }, "POST", 403);

  const impact = await admin2.fetch(`/staff/admin/rbac/roles/${customDraft.id}/impact`);
  assert.equal(impact.role_code, "packer_specialist");
  const publishedRole = await admin2.fetch(`/staff/admin/rbac/roles/${customDraft.id}/publish`, {
    reason: "Approved specialist role for warehouse sorting",
  });
  assert.equal(publishedRole.status, "active");

  // Assign custom role with stricter warehouse scope ["wh-sz-01"] -> revokes existing staffSession instantaneously
  await admin.fetch("/staff/admin/rbac/assignments", {
    user_id: invited.user_id,
    role_id: customDraft.id,
    warehouse_scope: ["wh-sz-01"],
  });
  await staffSession.fetch("/staff/me/effective-permissions", undefined, "GET", 401);

  // Re-login via /staff/auth/login (slot +30s) & verify unified effective permissions + intersected warehouse scope
  const refreshedSession = new Client();
  await refreshedSession.fetch("/staff/auth/login", {
    email: workEmail,
    password,
    otp: generateTotp(mfaSetup.totp_secret_hex, 30),
  });
  const effective = await refreshedSession.fetch("/staff/me/effective-permissions");
  assert.equal(effective.permissions.includes("qc.execute"), true);
  assert.equal(effective.permissions.includes("logistics.pick_pack"), true);
  assert.deepEqual(effective.allowed_warehouse_ids, ["wh-sz-01"]);
  assert.equal(effective.mobile_modules.includes("mobile_pack_handover"), true);

  // Blocking archive & custom assignment on preset role, or archive on active custom role with assignments
  const presetRole = rolesHub.roles.find((r: { role_code: string }) => r.role_code === "receiver");
  const ownerPreset = rolesHub.roles.find((r: { role_code: string }) => r.role_code === "super_admin");
  await admin.fetch(`/staff/admin/rbac/roles/${presetRole.id}/archive`, {}, "POST", 409);
  await admin.fetch(`/staff/admin/rbac/roles/${customDraft.id}/archive`, {}, "POST", 409);
  await admin.fetch("/staff/admin/rbac/assignments", { user_id: invited.user_id, role_id: ownerPreset.id }, "POST", 409);

  // Reject assigning custom RBAC role to customer account (422) & enforce disjoint multi-role warehouse intersection + re-publish revocation
  const customerId = randomUUID();
  await transaction(async (db) => {
    await db.query("insert into users(id, display_name, locale) values($1, 'Non Staff Customer', 'en')", [customerId]);
  });
  await admin.fetch(
    "/staff/admin/rbac/assignments",
    { user_id: customerId, role_id: publishedRole.id, warehouse_scope: ["wh-sz-01"] },
    "POST",
    422,
  );
  const roleB = await admin.fetch(
    "/staff/admin/rbac/roles",
    {
      role_code: "sorting_auditor",
      display_name_zh: "分拣复核专员",
      display_name_en: "Sorting Auditor",
      permissions: ["warehouse.move"],
    },
    "POST",
    201,
  );
  await admin2.fetch(`/staff/admin/rbac/roles/${roleB.id}/publish`, { reason: "Approve disjoint role test" });
  const receiverId = (await receiver.fetch("/me")).actor.id;
  await admin.fetch("/staff/admin/rbac/assignments", {
    user_id: receiverId,
    role_id: publishedRole.id,
    warehouse_scope: ["wh-sz-02"],
  });
  await receiver.fetch("/staff/me/effective-permissions", undefined, "GET", 401);
  const receiverRefreshed = new Client();
  await receiverRefreshed.loginOtp("receiving@qcw.test");
  const receiverEffective = await receiverRefreshed.fetch("/staff/me/effective-permissions");
  assert.deepEqual(receiverEffective.allowed_warehouse_ids, ["wh-sz-02"]);

  // Assigning a disjoint warehouse scope ["wh-bj-03"] narrows intersection to [] (never resurrects warehouses)
  await admin.fetch("/staff/admin/rbac/assignments", {
    user_id: receiverId,
    role_id: roleB.id,
    warehouse_scope: ["wh-bj-03"],
  });
  const receiverDisjoint = new Client();
  await receiverDisjoint.loginOtp("receiving@qcw.test");
  const disjointEffective = await receiverDisjoint.fetch("/staff/me/effective-permissions");
  assert.deepEqual(disjointEffective.allowed_warehouse_ids, []);

  // Re-publishing active custom role (v2) immediately revokes active sessions of assigned staff
  await admin2.fetch(`/staff/admin/rbac/roles/${roleB.id}/publish`, { reason: "v2 publish revokes active staff sessions" });
  await receiverDisjoint.fetch("/staff/me/effective-permissions", undefined, "GET", 401);

  // Explicit revoke-sessions endpoint terminates an active session immediately
  const receiverRevokeTarget = new Client();
  await receiverRevokeTarget.loginOtp("receiving@qcw.test");
  await admin.fetch(`/staff/admin/employees/${receiverId}/revoke-sessions`, { reason: "Manual emergency session cut" });
  await receiverRevokeTarget.fetch("/staff/me/effective-permissions", undefined, "GET", 401);

  await admin.fetch("/staff/admin/rbac/assignments", { user_id: receiverId, role_id: publishedRole.id }, "DELETE", 200);
  await admin.fetch("/staff/admin/rbac/assignments", { user_id: receiverId, role_id: roleB.id }, "DELETE", 200);

  // Removing assignment revokes old session & allows archiving cleanly
  await admin.fetch("/staff/admin/rbac/assignments", { user_id: invited.user_id, role_id: customDraft.id }, "DELETE", 200);
  await refreshedSession.fetch("/staff/me/effective-permissions", undefined, "GET", 401);
  const archivedRole = await admin.fetch(`/staff/admin/rbac/roles/${customDraft.id}/archive`, {});
  assert.equal(archivedRole.status, "archived");

  // 3) Offboarding preserves historical user record, creates handovers, validates delegates & enforces last-Owner protection
  const adminMe = await admin.fetch("/me");
  const selfOffboardAttempt = await admin.fetch(
    `/staff/admin/employees/${adminMe.actor.id}/offboard`,
    { reason: "Self offboard attempt" },
    "POST",
    409,
  );
  assert.equal(selfOffboardAttempt.error.code, "SELF_OFFBOARD_FORBIDDEN");
  await admin.fetch(`/staff/admin/employees/${customerId}/offboard`, { reason: "Not staff" }, "POST", 422);
  // Use a real owned support case, not a made-up inspection task string.
  await admin.fetch(`/staff/users/${invited.user_id}/roles`, {roles:["inspector","support"],reason:"Handle support case handover"});
  const activeCase = await admin.fetch("/staff/support/tickets", {
    contact_email:"case-w78@qcw.test",subject:"W78 outstanding inquiry",body:"Private staff note",
    assignee_id:invited.user_id,
  },"POST",201);
  const duty = {entity_type:"tickets",entity_id:activeCase.id,revision:1};
  const profilePath = `/staff/admin/employees/${invited.user_id}`;
  const snapshot = await admin.fetch(profilePath);
  assert.equal(snapshot.open_work.length,0);
  assert.deepEqual(snapshot.open_tickets.map((item:{id:string})=>item.id),[activeCase.id]);
  assert(!JSON.stringify(snapshot).includes("Private staff note"));
  assert(!JSON.stringify(snapshot).includes("case-w78@qcw.test"));
  assert.equal((await admin.fetch(profilePath+"/offboard",{reason:"Missing case"},"POST",409)).error.code,"HANDOVER_CHANGED");
  await admin.fetch(profilePath+"/offboard",{reason:"Stale revision",handover_to_user_id:adminMe.actor.id,
    handover_items:[{...duty,revision:3}]},"POST",409);
  await admin.fetch(profilePath+"/offboard",{reason:"Fabricated record",handover_to_user_id:adminMe.actor.id,
    handover_items:[duty,{entity_type:"inspection_task",entity_id:"task-001"}]},"POST",409);
  await admin.fetch(profilePath+"/offboard",{reason:"Wrong role",handover_to_user_id:receiverId,
    handover_items:[duty]},"POST",422);
  await admin.fetch(
    `/staff/admin/employees/${invited.user_id}/offboard`,
    { reason: "Missing delegate", handover_items: [duty] },
    "POST",
    422,
  );
  await admin.fetch(
    `/staff/admin/employees/${invited.user_id}/offboard`,
    {
      reason: "Self handover",
      handover_to_user_id: invited.user_id,
      handover_items: [duty],
    },
    "POST",
    422,
  );
  await admin.fetch(
    `/staff/admin/employees/${invited.user_id}/offboard`,
    {
      reason: "Customer delegate",
      handover_to_user_id: customerId,
      handover_items: [duty],
    },
    "POST",
    409,
  );

  await transaction(async (db) => {
    const emailRow = await db.query<{ id: string }>(
      "select id from user_emails where user_id = $1 and is_primary = true",
      [invited.user_id],
    );
    await addEmailOtpIdentity(db, invited.user_id, emailRow.rows[0].id);
  });
  const newLogin = new Client();
  await newLogin.loginOtp(workEmail);
  const offboarded = await admin.fetch(`/staff/admin/employees/${invited.user_id}/offboard`, {
    reason: "Employee resignation handover complete",
    handover_to_user_id: adminMe.actor.id,
    handover_items: [duty],
  });
  assert.equal(offboarded.employment_status, "offboarded");
  assert.equal(offboarded.handovers_created, 1);
  assert.equal(offboarded.cases_transferred,1);
  assert.equal(offboarded.pending_acceptance,0);
  const assigned = await admin.fetch("/staff/support/tickets/"+activeCase.id);
  assert.equal(assigned.assignee_id,adminMe.actor.id);
  assert.equal(assigned.revision,2);
  assert.equal(assigned.state,"open");
  const history = (await admin.fetch(profilePath)).handovers;
  assert.equal(history[0].status,"completed");
  assert.equal(history[0].entity_id,activeCase.id);
  assert.equal(history[0].to_user_id,adminMe.actor.id);
  const owner = (await admin.fetch("/staff/admin/employees/"+adminMe.actor.id));
  assert(owner.open_tickets.some((t:{id:string})=>t.id===activeCase.id));
  assert.equal(owner.handovers[0].id,history[0].id);
  await newLogin.fetch("/staff/me/effective-permissions", undefined, "GET", 401);
  await admin.fetch(`/staff/admin/employees/${invited.user_id}/offboard`, { reason: "Double offboard attempt" }, "POST", 409);
  await admin.fetch("/staff/admin/rbac/assignments", { user_id: invited.user_id, role_id: roleB.id }, "POST", 409);

  // Preserved user row & audit_events after offboard
  const preservedRows = (
    await pool.query<{ ucount: string; acount: string }>(
      `select
         (select count(*)::text from users where id = $1) as ucount,
         (select count(*)::text from audit_events where entity_id = $1 and action = 'offboard_staff') as acount`,
      [invited.user_id],
    )
  ).rows[0];
  assert.equal(Number(preservedRows.ucount), 1);
  assert.equal(Number(preservedRows.acount), 1);

  // Legacy staff (no staff_profiles row) offboards once cleanly, blocks second offboard & blocks custom RBAC assignment
  await admin.fetch(`/staff/admin/employees/${receiverId}/offboard`, { reason: "Legacy offboard" });
  await admin.fetch(`/staff/admin/employees/${receiverId}/offboard`, { reason: "Legacy double offboard" }, "POST", 409);
  await admin.fetch("/staff/admin/rbac/assignments", { user_id: receiverId, role_id: roleB.id }, "POST", 409);

  // Offboarding admin2 leaves admin as sole super_admin, whose removal hits LAST_OWNER_PROTECTED
  const admin2Me = await admin2.fetch("/me");
  await admin.fetch(`/staff/admin/employees/${admin2Me.actor.id}/offboard`, { reason: "Leave single owner" });
  const lastOwnerBlock = await admin.fetch(
    `/staff/admin/employees/${adminMe.actor.id}/offboard`,
    { reason: "Attempt removing sole remaining owner" },
    "POST",
    409,
  );
  assert.equal(lastOwnerBlock.error.code, "LAST_OWNER_PROTECTED");
});

test("QC-AUD-032: non-demo transport delivers a private single-use invitation, not a login URL or an admin credential", async (t) => {
  const admin = new Client();
  await admin.loginOtp("admin@qcw.test");
  const adminId = (await admin.fetch("/me")).actor.id;
  const member = new Client();
  const { deliverEmailOnce } = await import("../packages/core/email");
  const env = { ...process.env };
  const sent: { To: string; TextBody: string; Subject: string; Metadata: unknown }[] = [];
  t.mock.method(globalThis, "fetch", async (url: string, init: RequestInit) => {
    assert.equal(url, "https://api.postmarkapp.com/email");
    sent.push(JSON.parse(String(init.body)));
    return Response.json({ MessageID: randomUUID(), ErrorCode: 0 });
  });
  Object.assign(process.env, {
    QCW_DEMO: "0", EMAIL_PROVIDER: "postmark", POSTMARK_SERVER_TOKEN: "in-process-fixture-only", EMAIL_FROM: "fixture@qcw.test",
  });
  try {
    const workEmail = `onboarding-${randomUUID().slice(0, 6)}@qcw.test`;
    const body = { display_name: "Invited Operator", work_email: workEmail, roles: ["inspector"], locale: "en-US", expiry_hours: 4 };
    const employee = await admin.fetch("/staff/admin/employees", body, "POST", 201);
    const path = "/staff/admin/employees/" + employee.user_id;
    assert.equal("activation_token" in employee, false);
    await admin.fetch(`/staff/users/${employee.user_id}/roles`, { roles: ["receiver"], reason: "Cannot bypass onboarding" }, "POST", 409);
    await admin.fetch(`/staff/users/${employee.user_id}/status`, { status: "active", reason: "Cannot bypass onboarding" }, "POST", 409);

    const resend = await admin.fetch(path + "/invitations/resend", {});
    assert.equal("activation_token" in resend, false);
    // The old queued delivery is discarded at claim, not sent or retried.
    for (let i = 0; i < 8 && await deliverEmailOnce(); i++) { /* drain the isolated queue */ }
    const messages = sent.filter((m) => m.To === workEmail);
    assert.equal(messages.length, 1);
    const link = messages[0].TextBody.split("\n").find((line) => line.startsWith(origin + "/staff/mfa?"));
    assert.ok(link && !messages[0].TextBody.includes("/staff/login"));
    const href = new URL(link);
    assert.equal(href.search, "?locale=en-US");
    const token = new URLSearchParams(href.hash.slice(1)).get("invite");
    assert.ok(token && token.length >= 40);
    assert.equal(JSON.stringify(messages[0].Metadata).includes(token), false);
    assert.equal(messages[0].Subject.includes(token), false);
    const detail = await admin.fetch(path);
    assert.equal(detail.invitations[0].delivery_state, "submitted");
    assert.equal(detail.invitations[1].error_code, "INVITATION_UNAVAILABLE");
    assert.equal(Date.parse(detail.invitations[0].expires_at) - Date.parse(detail.invitations[0].created_at), 4 * 3600_000);
    assert.equal(JSON.stringify(detail).includes(token), false);

    // The fragment isn't sent to an HTTP GET; a link scanner cannot consume it.
    for (let i = 0; i < 2; i++) {
      const preview = await member.fetch("/staff/invitations/preview?token=" + encodeURIComponent(token));
      assert.equal(preview.status, "pending");
    }
    const setup = await member.fetch("/staff/invitations/start-mfa", { token });
    const password = "PrivateCode" + randomUUID() + "7";
    const activate = { password, token, totp_code: generateTotp(setup.totp_secret_hex) };
    const attempts = await Promise.all([0, 1].map(async () => {
      const response = await handle(new Request(origin + "/api/v1/staff/invitations/accept", {
        method: "POST", headers: { origin, "content-type": "application/json" }, body: JSON.stringify(activate),
      }), "/staff/invitations/accept");
      return { status: response.status, result: await response.json() };
    }));
    assert.deepEqual(attempts.map((a) => a.status).sort(), [200, 409]);
    const activated = attempts.find((a) => a.status === 200)!.result;
    assert.equal(activated.recovery_codes_once.length, 8);
    await member.fetch("/staff/auth/login", { email: workEmail, password, otp: generateTotp(setup.totp_secret_hex, 30) });
    assert.ok((await member.fetch("/staff/me/effective-permissions")).permissions.includes("qc.execute"));
    await member.fetch("/staff/admin/employees", undefined, "GET", 403);
    const { rows } = await pool.query(
      `select 'notification' as source, to_jsonb(n)::text as item from notifications n where user_id=$1
       union all select 'master',to_jsonb(m)::text from notification_masters m where m.template_code='staff.invited'
       union all select 'channel',to_jsonb(c)::text from notification_channel_deliveries c where recipient_user_id=$1
       union all select 'audit',to_jsonb(a)::text from audit_events a where actor_id in ($1, $2)
       union all select 'invite',to_jsonb(i)::text from staff_invitations i where user_id=$1
       union all select 'idempotency',to_jsonb(k)::text from idempotency_keys k`, [employee.user_id, adminId]);
    for (const row of rows) {
      for (const secret of [token, setup.totp_secret_hex, password, ...activated.recovery_codes_once]) {
        assert.equal(row.item.includes(secret), false, "private value in " + row.source);
      }
    }
    await admin.fetch(path + "/offboard", { reason: "Retire isolated fixture" });
    await member.fetch("/staff/me/effective-permissions", undefined, "GET", 401);
    await admin.fetch(`/staff/users/${employee.user_id}/status`, { status: "active", reason: "Unsafe reactivation" }, "POST", 409);
  } finally {
    for (const key of ["QCW_DEMO", "EMAIL_PROVIDER", "POSTMARK_SERVER_TOKEN", "EMAIL_FROM"]) {
      if (env[key] === undefined) delete process.env[key]; else process.env[key] = env[key];
    }
  }
});

async function rbacEmployee(owner:Client,sites:string[]=[]) {
  const email="scope-"+randomUUID()+"@qcw.test",password="Operator-78!"+randomUUID();
  const {user_id:id,activation_token:token}=await owner.fetch("/staff/admin/employees",{
    display_name:"Scoped operator",work_email:email,roles:["inspector"],allowed_warehouse_ids:sites,
  },"POST",201);
  const registration=new Client();
  const mfa=await registration.fetch("/staff/invitations/start-mfa",{token});
  const {recovery_codes_once:codes}=await registration.fetch("/staff/invitations/accept",{
    token,password,totp_code:generateTotp(mfa.totp_secret_hex,-30),
  });
  let index=0;
  return {id,async login(){
    const client=new Client();
    await client.fetch("/staff/auth/login",{email,password,recovery_code:codes[index++]});
    return client;
  }};
}

// Wait for an actual conflict with this fixture's transaction, not a fixed
// sleep. Never inspect another session's query, credentials or case data.
async function atBlockedWrite(
  holdSql:string,lockId:string,release:()=>Promise<Response>,whileWaiting:()=>Promise<void>,
) {
  let response!:Promise<Response>;
  await transaction(async db=>{
    await db.query(holdSql,[lockId]);
    response=release();
    const until=Date.now()+10_000;
    while (!(await db.query(`select exists(select 1 from pg_locks l where not l.granted
      and pg_backend_pid()=any(pg_blocking_pids(l.pid))) waiting`)).rows[0].waiting) {
      assert(Date.now()<until,"The mutation never reached the expected database lock.");
      await new Promise(resolve=>setTimeout(resolve,10));
    }
    await whileWaiting();
  });
  return response;
}

test("TASK-180 · bootstrap scope never gains an operational warehouse by creating the first physical site",async()=>{
  assert.equal((await pool.query("select 1 from warehouses")).rowCount,0);
  const {client:author}=await createSuperAdmin("scope-author");
  const {client:review}=await createSuperAdmin("scope-review");
  const roles="/staff/admin/rbac/roles",assign="/staff/admin/rbac/assignments",me="/staff/me/effective-permissions";
  const role=await author.fetch(roles,{role_code:"bootstrap_move",display_name_en:"Move before site",display_name_zh:"筹备移库",
    permissions:["warehouse.move","notifications.read_own"]},"POST",201);
  const base=roles+"/"+role.id;
  await review.fetch(base+"/publish",{reason:"Review staged warehouse responsibilities"});
  const empty=await rbacEmployee(author),text=await rbacEmployee(author);
  for(const [person,scope] of [[empty,[]],[text,["wh-west-legacy"]]] as const) {
    await author.fetch(assign,{user_id:person.id,role_id:role.id,warehouse_scope:scope});
  }
  const noSite=await empty.login(),symbolic=await text.login();
  assert(!(await noSite.fetch(me)).permissions.includes("warehouse.move"));
  const original=await symbolic.fetch(me);
  assert(original.warehouse_restricted);
  assert.deepEqual(original.allowed_warehouse_ids,["wh-west-legacy"]);
  const site=randomUUID();
  await pool.query(`insert into warehouses(id,warehouse_code,name_zh,name_en,status,allow_fulfillment,allow_dispatch)
    values ($1,'W78-BOOT','筹备仓','First site','active',true,true)`,[site]);
  for(const client of [noSite,symbolic]) {
    const grants=await client.fetch(me);
    assert(!grants.permissions.includes("warehouse.move") && !grants.mobile_modules.includes("mobile_storage_move"));
    assert(!(await client.fetch("/staff/mobile/home")).capabilities.inventory_putaway_move.enabled);
  }
  const stillRestricted=await symbolic.fetch(me);
  assert(stillRestricted.warehouse_restricted);
  assert.deepEqual(stillRestricted.allowed_warehouse_ids,[]);
  await author.fetch(assign,{user_id:empty.id,role_id:role.id,warehouse_scope:[]},"POST",422);
  await author.fetch(assign,{user_id:text.id,role_id:role.id,warehouse_scope:["wh-west-legacy"]},"POST",422);
  const proposed=await author.fetch(base+"/revisions",{display_name_zh:"新仓移库",display_name_en:"Site move",
    base_version:1,permissions:role.permissions,reason:"Attach physical warehouse before opening"},"POST",201);
  const reviewView=await review.fetch(base+"/impact");
  assert.equal(reviewView.assignments.length,2);
  assert(reviewView.assignments.every((a:{scope_required:boolean})=>a.scope_required));
  const decision=base+"/revisions/"+proposed.id+"/decision";
  const approve={decision:"approve",reason:"Verify the attached site restrictions",impact_hash:reviewView.impact_hash};
  assert.equal((await review.fetch(decision,approve,"POST",409)).error.code,"ROLE_REVISION_SCOPE_REQUIRED");
  for(const person of [empty,text]) await author.fetch(assign,{role_id:role.id,user_id:person.id,warehouse_scope:[site]});
  assert.equal((await review.fetch(decision,approve,"POST",409)).error.code,"ROLE_REVISION_STALE");
  await review.fetch(decision,{...approve,impact_hash:(await review.fetch(base+"/impact")).impact_hash});
  const current=await (await empty.login()).fetch(me);
  assert(current.permissions.includes("warehouse.move"));
  assert.deepEqual(current.allowed_warehouse_ids,[site]);
});

test("T78-3 `86.4: real support ownership, pending shift acceptance, cancellation, re-open and immutable authors", async () => {
  const {client:admin} = await createSuperAdmin("offboard-team");
  const site = randomUUID(), other = randomUUID();
  await pool.query(
    `insert into warehouses(id,warehouse_code,name_zh,name_en,status,allow_fulfillment,allow_dispatch)
     values ($1,'W78-ONE','一仓','First','active',true,true),($2,'W78-TWO','二仓','Second','active',true,true)`,
    [site,other]);
  async function employee(roles:string[], warehouseId:string) {
    const id = randomUUID(), email="staff-"+id+"@qcw.test";
    await transaction(async db=>{
      await db.query("insert into users(id,display_name,locale) values($1,$2,'zh-CN')",[id,"Employee "+id.slice(0,6)]);
      const row = await db.query(
        `insert into user_emails(user_id,original_email,normalized_email,verified_at,is_primary,login_enabled)
           values($1,$2::text,($2::text)::citext,now(),true,true) returning id`,[id,email]);
      await addEmailOtpIdentity(db,id,row.rows[0].id);
      for(const role of roles) await db.query("insert into staff_roles(user_id,role) values($1,$2)",[id,role]);
      await db.query(
        `insert into staff_profiles(user_id,employee_no,work_email,employment_status,account_security_status,allowed_warehouse_ids)
          values($1,$2,$3,'active','active',$4::text[])`,[id,"W78-"+id.slice(0,10),email,[warehouseId]]);
    });
    const client = new Client();
    await client.loginOtp(email);
    return {client,id};
  }
  const leaving = await employee(["receiver","support"],site);
  const shift = await employee(["receiver"],site);
  const support = await employee(["support"],site);
  const wrong = await employee(["receiver","support"],other);
  const customer = new Client();
  await customer.loginOtp("customer@qcw.test");
  const path = "/staff/admin/employees/"+leaving.id, exit=path+"/offboard";
  const employeeState = () => admin.fetch(path);
  const reason="Private departure reason W78";
  const casePath = (id:string)=>"/staff/support/tickets/"+id;
  const events = (id:string)=>"/staff/tickets/"+id+"/events";
  const makeCase = async (mode:"waiting_customer"|"waiting_internal"|"resolved")=>{
    const t = await customer.fetch("/me/support/cases",{
      subject:"Packaging inquiry "+mode,message:"Private question W78 "+mode,taxonomy_code:"presales",
    },"POST",201);
    const taken = await leaving.client.fetch(events(t.id),{kind:"claim",revision:t.revision});
    const linked = await leaving.client.fetch(casePath(t.id)+"/metadata",{warehouse_id:site,revision:taken.revision},"PATCH");
    const updated = await leaving.client.fetch(events(t.id),{
      kind:mode==="resolved"?"resolve":"reply",revision:linked.revision,body:"Handling original request",
      ...(mode==="waiting_customer"?{reply_by:new Date(Date.now()+86400000).toISOString()}:{}),
    });
    assert.equal(updated.state,mode);
    return {entity_type:"tickets",entity_id:t.id,revision:updated.revision,to_user_id:support.id};
  };
  const c1=await makeCase("waiting_customer"), c2=await makeCase("waiting_internal");
  const old=await makeCase("resolved"), oldStaff=await makeCase("resolved");
  const initial = await employeeState();
  assert.deepEqual(initial.open_tickets.map((k:{state:string})=>k.state).sort(),["waiting_customer","waiting_internal"]);
  assert(!JSON.stringify(initial).includes("Private question W78"));
  assert(!JSON.stringify(initial).includes("Handling original request"));
  await support.client.fetch(path,undefined,"GET",403);
  await support.client.fetch(exit,{reason},"POST",403);
  const doNotSkip = await admin.fetch(exit,{reason,handover_items:[c1]},"POST",409);
  assert.equal(doNotSkip.error.code,"HANDOVER_CHANGED");
  await admin.fetch(exit,{reason,handover_items:[c1,c1]},"POST",409);
  const denied=await admin.fetch(exit,{reason,handover_items:[c1,{...c2,to_user_id:wrong.id}]},"POST",403);
  assert.equal(denied.error.code,"WAREHOUSE_SCOPE_DENIED");
  assert.equal((await employeeState()).handovers.length,0);
  const originals = () => pool.query(
    `select t.id,t.org_id,t.order_id,t.state,t.details,t.next_action_at,e.actor_id,e.kind,e.body,e.visibility
       from tickets t join ticket_events e on e.ticket_id=t.id
       where t.id=any($1::uuid[]) order by t.id,e.id`,[[c1.entity_id,c2.entity_id]]);
  const before = (await originals()).rows;
  const stations = "/staff/dispatch/work-items";
  const work = (await admin.fetch(stations,{
    warehouse_id:site,task_domain:"receiving",source_entity_id:"W78-INCOMING",required_role:"receiver",
  },"POST",201)).work_item;
  await admin.fetch(stations+"/"+work.id+"/assign",{assignee_id:leaving.id,reason:"Assign inbound preparation"});
  const plan = async () => ({
    reason,handover_items:[c1,c2,...(await employeeState()).open_work.map((w:{id:string;execution_generation:number})=>({
      entity_type:"dispatch_work_item",entity_id:w.id,expected_generation:w.execution_generation,to_user_id:shift.id,
    }))],
  });
  const request = await plan(), bad=await plan();
  bad.handover_items[2].to_user_id=wrong.id;
  assert.equal((await admin.fetch(exit,bad,"POST",403)).error.code,"WAREHOUSE_SCOPE_FORBIDDEN");
  assert.equal((await employeeState()).open_tickets.length,2);
  assert.equal((await employeeState()).handovers.length,0);
  const key=randomUUID();
  const staged=await admin.fetch(exit,request,"POST",200,key);
  assert.equal(staged.employment_status,"active");
  assert.equal(staged.departure_status,"handover_pending");
  assert.equal(staged.pending_acceptance,1);
  assert.equal(staged.cases_transferred,2);
  assert.deepEqual(await admin.fetch(exit,request,"POST",200,key),staged);
  const pending=await employeeState();
  assert.equal(pending.handovers.length,3);
  assert.equal(pending.open_tickets.length,0);
  assert.equal(pending.open_work[0].dispatch_status,"handover_pending");
  const first=pending.open_work[0].handover_id;
  assert.ok(first);
  assert.equal(pending.handovers.find((h:{entity_id:string})=>h.entity_id===first).status,"pending_acceptance");
  assert.equal(pending.profile.user_status,"active");
  await leaving.client.fetch("/staff/me/effective-permissions");
  assert.equal((await admin.fetch(exit,{reason},"POST",409)).error.code,"HANDOVER_PENDING");
  const recipient="/staff/admin/employees/"+shift.id;
  assert.equal((await admin.fetch(recipient)).open_work[0].incoming,true);
  assert.equal((await admin.fetch(recipient+"/offboard",{reason},"POST",409)).error.code,"HANDOVER_PENDING");
  const queue = await support.client.fetch("/staff/support/queue?tab=mine");
  for (const item of [c1,c2]) {
    assert(queue.rows.some((r:{id:string})=>r.id===item.entity_id));
    const detail = await support.client.fetch(casePath(item.entity_id));
    assert.equal(detail.assignee_id,support.id);
    assert.equal(detail.revision,item.revision+1);
    assert(!JSON.stringify(detail).includes(reason));
    const customerDetail = await customer.fetch("/cases/"+item.entity_id);
    assert(!JSON.stringify(customerDetail).includes(reason));
    assert(!JSON.stringify(customerDetail).includes(support.id));
    assert.equal((await pool.query(
      `select count(*)::int n from ticket_lifecycle_history where ticket_id=$1 and from_assignee_id=$2
        and to_assignee_id=$3 and event_type='batch_assigned'`,[item.entity_id,leaving.id,support.id])).rows[0].n,1);
  }
  assert.deepEqual((await originals()).rows,before);

  // The same pair can have a cancelled and an accepted handover for one task.
  const ho="/staff/dispatch/handovers/";
  await leaving.client.fetch(ho+first+"/accept",{},"POST",403);
  await shift.client.fetch(ho+first+"/cancel",{reason:"Restart shift verification"});
  await admin.fetch(exit,{reason},"POST",409);
  const afterCancel=await employeeState();
  assert.equal(afterCancel.handovers.find((h:{entity_id:string})=>h.entity_id===first).status,"cancelled");
  const next=await plan();
  await admin.fetch(exit,{reason,handover_items:next.handover_items.slice(2)});
  const second=(await employeeState()).open_work[0].handover_id;
  assert.notEqual(first,second);
  await shift.client.fetch(ho+first+"/accept",{},"POST",409);
  await shift.client.fetch(ho+second+"/accept",{scanned_codes:[]});
  assert.equal((await employeeState()).open_work.length,0);
  assert.equal((await admin.fetch(recipient)).open_work[0].id,work.id);
  const afterAccept = (await employeeState()).handovers;
  assert.equal(afterAccept.find((h:{entity_id:string})=>h.entity_id===first).status,"cancelled");
  assert.equal(afterAccept.find((h:{entity_id:string})=>h.entity_id===second).status,"accepted");
  assert.equal((await admin.fetch(exit,{reason})).employment_status,"offboarded");
  await leaving.client.fetch("/staff/me/effective-permissions",undefined,"GET",401);
  assert.equal((await employeeState()).profile.employment_status,"offboarded");
  assert.equal((await pool.query("select count(*)::int n from staff_handovers where from_user_id=$1 and status='pending'",[leaving.id])).rows[0].n,0);

  // Resolved history remains unchanged until a genuine re-open. An archived
  // owner is not a valid route for a new customer reply or staff follow-up.
  assert.equal((await admin.fetch(casePath(old.entity_id))).assignee_id,leaving.id);
  await customer.fetch("/cases/"+old.entity_id+"/confirm-or-reopen",{action:"reopen",reason:"Follow up",revision:old.revision});
  await support.client.fetch(casePath(oldStaff.entity_id)+"/reopen",{reason:"New question"});
  for (const oldCase of [old,oldStaff]) {
    const reopened=await admin.fetch(casePath(oldCase.entity_id));
    assert.equal(reopened.assignee_id,null);
    assert.equal(reopened.state,"waiting_internal");
    await admin.fetch(events(oldCase.entity_id),{kind:"assign",revision:reopened.revision,assignee_id:leaving.id},"POST",422);
  }
  await admin.fetch("/staff/support/tickets/batch-assign",{ticket_ids:[old.entity_id],assignee_id:leaving.id},"POST",422);
  await admin.fetch("/staff/support/tickets",{
    subject:"Follow-up",body:"Private question",contact_email:"customer-w78@qcw.test",assignee_id:leaving.id,
  },"POST",422);
});

test("T78-4: legacy profile-less employee with revoked roles retains case duties, not a customer",async()=>{
  const {client:admin,userId:owner}=await createSuperAdmin("legacy-owner");
  const id=randomUUID(), path="/staff/admin/employees/"+id;
  await pool.query("insert into users(id,display_name) values ($1,'Legacy support')",[id]);
  await pool.query("insert into staff_roles(user_id,role) values ($1,'support')",[id]);
  const ticket=await admin.fetch("/staff/support/tickets",{
    contact_email:"legacy-w78@qcw.test",subject:"Case to hand over",body:"Check my delivery",assignee_id:id,
  },"POST",201);
  await admin.fetch("/staff/users/"+id+"/roles",{roles:[],reason:"Access ended before transfer"});
  assert.equal((await pool.query("select 1 from sessions where user_id=$1",[id])).rowCount,0);
  assert.equal((await pool.query("select 1 from staff_profiles where user_id=$1",[id])).rowCount,0);
  const state=await admin.fetch(path);
  assert.deepEqual(state.profile.roles,[]);
  assert.deepEqual(state.open_tickets.map((t:{id:string})=>t.id),[ticket.id]);
  const directory=await admin.fetch("/staff/admin/employees");
  const customer=(await pool.query("select user_id from user_emails where normalized_email='customer@qcw.test'")).rows[0].user_id;
  const visible=(id:string)=>directory.employees.some((e:{user_id:string})=>e.user_id===id);
  assert(visible(id));
  assert(!visible(customer));
  const reason="Complete legacy staff transfer";
  await admin.fetch("/staff/admin/employees/"+customer+"/offboard",{reason},"POST",422);
  assert.equal((await admin.fetch(path+"/offboard",{reason},"POST",409)).error.code,"HANDOVER_CHANGED");
  const archived=await admin.fetch(path+"/offboard",{reason,handover_items:[{
    entity_type:"tickets",entity_id:ticket.id,revision:state.open_tickets[0].revision,to_user_id:owner,
  }]});
  assert.equal(archived.cases_transferred,1);
  assert.equal((await admin.fetch("/staff/support/tickets/"+ticket.id)).assignee_id,owner);
  assert.equal((await admin.fetch(path)).profile.employment_status,"offboarded");
  assert.equal((await admin.fetch(path+"/offboard",{reason},"POST",409)).error.code,"ALREADY_OFFBOARDED");
});

test("T78-5: real direct inspection start blocks departure until dispatch registration and physical acceptance",async()=>{
  const {client:admin,userId:owner}=await createSuperAdmin("direct-owner");
  const departing=new Client(), delegate=new Client();
  await departing.loginOtp("inspector@qcw.test");
  const id=(await departing.fetch("/me")).actor.id;
  const successor=randomUUID(), email="direct-"+successor+"@qcw.test";
  const site=randomUUID(), loc=randomUUID(), order=randomUUID(), line=randomUUID(), pkg=randomUUID();
  const task=randomUUID(), history=randomUUID(), code="S78001";
  // Synthetic paid legacy scope with one unclaimed unit and one already submitted.
  // No simulated assignment, transfer, acceptance or departure on the live unit.
  await transaction(async db=>{
    await db.query("insert into users(id,display_name) values ($1,'Replacement inspector')",[successor]);
    const identity=await db.query(`insert into user_emails(user_id,original_email,normalized_email,verified_at,is_primary,login_enabled)
      values ($1,$2::text,($2::text)::citext,now(),true,true) returning id`,[successor,email]);
    await addEmailOtpIdentity(db,successor,identity.rows[0].id);
    await db.query("insert into staff_roles(user_id,role) values ($1,'inspector')",[successor]);
    const {org_id:org,user_id:customer}=(await db.query(`select m.org_id,m.user_id from memberships m
      join user_emails e on e.user_id=m.user_id where e.normalized_email='customer@qcw.test'`)).rows[0];
    await db.query(`insert into warehouses(id,warehouse_code,name_zh,name_en,status,allow_fulfillment,allow_dispatch)
      values ($1,'WH78-QC','质检仓','QC','active',true,true)`,[site]);
    await db.query("insert into storage_locations(id,code,zone,warehouse_id) values ($1,'W78-QC','inspecting',$2)",[loc,site]);
    await db.query(`insert into orders(id,public_no,org_id,created_by,state,paid_at,price_cents,submission_snapshot)
      values ($1,'QW78DIRECT',$2,$3,'inspecting',now(),5800,'{"lines":[]}')`,[order,org,customer]);
    const tpl=(await db.query(`insert into order_lines(id,org_id,order_id,offer_id,category_id,template_version_id,quantity,options,attributes)
      select $1,$2,$3,ot.offer_id,ot.category_id,tv.id,2,'{}','{}' from offer_templates ot
      join template_versions tv on tv.id=ot.template_version_id join service_types st on st.id=ot.service_type_id
      where st.code='inspection' and tv.state='PUBLISHED' and tv.template_key='apparel-inspection' limit 1 returning template_version_id`,
      [line,org,order])).rows[0].template_version_id;
    await db.query(`insert into packages(id,code,org_id,warehouse_id,location_id,received_by,received_at,state,outer_condition,unpack_status)
      values ($1,'P78DIRECT',$2,$3,$4,$5,now(),'stored','intact','contents_mapped')`,[pkg,org,site,loc,owner]);
    for(const [i,taskId] of [task,history].entries()) {
      const expected=randomUUID(), item=randomUUID(), assignment=randomUUID();
      await db.query("insert into expected_items(id,order_line_id,position,declared_fields) values ($1,$2,$3,'{}')",[expected,line,i+1]);
      await db.query(`insert into warehouse_items(id,code,org_id,package_id,location_id,intake_batch_id,identity_state,condition_state,
        custody_state,received_at,item_kind,label_readback_required,label_readback_verified_at)
        values ($1,$2,$3,$4,$5,gen_random_uuid(),'identified','good','stored',now(),'physical_unit',true,now())`,
        [item,i?"S78002":code,org,pkg,loc]);
      await db.query(`insert into order_line_item_links(id,org_id,order_line_id,expected_item_id,item_id,linked_at)
        values ($1,$2,$3,$4,$5,now())`,[assignment,org,line,expected,item]);
      await db.query(`insert into inspection_tasks(id,order_line_id,assignment_id,template_version_id,state,assignee_id)
        values ($1,$2,$3,$4,$5,$6)`,[taskId,line,assignment,tpl,i?"SUBMITTED":"READY",i?id:null]);
      if (!i) await db.query("update inspection_tasks set priority=42 where id=$1",[taskId]);
    }
    await db.query(`insert into inspection_results(task_id,item_key,component,attempt,status,typed_value,unit,method,is_final,recorded_by)
      values ($1,'width','main',1,'RECORDED','48.3'::jsonb,'cm','Measure laid flat without stretching',true,$2)`,[history,id]);
  });
  await delegate.loginOtp(email);
  const path="/staff/admin/employees/"+id, exit=path+"/offboard", reason="Inspector leaving the warehouse";
  assert.deepEqual((await admin.fetch(path)).unlinked_inspections,[]);
  const started=await departing.fetch("/staff/inspection-tasks/"+task+"/start",{revision:1});
  assert.equal(started.state,"IN_PROGRESS");
  const active=await admin.fetch(path);
  assert.equal(active.open_work.length,0);
  assert.deepEqual(active.unlinked_inspections,[{id:task,state:"IN_PROGRESS",warehouse_id:site,
    name_zh:"质检仓",name_en:"QC",warehouse_code:"WH78-QC",priority:42,required_skill_code:null,can_register:true}]);
  assert.equal((await admin.fetch(exit,{reason},"POST",409)).error.code,"INSPECTION_HANDOVER_REQUIRED");
  // Legacy and already occupied links are visible as an actual conflict,
  // not as an invitation to create another work item.
  const occupied=(await pool.query(`insert into dispatch_work_items(warehouse_id,task_domain,source_entity_id,inspection_task_id,required_role)
       values ($1,'qa_review',$2,$3,'reviewer') returning id`,[site,`qa-legacy:${task}`,task])).rows[0].id;
  const conflict=(await admin.fetch(path)).unlinked_inspections[0];
  assert.equal(conflict.id,task);
  assert.equal(conflict.can_register,false);
  const duplicate=await admin.fetch("/staff/dispatch/work-items",{
    warehouse_id:site,task_domain:"inspection",source_entity_id:task,inspection_task_id:task,required_role:"inspector",
  },"POST",409);
  assert.equal(duplicate.error.code,"WORK_ITEM_ALREADY_EXISTS");
  await pool.query("delete from dispatch_work_items where id=$1",[occupied]);
  await departing.fetch("/staff/me/effective-permissions");
  await admin.fetch("/staff/users/"+id+"/roles",{roles:[],reason:"Access removed with ongoing work"});
  assert.equal((await admin.fetch(exit,{reason,handover_items:[{
    entity_type:"inspection_task",entity_id:task,to_user_id:successor,
  }]},"POST",409)).error.code,"INSPECTION_HANDOVER_REQUIRED");
  const source=active.unlinked_inspections[0];
  const wi=(await admin.fetch("/staff/dispatch/work-items",{
    warehouse_id:source.warehouse_id,task_domain:"inspection",source_entity_id:source.id,inspection_task_id:source.id,
    required_role:"inspector",priority:source.priority,
  },"POST",201)).work_item;
  assert.equal(wi.current_assignee_id,id);
  assert.equal(wi.priority,42);
  const bound=await admin.fetch(path);
  assert.deepEqual(bound.unlinked_inspections,[]);
  assert.deepEqual(bound.open_work.map((w:{id:string})=>w.id),[wi.id]);
  const staged=await admin.fetch(exit,{reason,handover_items:[{
    entity_type:"dispatch_work_item",entity_id:wi.id,to_user_id:successor,expected_generation:wi.execution_generation,
  }]});
  assert.equal(staged.departure_status,"handover_pending");
  assert.equal((await admin.fetch(exit,{reason},"POST",409)).error.code,"HANDOVER_PENDING");
  const offer=(await admin.fetch(path)).open_work[0].handover_id;
  const accept="/staff/dispatch/handovers/"+offer+"/accept";
  assert.equal((await delegate.fetch(accept,{scanned_codes:[]},"POST",409)).error.code,"HANDOVER_SCAN_MISMATCH");
  await delegate.fetch(accept,{scanned_codes:[code]});
  assert.equal((await admin.fetch(exit,{reason})).employment_status,"offboarded");
  const rows=(await pool.query("select id,assignee_id,state from inspection_tasks where id=any($1::uuid[])",[[task,history]])).rows;
  assert.deepEqual(rows.find(r=>r.id===task),{id:task,assignee_id:successor,state:"IN_PROGRESS"});
  assert.deepEqual(rows.find(r=>r.id===history),{id:history,assignee_id:id,state:"SUBMITTED"});

  // This submitted unit was created before the departure. A later QA return
  // must not create an executable assignment for that departed operator.
  const reviewer=new Client();
  await reviewer.loginOtp("reviewer@qcw.test");
  const sharp=(await import("sharp")).default;
  const taskUrl=(taskId:string)=>"/staff/inspection-tasks/"+taskId;
  const shot=async()=>{
    const photo=new FormData();
    const bytes=await sharp({ create:{width:100,height:80,channels:3,background:"#11736d"} }).png().toBuffer();
    photo.set("photo",new Blob([new Uint8Array(bytes)],{type:"image/png"}),"test.png");
    photo.set("kind","shot");
    return (await delegate.fetch("/staff/media",photo,"POST",201)).id;
  };
  const inspect=async(taskId:string,attempt:number)=>{
    const url=taskUrl(taskId);
    const current=await delegate.fetch(url);
    assert.equal(current.can_resume,true);
    const results=[];
    for(const key of ["appearance","width"]) {
      const check=current.content.checks.find((c:{key:string})=>c.key===key);
      results.push({item_key:key,component:current.components[0].id,attempt:key==="width"?attempt:1,
        status:"RECORDED",method:check.method,typed_value:key==="width"?48.5:true,
        ...(check.unit?{unit:check.unit}:{}),is_final:true,evidence_ids:[await shot()]});
    }
    if (attempt===2) {
      const overwrite=await delegate.fetch(url+"/results",{revision:current.revision,results:[{...results[1],attempt:1}]},"PUT",409);
      assert.equal(overwrite.error.code,"HISTORICAL_AUTHOR_IMMUTABLE");
    }
    const saved=await delegate.fetch(url+"/results",{revision:current.revision,results},"PUT");
    await delegate.fetch(url+"/submit",{revision:saved.revision});
  };
  const submit=async()=>delegate.fetch("/staff/orders/"+order+"/report/submit",{
    revision:(await pool.query("select revision from orders where id=$1",[order])).rows[0].revision,task_ids:[task,history],
  });
  await inspect(task,1);
  const firstReport=await submit();
  const reject="/staff/reports/"+firstReport.id+"/reject";
  const feedback={revision:1,reason:"Repeat the flat width check."};
  // A lifecycle writer holding staff→work must cause an explicit retry, not
  // wait in the opposite order or leave a half-returned report.
  await transaction(async db=>{
    await db.query("select pg_advisory_xact_lock(hashtextextended($1,0))",["staff-execution:"+id]);
    assert.equal((await reviewer.fetch(reject,feedback,"POST",409)).error.code,"HANDOVER_CHANGED");
  });
  assert.equal((await pool.query("select state from report_versions where id=$1",[firstReport.id])).rows[0].state,"submitted");
  const key=randomUUID();
  const returned=await reviewer.fetch(reject,feedback,"POST",200,key);
  assert.deepEqual(await reviewer.fetch(reject,feedback,"POST",200,key),returned);
  const normal=await delegate.fetch(taskUrl(task));
  assert(normal.can_resume && normal.assignee_id===successor && !normal.paused);
  const held=await delegate.fetch(taskUrl(history));
  assert.equal(held.state,"IN_PROGRESS");
  assert.equal(held.assignee_id,id);
  assert(held.paused && !held.can_resume && !held.can_claim);
  assert.match(held.pause_reason,/复核退回/);
  assert.equal((await delegate.fetch(taskUrl(history)+"/submit",{revision:held.revision},"POST",409)).error.code,"TASK_PAUSED");
  const unlinked=(await admin.fetch(path)).unlinked_inspections;
  assert.deepEqual(unlinked.map((r:{id:string})=>r.id),[history]);
  const old=unlinked[0];
  assert.equal(old.warehouse_id,site);
  assert.equal(old.qa_return_handover_required,true);
  const registration={warehouse_id:old.warehouse_id,task_domain:"inspection",source_entity_id:old.id,
    inspection_task_id:old.id,required_role:"inspector",priority:old.priority,required_skill_code:old.required_skill_code};
  await admin.fetch("/staff/dispatch/work-items",{...registration,required_role:"receiver"},"POST",409);
  const recovered=(await admin.fetch("/staff/dispatch/work-items",registration,"POST",201)).work_item;
  assert.equal(recovered.current_assignee_id,id);
  assert.equal(recovered.dispatch_status,"paused");
  const archivedWork=(await admin.fetch(path)).open_work.find((w:{id:string})=>w.id===recovered.id);
  assert.equal(archivedWork.qa_return_handover_required,true);
  const shiftDetail=(await admin.fetch(`/staff/dispatch/shift-handover?warehouse_id=${site}&work_item_id=${recovered.id}`)).detail;
  assert.equal(shiftDetail.qa_return_handover_required,true);
  const work="/staff/dispatch/work-items/"+recovered.id;
  for (const [suffix,body] of [["/assign",{assignee_id:successor}],["/resume",{}],["/leases",{}]] as const) {
    assert.equal((await admin.fetch(work+suffix,body,"POST",409)).error.code,"QA_RETURN_HANDOVER_REQUIRED");
  }
  const offerAgain=async(generation:number)=>{
    const request={handover_type:"qa_return_reassign",to_user_id:successor,expected_generation:generation,
      reason:"Check item S78002 and repeat the measurement."};
    await admin.fetch(work+"/handovers",{...request,handover_type:"emergency_takeover"},"POST",409);
    const offered=await admin.fetch(work+"/handovers",request,"POST",201);
    return "/staff/dispatch/handovers/"+offered.handover.id;
  };
  const firstOffer=await offerAgain(recovered.execution_generation);
  await admin.fetch(firstOffer+"/accept",{scanned_codes:["S78002"]},"POST",403);
  assert.equal((await delegate.fetch(firstOffer+"/accept",{scanned_codes:[code]},"POST",409)).error.code,"HANDOVER_SCAN_MISMATCH");
  const cancelled=(await delegate.fetch(firstOffer+"/cancel",{reason:"Recheck the sample at its original location."})).work_item;
  assert.equal(cancelled.dispatch_status,"paused");
  assert.equal(cancelled.current_assignee_id,id);
  const afterCancel=await delegate.fetch(taskUrl(history));
  assert(afterCancel.paused && !afterCancel.can_resume && afterCancel.assignee_id===id);
  assert.equal(afterCancel.pause_reason,held.pause_reason);
  const nextOffer=await offerAgain(cancelled.execution_generation);
  await delegate.fetch(nextOffer+"/accept",{scanned_codes:["S78002"]});
  const lease=await delegate.fetch(work+"/leases",{},"POST",201);
  await inspect(history,2);
  const attempts=(await pool.query(
    "select typed_value,recorded_by from inspection_results where task_id=$1 and item_key='width' order by attempt",[history])).rows;
  assert.deepEqual(attempts,[{typed_value:48.3,recorded_by:id},{typed_value:48.5,recorded_by:successor}]);
  await delegate.fetch(taskUrl(task)+"/submit",{revision:normal.revision});
  const secondReport=await submit();
  assert.equal(secondReport.version,2);

  // Now both units have linked dispatch. Revocation of the inspector role
  // between submission and QA must stop both, including the active device lease.
  await admin.fetch("/staff/users/"+successor+"/roles",{roles:[],reason:"Inspection assignment revoked after submission"});
  await reviewer.fetch("/staff/reports/"+secondReport.id+"/reject",feedback);
  const matched=(await pool.query(
    `select t.assignee_id,t.paused_at,t.pause_reason,d.current_assignee_id,d.dispatch_status,
            t.execution_generation=d.execution_generation same_generation
     from inspection_tasks t join dispatch_work_items d on d.inspection_task_id=t.id
     where t.id=any($1::uuid[])`,[[history,task]])).rows;
  assert.equal(matched.length,2);
  assert(matched.every(r=>r.assignee_id===successor && r.current_assignee_id===successor && r.dispatch_status==="paused" &&
    r.paused_at && r.pause_reason===held.pause_reason && r.same_generation));
  assert.equal((await pool.query("select status from task_execution_leases where id=$1",[lease.lease.id])).rows[0].status,"paused");
  await admin.fetch(work+"/assign",{assignee_id:successor},"POST",409);
});

test("T78-6: invited staff can use a recovery code once with password, never after disable or departure",async()=>{
  const {hash}=await import("../packages/core/common");
  const legacy=await createSuperAdmin("recovery-fixture");
  const admin=legacy.client, enrollee=new Client();
  const email="staff-code-"+randomUUID()+"@qcw.test", password="W78-Recovery-"+randomUUID();
  const employee=await admin.fetch("/staff/admin/employees",{
    display_name:"Recovery employee",work_email:email,roles:["inspector"],
  },"POST",201);
  const token=employee.activation_token;
  const setup=await enrollee.fetch("/staff/invitations/start-mfa",{token});
  const activation=await enrollee.fetch("/staff/invitations/accept",{
    token,password,totp_code:generateTotp(setup.totp_secret_hex,-30),
  });
  const codes:string[]=activation.recovery_codes_once;
  assert.equal(codes.length,8);
  const uid=employee.user_id;
  const hashes=async()=>(await pool.query<{recovery_code_hashes:string[]}>(
    "select recovery_code_hashes from staff_profiles where user_id=$1",[uid])).rows[0].recovery_code_hashes;
  const initial=await hashes();
  assert.equal(initial.length,8);
  assert(codes.every(c=>initial.includes(hash(c))&&!initial.includes(c)));
  // Use independent HTTP requests, never share a cookie jar between the contenders.
  async function login(fields:Record<string,string>) {
    const url="/staff/auth/login";
    const res=await handle(new Request(origin+"/api/v1"+url,{
      method:"POST",headers:{origin,"content-type":"application/json"},body:JSON.stringify({email,password,...fields}),
    }),url);
    const result=await res.json();
    const cookie=res.headers.getSetCookie().find(s=>s.startsWith("session="))?.split(";")[0];
    if(res.status!==200) assert(!cookie);
    assert(!codes.some(c=>JSON.stringify(result).toUpperCase().includes(c)));
    return {status:res.status,result,cookie};
  }
  async function checkSession(cookie:string|undefined,expected:number){
    assert(cookie);
    const path="/staff/me/effective-permissions";
    const response=await handle(new Request(origin+"/api/v1"+path,{headers:{cookie}}),path);
    assert.equal(response.status,expected);
    if(expected===200) assert((await response.json()).permissions.includes("qc.execute"));
  }
  const code={recovery_code:codes[0]};
  const wrong=await login({...code,password:password+"-incorrect"});
  assert.equal(wrong.status,401);
  assert.equal(wrong.result.error.code,"LOGIN_FAILED");
  const denied=async(fields:Record<string,string>)=>{
    const r=await login(fields);
    assert.equal(r.status,401);
    assert.deepEqual(r.result,wrong.result);
  };
  await denied({email:"unknown-"+randomUUID()+"@qcw.test",...code});
  await denied({email:legacy.email,password:legacy.password,...code});
  let invalid="000000000000";
  while(codes.includes(invalid)) invalid=randomBytes(6).toString("hex").toUpperCase();
  await denied({recovery_code:invalid});
  assert.equal((await login({})).status,422);
  assert.equal((await login({...code,otp:generateTotp(setup.totp_secret_hex)})).status,422);
  assert.deepEqual(await hashes(),initial);
  const attempts=await Promise.all([login(code),login({email:email.toUpperCase(),recovery_code:codes[0].toLowerCase()})]);
  assert.deepEqual(attempts.map(a=>a.status).sort(),[200,401]);
  assert.deepEqual(attempts.find(a=>a.status===401)?.result,wrong.result);
  const winner=attempts.find(a=>a.status===200)!;
  assert.deepEqual(winner.result,{state:"signed_in",kind:"staff"});
  await checkSession(winner.cookie,200);
  await denied(code);
  assert.deepEqual(await hashes(),initial.filter(h=>h!==hash(codes[0])));
  assert.equal((await pool.query(`select 1 from sessions where user_id=$1 and kind='staff'
    and mfa_at is not null and revoked_at is null`,[uid])).rowCount,1);
  const totp=await login({otp:generateTotp(setup.totp_secret_hex)});
  assert.equal(totp.status,200);
  await checkSession(totp.cookie,200);
  const status=(status:"disabled"|"active")=>admin.fetch("/staff/users/"+uid+"/status",{
    status,reason:"Isolated access revocation and reactivation",
  });
  // Either legal linearization must invalidate *every* original session.
  const [concurrent]=await Promise.all([login({recovery_code:codes[1]}),status("disabled")]);
  assert([200,401].includes(concurrent.status));
  if(concurrent.status===401) assert.deepEqual(concurrent.result,wrong.result);
  const used=1+Number(concurrent.status===200);
  assert.deepEqual(await hashes(),initial.slice(used));
  await denied({recovery_code:codes[2]});
  assert.deepEqual(await hashes(),initial.slice(used));
  await status("active");
  for(const prior of [winner,totp,concurrent]) if(prior.status===200) await checkSession(prior.cookie,401);
  const restored=await login({recovery_code:codes[2]});
  assert.equal(restored.status,200);
  await checkSession(restored.cookie,200);
  const path="/staff/admin/employees/"+uid;
  await admin.fetch(path+"/offboard",{reason:"Archive recovery fixture"});
  await checkSession(restored.cookie,401);
  await denied({recovery_code:codes[3]});
  assert.deepEqual(await hashes(),[]);
  for(const sql of [
    "select 1 from account_security_events where user_id=$1 and kind='staff_recovery_code_used' and outcome='succeeded'",
    "select 1 from audit_events where entity_id=$1 and actor_id=$1 and action='staff_recovery_code_used'",
  ]) assert.equal((await pool.query(sql,[uid])).rowCount,used+1);
  const traces=await pool.query(`select to_jsonb(a)::text as record from audit_events a where a.entity_id=$1 or a.actor_id=$1
    union all select to_jsonb(e)::text from account_security_events e where e.user_id=$1
    union all select to_jsonb(s)::text from sessions s where s.user_id=$1
    union all select to_jsonb(n)::text from notifications n where n.user_id=$1
    union all select to_jsonb(k)::text from idempotency_keys k`,[uid]);
  const retained=JSON.stringify([traces.rows,await admin.fetch(path)]).toUpperCase();
  for(const value of [...codes,...initial,password,setup.totp_secret_hex]) assert(!retained.includes(value.toUpperCase()));
  // Deterministically model the same 15-minute denial window with synthetic
  // history; neither second-factor route may obtain another attempt.
  const limited="throttle-"+randomUUID()+"@qcw.test";
  await pool.query(`insert into account_security_events(kind,outcome,request_id)
    select $1,'denied',gen_random_uuid() from generate_series(1,8)`,[hash("staff:"+limited)]);
  assert.equal((await login({email:limited,...code})).status,429);
  assert.equal((await login({email:limited,otp:"000000"})).status,429);
});

test("T78-7: employee password rotation requires both current credentials and atomically revokes personal control",async()=>{
  const {hash}=await import("../packages/core/common");
  const {client:admin,userId:owner}=await createSuperAdmin("rotate-owner");
  const email="rotate-"+randomUUID()+"@qcw.test", password="Before-78!"+randomUUID(), next="After-78!"+randomUUID();
  const invited=await admin.fetch("/staff/admin/employees",{
    display_name:"Rotation inspector",work_email:email,roles:["inspector","receiver"],
  },"POST",201);
  const id=invited.user_id, token=invited.activation_token;
  const first=new Client(),second=new Client();
  const setup=await first.fetch("/staff/invitations/start-mfa",{token});
  const enrolled=generateTotp(setup.totp_secret_hex,-30);
  const {recovery_codes_once:codes}=await first.fetch("/staff/invitations/accept",{token,password,totp_code:enrolled});
  const login="/staff/auth/login",me="/staff/me/effective-permissions";
  for(const [index,client] of [first,second].entries()) {
    await client.fetch(login,{email,password,recovery_code:codes[index]});
    assert((await client.fetch(me)).permissions.includes("qc.execute"));
  }
  // Only equipment and the site are synthetic setup. The staff account,
  // task, pairing, lease, mobile session and queued original use real APIs.
  const site=randomUUID(),station=randomUUID(),device=randomUUID();
  await pool.query(`insert into warehouses(id,warehouse_code,name_zh,name_en,status,allow_fulfillment,allow_dispatch)
    values ($1,'WH78-ROT','改密仓','Rotation site','active',true,true)`,[site]);
  await pool.query(`insert into workstations(id,warehouse_id,station_code,station_type,name_zh,name_en,required_device_roles,status)
    values ($1,$2,'W78-ROT-B','B_inspection_shoot','检查台','Inspection',array['camera'],'active')`,[station,site]);
  await pool.query(`insert into warehouse_devices(id,device_code,warehouse_id,workstation_id,device_role,ownership_type,
    hardware_fingerprint_hash,approval_status,online_status,registered_by,approved_by,approved_at)
    values ($1,'W78-ROT-CAM',$2,$3,'camera','warehouse_owned',$4,'approved','online',$5,$6,now())`,
    [device,site,station,hash(device),id,owner]);
  const dispatch="/staff/dispatch/work-items";
  const wi=(await admin.fetch(dispatch,{warehouse_id:site,task_domain:"receiving",source_entity_id:"W78-ROT-RECEIPT",
    required_role:"receiver"},"POST",201)).work_item;
  await admin.fetch(dispatch+"/"+wi.id+"/assign",{assignee_id:id,reason:"Controlled staff change fixture"});
  const leasePath=dispatch+"/"+wi.id+"/leases", leaseKey=randomUUID();
  const taskLease=await first.fetch(leasePath,{duration_minutes:60},"POST",201,leaseKey);
  const pairing="/staff/capture/pairing-challenges";
  const challenge=await first.fetch(pairing,{warehouse_id:site,workstation_id:station,camera_role:"A_overhead"},"POST",201);
  await first.fetch(pairing+"/claim",{device_id:device,challenge_token:challenge.qr_payload.token});
  const paired=await first.fetch(pairing+"/"+challenge.challenge.id+"/confirm",{});
  const pending=await first.fetch(pairing,{warehouse_id:site,workstation_id:station,camera_role:"B_detail_macro"},"POST",201);
  const queued=(await first.fetch("/staff/capture/local-queue",{
    session_id:paired.session.id,capture_key:"CAP78-ROT-"+randomUUID(),local_storage_backend:"indexeddb",
    capture_source_kind:"sensor_still_image_capture",file_kind:"photo",mime_type:"image/jpeg",
    file_size_bytes:2048,expected_sha256:hash("synthetic local original"),
  },"POST",201)).item;
  const mobile=(await first.fetch("/staff/mobile/mode-switch",{
    mode:"fixed_capture_station",warehouse_id:site,device_id:device,
  })).session;
  assert.equal(mobile.active_lease_id,paired.control_lease.id);
  const burst=await first.fetch("/staff/capture/console/shutter",{
    session_id:paired.session.id,command_key:"W78-ROT-"+randomUUID(),action_mode:"burst",
    countdown_sec:0,burst_count:3,burst_interval_ms:800,evidence_purpose:"device_test",
  },"POST",201);
  assert.equal(burst.burst_batch.batch_status,"running");
  const snapshot=async()=>(await pool.query(`select u.auth_version,u.password_hash,u.mfa_secret_enc,
      p.recovery_code_hashes,p.mfa_enrolled_at,p.employment_status,
      (select count(*)::int from sessions s where s.user_id=u.id and s.revoked_at is null) active_sessions,
      (select status from mobile_terminal_sessions where id=$2) mobile,
      (select status from device_control_leases where id=$3) device_lease,
      (select status from task_execution_leases where id=$4) task_lease,
      (select session_status from capture_control_sessions where id=$5) control,
      (select status from capture_device_pairings where id=$6) pairing,
      (select status from capture_pairing_challenges where id=$7) challenge,
      (select jsonb_build_array(current_assignee_id,dispatch_status,execution_generation) from dispatch_work_items where id=$8) duty,
      (select to_jsonb(q) from capture_local_upload_queue_items q where q.id=$9) original,
      (select jsonb_build_array(approval_status,auth_generation) from warehouse_devices where id=$10) hardware
      from users u join staff_profiles p on p.user_id=u.id where u.id=$1`,[id,mobile.id,paired.control_lease.id,
      taskLease.lease.id,paired.session.id,paired.pairing.id,pending.challenge.id,wi.id,queued.id,device])).rows[0];
  const before=await snapshot();
  assert.equal(before.active_sessions,2);
  assert.equal(before.original.created_by,id);
  for(const k of ["task_lease","device_lease","mobile","control","pairing"]) assert.equal(before[k],"active");
  const request={current_password:password,new_password:next,totp_code:generateTotp(setup.totp_secret_hex)};
  const noCsrf=await first.changePassword(request,false);
  assert.equal(noCsrf.body.error.code,"CSRF_INVALID");
  const customer=new Client();
  await customer.loginOtp("customer@qcw.test");
  assert.equal((await customer.changePassword(request)).status,403);
  assert.equal((await first.changePassword({...request,user_id:owner})).status,422);
  assert.equal((await first.changePassword({...request,new_password:password})).status,422);
  assert.equal((await first.changePassword({...request,new_password:"short"})).status,422);
  assert.equal((await first.changePassword({current_password:password,new_password:next,recovery_code:codes[2]})).status,422);
  const wrong=await first.changePassword({...request,current_password:password+"-incorrect"});
  assert.equal(wrong.status,403);
  assert.equal(wrong.body.error.code,"STAFF_PASSWORD_VERIFICATION_FAILED");
  const replay=await first.changePassword({...request,totp_code:enrolled});
  assert.deepEqual(replay,wrong);
  assert.deepEqual(await snapshot(),before);
  const pendingControl=await Promise.all([
    first.pendingControl(leasePath,{duration_minutes:60},leaseKey), // already cached
    second.pendingControl(leasePath,{duration_minutes:60}),
    first.pendingControl("/staff/devices/"+device+"/leases",{duration_minutes:60}),
    second.pendingControl(pairing,{warehouse_id:site,workstation_id:station,camera_role:"C_mobile_handheld"}),
    first.pendingControl("/staff/mobile/mode-switch",{mode:"handheld_mobile",warehouse_id:site}),
  ]);
  const results=await Promise.all([first.changePassword(request),second.changePassword(request)]);
  assert.deepEqual(results.map(r=>r.status).sort(),[200,401]);
  assert.deepEqual(results.find(r=>r.status===200)?.body,{changed:true,sign_in_required:true});
  for(const response of await Promise.all(pendingControl.map(finish=>finish()))) {
    assert.equal(response.status,401);
    assert.equal((await response.json()).error.code,"SIGN_IN_REQUIRED");
  }
  const ended=(await pool.query(`select b.batch_status,c.command_status,
      (select count(*)::int from capture_command_events where command_id=c.id and event_type='cancelled') cancellations
      from capture_burst_batches b join capture_commands c on c.id=b.parent_command_id where b.id=$1`,[burst.burst_batch.id])).rows[0];
  assert.deepEqual(ended,{batch_status:"stopped",command_status:"cancelled",cancellations:1});
  const after=await snapshot();
  assert.equal(after.auth_version,before.auth_version+1);
  assert(after.password_hash!==before.password_hash && after.password_hash!==next);
  for(const k of ["mfa_secret_enc","recovery_code_hashes","mfa_enrolled_at","employment_status","duty","original","hardware"])
    assert.deepEqual(after[k],before[k]);
  assert.equal(after.active_sessions,0);
  for(const k of ["task_lease","device_lease","mobile","control","pairing"]) assert.equal(after[k],"revoked");
  assert.equal(after.challenge,"cancelled");
  for(const old of [first,second]) {
    await old.fetch(me,undefined,"GET",401);
    assert.equal((await old.changePassword(request)).status,401);
  }
  const fresh=new Client(), nextOtp=generateTotp(setup.totp_secret_hex,30);
  await fresh.fetch(login,{email,password,otp:nextOtp},"POST",401);
  await fresh.fetch(login,{email,password:next,otp:request.totp_code},"POST",401);
  await fresh.fetch(login,{email,password:next,otp:nextOtp});
  assert((await fresh.fetch(me)).permissions.includes("qc.execute"));
  await fresh.fetch("/staff/capture/sessions/reconnect",{pairing_id:paired.pairing.id},"POST",403);
  assert.equal(before.duty[1],"in_progress");
  const renewed=await fresh.fetch(leasePath,{duration_minutes:60},"POST",201);
  assert.notEqual(renewed.lease.id,taskLease.lease.id);
  assert.equal(renewed.lease.holder_user_id,id);
  assert.equal(renewed.lease.status,"active");
  assert.equal(renewed.execution_generation,taskLease.execution_generation);
  assert.deepEqual((await snapshot()).duty,before.duty);
  // A stale pairing must not cancel its replacement, even with the same
  // hardware generation. Then race a supervisor unpair and an operator stop.
  const replacement=await fresh.fetch(pairing,{warehouse_id:site,workstation_id:station,camera_role:"A_overhead"},"POST",201);
  await fresh.fetch(pairing+"/claim",{device_id:device,challenge_token:replacement.qr_payload.token});
  const active=await fresh.fetch(pairing+"/"+replacement.challenge.id+"/confirm",{});
  const unpairPath=(pid:string)=>"/staff/capture/pairings/"+pid+"/unpair";
  const endPair={reason:"W78 operator hand-back"},endKey=randomUUID();
  const stale=await admin.fetch(unpairPath(paired.pairing.id),endPair,"POST",409);
  assert.equal(stale.error.code,"DEVICE_REVOKED_OR_STALE_GENERATION");
  const shot=await fresh.fetch("/staff/capture/console/shutter",{
    session_id:active.session.id,command_key:"W78-STOP-"+randomUUID(),action_mode:"burst",
    countdown_sec:0,burst_count:3,burst_interval_ms:800,evidence_purpose:"device_test",
  },"POST",201);
  const releasePair=await admin.pendingControl(unpairPath(active.pairing.id),endPair,endKey);
  const stopBurst=await fresh.pendingControl("/staff/capture/console/bursts/"+shot.burst_batch.id+"/stop",{});
  const [detached,stopped]=await Promise.all([releasePair(),stopBurst()]);
  assert.equal(detached.status,200);
  assert.deepEqual(await detached.json(),await admin.fetch(unpairPath(active.pairing.id),endPair,"POST",200,endKey));
  if(stopped.status===409) assert.equal((await stopped.json()).error.code,"RECORD_CONFLICT");
  else assert.equal(stopped.status,200);
  const handback=(await pool.query(`select p.status pairing,l.status lease,b.batch_status,c.command_status,
      (select count(*)::int from capture_command_events where command_id=c.id and event_type='cancelled') cancellations
      from capture_burst_batches b join capture_commands c on c.id=b.parent_command_id
      join capture_control_sessions s on s.id=b.session_id join capture_device_pairings p on p.id=s.pairing_id
      join device_control_leases l on l.id=s.control_lease_id where b.id=$1`,[shot.burst_batch.id])).rows[0];
  assert.deepEqual(handback,{pairing:"unpaired",lease:"released",batch_status:"stopped",command_status:"cancelled",cancellations:1});
  assert.deepEqual((await snapshot()).original,before.original);
  const events=await pool.query("select 1 from account_security_events where user_id=$1 and kind='staff_password_changed' and outcome='succeeded'",[id]);
  assert.equal(events.rowCount,1);
  const notices=await pool.query(`select recipient_user_id,channel from notification_channel_deliveries
    where template_code='staff.password_changed'`);
  assert.deepEqual(notices.rows,[{recipient_user_id:id,channel:"in_app"}]);
  const audits=await pool.query(`select to_jsonb(a)::text record from audit_events a where entity_id=$1 and action='staff_password_changed'`,[id]);
  assert.equal(audits.rowCount,1);
  const traces=await pool.query(`select to_jsonb(a)::text record from audit_events a where entity_id=$1 or actor_id=$1
    union all select to_jsonb(n)::text from notifications n where n.user_id=$1
    union all select to_jsonb(e)::text from account_security_events e where e.user_id=$1
    union all select to_jsonb(k)::text from idempotency_keys k where scope like '%/staff/me/password%'`,[id]);
  const retained=JSON.stringify(traces.rows);
  for(const secret of [password,next,before.password_hash,after.password_hash,setup.totp_secret_hex,...codes])
    assert(!retained.includes(secret));
  assert.equal((await pool.query("select 1 from idempotency_keys where scope like '%/staff/me/password%'")).rowCount,0);
});

test("TASK-180 · revision impact, independent review, concurrent replay and live control revocation",async()=>{
  const {client:author,userId:authorId}=await createSuperAdmin("rev-author");
  const {client:reviewer,userId:reviewerId}=await createSuperAdmin("rev-review");
  const {client:responder}=await createSuperAdmin("rev-response");
  const site=randomUUID(), nextSite=randomUUID();
  await pool.query(`insert into warehouses(id,warehouse_code,name_zh,name_en,status,allow_fulfillment,allow_dispatch)
    values ($1,'W78-R1','一号仓','Site One','active',true,true),($2,'W78-R2','二号仓','Site Two','active',true,true)`,[site,nextSite]);
  const email="rev-employee-"+randomUUID()+"@qcw.test",password="Verify-78!"+randomUUID();
  const invited=await author.fetch("/staff/admin/employees",{
    display_name:"Revision inspector",work_email:email,roles:["inspector"],allowed_warehouse_ids:[site,nextSite],
  },"POST",201);
  const id=invited.user_id, token=invited.activation_token, first=new Client();
  const mfa=await first.fetch("/staff/invitations/start-mfa",{token});
  const {recovery_codes_once:codes}=await first.fetch("/staff/invitations/accept",{
    token,password,totp_code:generateTotp(mfa.totp_secret_hex,-30),
  });
  const me="/staff/me/effective-permissions", roles="/staff/admin/rbac/roles", assign="/staff/admin/rbac/assignments";
  const login=(client:Client,index:number)=>client.fetch("/staff/auth/login",{email,password,recovery_code:codes[index]});
  const preset=(await author.fetch(roles)).roles.find((r:{role_code:string})=>r.role_code==="receiver");
  assert(preset.is_system_preset && preset.permissions.includes("warehouse.intake"));
  const draft=await author.fetch(roles,{
    role_code:"w78_rev_packing",display_name_zh:"包装协作",display_name_en:"Packing support",
    permissions:["logistics.pick_pack","notifications.read_own"],
  },"POST",201);
  const base=roles+"/"+draft.id, revisions=base+"/revisions", impact=base+"/impact";
  const mobileHome="/staff/mobile/home";
  const newGrants=["warehouse.intake","warehouse.move","warehouse.stocktake_entry"];
  const proposal={
    base_version:1,display_name_zh:"收货协作",display_name_en:"Receiving support",
    permissions:[...newGrants,"notifications.read_own"],reason:"Replace packing with intake duties",
  };
  const approve=(view:{impact_hash:string})=>({
    decision:"approve",reason:"Checked staff, duties and site scope",impact_hash:view.impact_hash,
  });
  const url=(revision:{id:string})=>revisions+"/"+revision.id+"/decision";
  await author.fetch(roles+"/"+preset.id+"/revisions",proposal,"POST",409);
  await author.fetch(revisions,proposal,"POST",409);
  await reviewer.fetch(base+"/publish",{reason:"Independent review of the initial version"});
  await author.fetch(assign,{role_id:draft.id,user_id:id,warehouse_scope:[site]});
  await login(first,0);
  const before=await first.fetch(me);
  assert(before.permissions.includes("logistics.pick_pack") && !before.permissions.includes("warehouse.intake"));
  assert.deepEqual(before.allowed_warehouse_ids,[site]);
  const beforeHome=await first.fetch(mobileHome);
  assert(before.mobile_modules.includes("mobile_pack_handover") && beforeHome.capabilities.picking_packing.enabled);
  assert(!before.mobile_modules.includes("mobile_storage_move") && !beforeHome.capabilities.inventory_putaway_move.enabled);
  assert.deepEqual(beforeHome.authorized_warehouses.map((w:{id:string})=>w.id),[site]);
  await first.fetch(revisions,proposal,"POST",403);
  await first.fetch(impact,undefined,"GET",403);
  await author.fetch(revisions,{...proposal,permissions:["not_in_the_catalog"]},"POST",422);
  await author.fetch(revisions,{...proposal,base_version:2},"POST",409);
  await author.fetch(revisions,{...proposal,permissions:[...draft.permissions].reverse(),
    display_name_zh:draft.display_name_zh,display_name_en:draft.display_name_en},"POST",422);
  const proposalKey=randomUUID();
  const pending=await author.fetch(revisions,proposal,"POST",201,proposalKey);
  assert.equal(pending.status,"pending");
  assert.deepEqual(await author.fetch(revisions,proposal,"POST",201,proposalKey),pending);
  await author.fetch(revisions,{...proposal,reason:"Different payload with same key"},"POST",409,proposalKey);
  await author.fetch(revisions,proposal,"POST",409);
  await reviewer.fetch(base+"/publish",{reason:"Cannot bypass a pending proposal"},"POST",409);
  await reviewer.fetch(base+"/archive",{},"POST",409);
  assert.deepEqual(await first.fetch(me),before);
  const preview=await reviewer.fetch(impact), ownView=await author.fetch(impact);
  assert.equal(preview.version,1);
  assert.equal(preview.pending.id,pending.id);
  assert.deepEqual(preview.pending.added,newGrants);
  assert.deepEqual(preview.pending.removed,["logistics.pick_pack"]);
  assert.equal(preview.affected_staff_count,1);
  assert.deepEqual(preview.assignments[0].effective_warehouses,[site]);
  assert.deepEqual(preview.assignments[0].added,newGrants);
  assert.deepEqual(preview.assignments[0].removed,["logistics.pick_pack"]);
  assert(!JSON.stringify(preview).includes(email));
  assert.doesNotMatch(JSON.stringify(preview),/password_hash|mfa_secret|recovery_code|token_hash/);
  assert.notEqual(preview.impact_hash,ownView.impact_hash);
  await author.fetch(url(pending),approve(ownView),"POST",403);
  await reviewer.fetch(url(pending),approve(ownView),"POST",409);
  await reviewer.fetch(url(pending),{...approve(preview),decision:"withdraw"},"POST",403);
  await reviewer.fetch(url(pending),{...approve(preview),reason:" "},"POST",422);

  // Same headcount and role version; a site change still invalidates the review.
  await author.fetch(assign,{role_id:draft.id,user_id:id,warehouse_scope:[nextSite]});
  await first.fetch(me,undefined,"GET",401);
  const stale=await reviewer.fetch(url(pending),approve(preview),"POST",409);
  assert.equal(stale.error.code,"ROLE_REVISION_STALE");
  const second=new Client();
  await login(second,1);
  const active=(await second.fetch("/staff/mobile/mode-switch",{mode:"handheld_mobile",warehouse_id:nextSite})).session;
  const readState=async()=>(await pool.query(`select u.auth_version,
      (select count(*)::int from sessions where user_id=u.id and revoked_at is null) sessions,
      (select status from mobile_terminal_sessions where id=$2) mobile,
      (select count(*)::int from audit_events where entity_id=$1 and action='apply_rbac_role_revision') changes
    from users u where u.id=$1`,[id,active.id])).rows[0];
  const old=await readState();
  assert.equal(old.mobile,"active");
  assert.equal(old.sessions,1);
  const fresh=await reviewer.fetch(impact);
  assert.deepEqual(fresh.assignments[0].effective_warehouses,[nextSite]);
  assert.notEqual(fresh.impact_hash,preview.impact_hash);
  const key=randomUUID(), decision=approve(fresh);
  const results=await Promise.all([0,1].map(()=>reviewer.fetch(url(pending),decision,"POST",200,key)));
  assert.deepEqual(results[0],results[1]);
  assert.equal(results[0].status,"approved");
  assert.equal(results[0].version,2);
  assert.equal(results[0].affected_users,1);
  assert.equal(results[0].revoked_sessions,1);
  await reviewer.fetch(url(pending),decision,"POST",409);
  assert.deepEqual(await readState(),{auth_version:old.auth_version+1,sessions:0,mobile:"revoked",changes:1});
  await second.fetch(me,undefined,"GET",401);
  await second.fetch(mobileHome,undefined,"GET",401);
  const third=new Client();
  await login(third,2);
  const after=await third.fetch(me);
  assert(after.permissions.includes("warehouse.intake") && !after.permissions.includes("logistics.pick_pack"));
  assert(after.permissions.includes("qc.execute"));
  assert(newGrants.every(grant=>after.permissions.includes(grant)));
  const afterHome=await third.fetch(mobileHome);
  assert.deepEqual(afterHome.authorized_warehouses.map((w:{id:string})=>w.id),[nextSite]);
  assert(after.mobile_modules.includes("mobile_storage_move") && afterHome.capabilities.inventory_putaway_move.enabled);
  assert(!after.mobile_modules.includes("mobile_pack_handover") && !afterHome.capabilities.picking_packing.enabled);
  // Intake and stocktake retain their existing hard role checks even with both catalog grants.
  assert(!after.mobile_modules.includes("mobile_intake_scan") && !afterHome.capabilities.receiving_intake.enabled);
  assert(!after.mobile_modules.includes("mobile_stocktake") && !afterHome.capabilities.stocktake.enabled);
  assert.deepEqual(after.allowed_warehouse_ids,[nextSite]);
  const latest=await reviewer.fetch(impact);
  assert.equal(latest.pending,undefined);
  assert.deepEqual(latest.versions.map((v:{version:number})=>v.version),[2,1]);
  assert.deepEqual(latest.versions[1].permissions,draft.permissions);
  assert.deepEqual(latest.versions[0].permissions,[...proposal.permissions].sort());
  const history=(await pool.query(`select changed_by,approved_by from rbac_role_versions where role_id=$1 and version=2`,[draft.id])).rows;
  assert.deepEqual(history,[{changed_by:authorId,approved_by:reviewerId}]);
  await assert.rejects(pool.query("update rbac_role_versions set change_reason='edit' where role_id=$1 and version=1",[draft.id]),{code:"55000"});
  await assert.rejects(pool.query("delete from rbac_role_revisions where id=$1",[pending.id]),{code:"55000"});

  // An affected live assignment is never auto-transferred or silently dropped.
  const dispatch="/staff/dispatch/work-items";
  const task=(await author.fetch(dispatch,{warehouse_id:nextSite,task_domain:"receiving",source_entity_id:"W78-REV-ITEM",
    required_role:"inspector"},"POST",201)).work_item;
  await author.fetch(dispatch+"/"+task.id+"/assign",{assignee_id:id,reason:"Inspection at receiving"});
  const removal={...proposal,base_version:2,permissions:["notifications.read_own"],reason:"Review intake after handover"};
  const risky=await author.fetch(revisions,removal,"POST",201);
  const held=await reviewer.fetch(impact);
  assert.equal(held.assignments[0].handover_required,true);
  const blocked=await reviewer.fetch(url(risky),approve(held),"POST",409);
  assert.equal(blocked.error.code,"ROLE_REVISION_HANDOVER_REQUIRED");
  assert.equal((await pool.query("select current_assignee_id from dispatch_work_items where id=$1",[task.id])).rows[0].current_assignee_id,id);
  await reviewer.fetch(url(risky),{...approve(held),decision:"reject",reason:"Hand over the receiving task first"});
  const another=await author.fetch(revisions,removal,"POST",201);
  const withdrawal=await author.fetch(url(another),{...approve(await author.fetch(impact)),decision:"withdraw",reason:"Wait for handover"});
  assert.equal(withdrawal.status,"withdrawn");
  assert.deepEqual((await author.fetch(impact)).decisions.map((d:{status:string})=>d.status),["withdrawn","rejected","approved"]);
  assert.deepEqual(await third.fetch(me),after);

  // A cached create or decision cannot stand in for fresh MFA and a live owner session.
  const delayedMfa=await reviewer.pendingControl(url(pending),decision,key);
  await pool.query("update sessions set mfa_at=now()-interval '16 minutes' where user_id=$1 and revoked_at is null",[reviewerId]);
  const expired=await delayedMfa();
  assert.equal(expired.status,403);
  assert.equal((await expired.json()).error.code,"STAFF_REAUTH_REQUIRED");
  const delayedProposal=await author.pendingControl(revisions,proposal,proposalKey);
  const delayedDecision=await reviewer.pendingControl(url(pending),decision,key);
  for(const user of [authorId,reviewerId]) {
    await responder.fetch("/staff/admin/employees/"+user+"/revoke-sessions",{reason:"Emergency staff session revocation"});
  }
  for(const response of await Promise.all([delayedProposal(),delayedDecision()])) {
    assert.equal(response.status,401);
    assert.equal((await response.json()).error.code,"SIGN_IN_REQUIRED");
  }
  assert.equal((await readState()).changes,1);
});

test("TASK-180 · legacy commands reauthorize cached and contended requests; narrowing and removal revoke controls",async()=>{
  const {client:owner,userId:ownerId}=await createSuperAdmin("guard-owner");
  const {client:author,userId:authorId}=await createSuperAdmin("guard-author");
  const roles="/staff/admin/rbac/roles",assign="/staff/admin/rbac/assignments",me="/staff/me/effective-permissions";
  const home="/staff/mobile/home",mode="/staff/mobile/mode-switch";
  const a=randomUUID(),b=randomUUID(),elsewhere=randomUUID(),retired=randomUUID();
  await pool.query(`insert into warehouses(id,warehouse_code,name_zh,name_en,status,allow_fulfillment,allow_dispatch)
    values ($1,'W78-A1','甲仓','A','active',true,true),($2,'W78-B1','乙仓','B','active',true,true),
      ($3,'W78-C1','丙仓','C','active',true,true),($4,'W78-D1','停用仓','D','archived',false,false)`,
    [a,b,elsewhere,retired]);
  const member=await rbacEmployee(author,[a,b,retired]);
  const createKey=randomUUID(),publishKey=randomUUID(),archiveKey=randomUUID(),grantKey=randomUUID(),removeKey=randomUUID();
  const spare={role_code:"archived_scope",display_name_en:"Retired scope",display_name_zh:"旧范围",permissions:["notifications.read_own"]};
  const draft=await owner.fetch(roles,spare,"POST",201,createKey);
  const archive=roles+"/"+draft.id+"/archive";
  await owner.fetch(archive,{},"POST",200,archiveKey);
  const payload={...spare,role_code:"guarded_move",display_name_en:"Move",display_name_zh:"移库",permissions:["warehouse.move"]};
  const authorKey=randomUUID();
  const role=await author.fetch(roles,payload,"POST",201,authorKey);
  const publish=roles+"/"+role.id+"/publish",why={reason:"Independent control review"};
  const [v1,v1again]=await Promise.all([0,1].map(()=>owner.fetch(publish,why,"POST",200,publishKey)));
  assert.deepEqual(v1,v1again);
  assert.equal(v1.version,1);
  const target={user_id:member.id,role_id:role.id};
  for(const scope of [[],[a,elsewhere],[retired],[randomUUID()],["wh-legacy-01"]]) {
    const denied=await owner.fetch(assign,{...target,warehouse_scope:scope},"POST",422);
    assert.equal(denied.error.code,"RBAC_WAREHOUSE_SCOPE_REQUIRED");
  }
  const count=async()=>(await pool.query(`select u.auth_version,
      (select count(*)::int from staff_custom_role_assignments where user_id=u.id) assignments,
      (select count(*)::int from audit_events where entity_id=u.id and action in ('assign_custom_rbac_role','remove_custom_rbac_role')) audits,
      (select count(*)::int from notification_channel_deliveries where recipient_user_id=u.id and template_code='staff.role_changed') deliveries,
      (select count(*)::int from rbac_role_versions where role_id=$2) versions
    from users u where id=$1`,[member.id,role.id])).rows[0];
  const before=await count();
  assert.equal(before.assignments,0);
  const initial={...target,warehouse_scope:[a,b]};
  await owner.fetch(assign,initial,"POST",200,grantKey);
  // Both methods historically share the same key namespace. A changed
  // command must conflict rather than remove the previous assignment.
  assert.equal((await owner.fetch(assign,target,"DELETE",409,grantKey)).error.code,"IDEMPOTENCY_CONFLICT");
  const dispatch="/staff/dispatch/work-items";
  const task=(await author.fetch(dispatch,{warehouse_id:a,task_domain:"receiving",source_entity_id:"W78-GUARD-MOVE",
    required_role:"inspector"},"POST",201)).work_item;
  await author.fetch(dispatch+"/"+task.id+"/assign",{assignee_id:member.id,reason:"Test personal control retention"});
  async function activeControls() {
    const client=await member.login();
    const terminal=(await client.fetch(mode,{mode:"handheld_mobile",warehouse_id:a})).session;
    const lease=await client.fetch(dispatch+"/"+task.id+"/leases",{duration_minutes:60},"POST",201);
    return {client,terminal:terminal.id,lease:lease.lease.id};
  }
  async function checkRevoked(active:Awaited<ReturnType<typeof activeControls>>) {
    await active.client.fetch(home,undefined,"GET",401);
    const result=(await pool.query(`select current_assignee_id,
      (select status from task_execution_leases where id=$2) task_lease,
      (select status from mobile_terminal_sessions where id=$3) terminal
      from dispatch_work_items where id=$1`,[task.id,active.lease,active.terminal])).rows[0];
    assert.deepEqual(result,{current_assignee_id:member.id,task_lease:"revoked",terminal:"revoked"});
  }
  const first=await activeControls();
  const limit={...target,warehouse_scope:[a]},limitKey=randomUUID();
  await Promise.all([0,1].map(()=>owner.fetch(assign,limit,"POST",200,limitKey)));
  await checkRevoked(first);
  const second=await activeControls();
  assert.deepEqual((await second.client.fetch(me)).allowed_warehouse_ids,[a]);
  await Promise.all([0,1].map(()=>owner.fetch(assign,target,"DELETE",200,removeKey)));
  await checkRevoked(second);
  const now=await (await member.login()).fetch(me);
  assert(!now.permissions.includes("warehouse.move"));
  const end=await count();
  assert.deepEqual(end,{auth_version:before.auth_version+3,assignments:0,audits:3,deliveries:3,versions:1});
  const transition=(await pool.query(`select after from audit_events where action='remove_custom_rbac_role' and entity_id=$1`,[member.id])).rows[0].after;
  assert.equal(transition.scope_expanded,true);
  assert(transition.removed.includes("warehouse.move"));
  assert.deepEqual(transition.before.warehouses,[a]);

  // All five successful receipts are still in flight when a real independent
  // Owner removes the initiator's Owner grant. A fresh write also waits on the
  // actual role lock; neither can rely on the pre-body actor or cached response.
  const cached=await Promise.all([
    owner.pendingControl(roles,spare,createKey),owner.pendingControl(archive,{},archiveKey),
    owner.pendingControl(publish,why,publishKey),owner.pendingControl(assign,initial,grantKey),
    owner.pendingControl(assign,target,removeKey,"DELETE"),
  ]);
  const fresh=await owner.pendingControl(assign,initial);
  const denied=await atBlockedWrite("select pg_advisory_xact_lock(hashtextextended($1,0))","rbac_role:"+role.id,fresh,async()=>{
    await author.fetch("/staff/users/"+ownerId+"/roles",{roles:["support"],reason:"Real independent owner downgrade"});
  });
  for(const res of [denied,...await Promise.all(cached.map(release=>release()))]) {
    assert.equal(res.status,401);
    assert.equal((await res.json()).error.code,"SIGN_IN_REQUIRED");
  }
  const delayed=await author.pendingControl(roles,payload,authorKey);
  await pool.query("update sessions set mfa_at=now()-interval '16 minutes' where user_id=$1 and revoked_at is null",[authorId]);
  const expired=await delayed();
  assert.equal(expired.status,403);
  assert.equal((await expired.json()).error.code,"STAFF_REAUTH_REQUIRED");
  assert.deepEqual(await count(),end);
});

test("TASK-180 · all member challenges precede device locks and a real supervisor keeps new control",async()=>{
  const {client:author,userId:authorId}=await createSuperAdmin("batch-author");
  const {client:review}=await createSuperAdmin("batch-review");
  const supervisor=await createSuperAdmin("batch-supervisor");
  const site=randomUUID(),station=randomUUID(),device=randomUUID();
  await pool.query(`insert into warehouses(id,warehouse_code,name_zh,name_en,status,allow_fulfillment,allow_dispatch)
    values ($1,'WH78-BATCH','批审仓','Batch site','active',true,true)`,[site]);
  const operators=[await rbacEmployee(author,[site]),await rbacEmployee(author,[site])].sort((a,b)=>a.id.localeCompare(b.id));
  const roles="/staff/admin/rbac/roles";
  const role=await author.fetch(roles,{role_code:"batch_review",display_name_zh:"批审岗",display_name_en:"Batch role",
    permissions:["notifications.read_own"]},"POST",201);
  const base=roles+"/"+role.id;
  await review.fetch(base+"/publish",{reason:"Independent control test"});
  for(const user of operators) await author.fetch("/staff/admin/rbac/assignments",{user_id:user.id,role_id:role.id,warehouse_scope:[site]});
  const first=await operators[0].login(), second=await operators[1].login();
  const {hash}=await import("../packages/core/common");
  await pool.query(`insert into workstations(id,warehouse_id,station_code,station_type,name_zh,name_en,required_device_roles,status)
    values ($1,$2,'W78-BATCH-B','B_inspection_shoot','检查台','Inspection',array['camera'],'active')`,[station,site]);
  await pool.query(`insert into warehouse_devices(id,device_code,warehouse_id,workstation_id,device_role,ownership_type,
    hardware_fingerprint_hash,approval_status,online_status,registered_by,approved_by,approved_at)
    values ($1,'W78-BATCH-CAM',$2,$3,'camera','warehouse_owned',$4,'approved','online',$5,$6,now())`,
    [device,site,station,hash(device),operators[0].id,authorId]);
  const path="/staff/capture/pairing-challenges";
  const claim=async (client:Client)=>{
    const r=await client.fetch(path,{warehouse_id:site,workstation_id:station,camera_role:"A_overhead"},"POST",201);
    await client.fetch(path+"/claim",{device_id:device,challenge_token:r.qr_payload.token});
    return r.challenge.id;
  };
  const paired=await first.fetch(path+"/"+await claim(first)+"/confirm",{});
  const later=await claim(second);
  const proposed=await author.fetch(base+"/revisions",{
    base_version:1,display_name_zh:"复核后岗位",display_name_en:"Reviewed role",
    permissions:role.permissions,reason:"Update the membership title without transferring custody",
  },"POST",201);
  const view=await review.fetch(base+"/impact");
  assert.equal(view.affected_staff_count,2);
  const approve=await review.pendingControl(base+"/revisions/"+proposed.id+"/decision",{
    decision:"approve",reason:"Review concurrent supervisor takeover",impact_hash:view.impact_hash,
  });
  let currentId:string|undefined;
  const approved=await atBlockedWrite("select id from capture_pairing_challenges where id=$1 for update",later,approve,async()=>{
    // The old per-user loop already owned the first person's device at
    // this point, inverting the supervisor's challenge -> device order.
    const free=await transaction(async db=>(await db.query(
      "select pg_try_advisory_xact_lock(hashtextextended($1,0)) available",["device:"+device])).rows[0].available);
    assert.equal(free,true);
    const taken=await supervisor.client.fetch("/staff/capture/sessions/reconnect",{
      pairing_id:paired.pairing.id,supervisor_takeover:true,takeover_reason:"Independent shift handover",
    });
    assert.equal(taken.session.operator_user_id,supervisor.userId);
    currentId=taken.session.id;
  });
  assert.equal(approved.status,200);
  assert.equal((await approved.json()).affected_users,2);
  for (const client of [first,second]) await client.fetch("/staff/mobile/home",undefined,"GET",401);
  const observed=(await pool.query(`select s.session_status,p.status pairing,p.paired_by,l.status lease,l.holder_user_id,
      (select status from capture_pairing_challenges where id=$2) challenge
    from capture_control_sessions s join capture_device_pairings p on p.id=s.pairing_id
    join device_control_leases l on l.id=s.control_lease_id where s.id=$1`,[currentId,later])).rows[0];
  assert.deepEqual(observed,{session_status:"active",pairing:"active",paired_by:operators[0].id,lease:"active",
    holder_user_id:supervisor.userId,challenge:"cancelled"});
});

test("TASK-180 · 118-shaped role, assignment and active session survive the real 119 migration",async()=>{
  // 119 adds a table and history triggers, not columns on these five relations.
  // LIKE preserves the 118 column defaults, keys and checks without copying
  // existing users or tokens. No migration record is edited or fabricated.
  const sql=await readFile(new URL("../packages/db/migrations/119_rbac_role_revisions.sql",import.meta.url),"utf8");
  const rollback=new Error("End isolated upgrade fixture");
  await assert.rejects(transaction(async db=>{
    assert.equal((await db.query("select 1 from public.qc_migrations where name='118_verified_batch_sla_start.sql'")).rowCount,1);
    const schema="rbac_upgrade_"+randomUUID().replaceAll("-","");
    await db.query("create schema "+schema);
    await db.query("set local search_path to "+schema+",pg_catalog");
    const tables=["users","rbac_roles","rbac_role_versions","staff_custom_role_assignments","sessions"];
    for (const table of tables) await db.query("create table "+table+" (like public."+table+" including all)");
    const [user,author,reviewer,role,site]=Array.from({length:5},()=>randomUUID());
    await db.query("insert into users(id) values($1),($2),($3)",[user,author,reviewer]);
    await db.query(`insert into rbac_roles(id,role_code,display_name_zh,display_name_en,status,permissions,created_by,approved_by)
      values ($1,'previous_scope','旧仓岗','Earlier role','active',array['warehouse.move'],$2,$3)`,[role,author,reviewer]);
    await db.query(`insert into rbac_role_versions(role_id,version,permissions,change_reason,changed_by,approved_by)
      values($1,1,array['warehouse.move'],'Reviewed before 119',$2,$3)`,[role,author,reviewer]);
    await db.query(`insert into staff_custom_role_assignments(user_id,role_id,warehouse_scope,assigned_by)
      values($1,$2,array[$3::text],$4)`,[user,role,site,author]);
    await db.query(`insert into sessions(id,user_id,kind,token_hash,auth_version,mfa_at,expires_at)
      values($1,$2,'staff',md5($3::text),1,now(),now()+interval '1 hour')`,[randomUUID(),user,randomUUID()]);
    const fingerprint=async()=>{
      const rows=[];
      for (const table of tables) rows.push((await db.query("select md5(to_jsonb(t)::text) digest from "+table+" t order by digest")).rows);
      return rows;
    };
    const before=await fingerprint();
    await db.query(sql);
    assert.deepEqual(await fingerprint(),before);
    assert.equal((await db.query("select 1 from rbac_role_revisions")).rowCount,0);
    assert.equal((await db.query(`select 1 from pg_trigger where tgrelid='rbac_role_versions'::regclass
      and tgname='rbac_role_version_history'`)).rowCount,1);
    throw rollback;
  }),error=>error===rollback);
});
