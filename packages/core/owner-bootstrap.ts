import { createHmac, randomBytes } from "node:crypto";
import { z } from "zod";
import type { DB } from "../db";
import { appOrigin, passwordHash, session } from "./auth";
import { authorizeOwnerBootstrap, OWNER_LIFECYCLE_LOCK_KEY } from "./authz-contract";
import { audit, guard, hash, lock, numericCode, one, shanghaiYYMMDD, uuid, type Actor } from "./common";
import { pepper, seal, unseal } from "./crypto";
import { createLegalEntityDraft, legalEntityCreateSchema } from "./legal-merchants";
import { staffAcceptInviteSchema, verifyTotpHex } from "./staff-lifecycle";

export const startOwnerSchema = z.strictObject({
  action: z.literal("begin"), email: z.email().max(254).toLowerCase(), credential: z.string().regex(/^[\w-]{43}$/),
});
export const finishOwnerSchema = z.strictObject({
  action: z.literal("complete"),
  display_name: z.string().trim().min(2).max(120),
  password: staffAcceptInviteSchema.shape.password,
  totp_code: staffAcceptInviteSchema.shape.totp_code,
  locale: z.enum(["zh-CN", "en-US"]),
  confirm_identity: z.literal(true),
  entity: legalEntityCreateSchema.strict(),
});

// The install authority is pinned to the configured application, the actual
// server/database, and the installation's external root secret. A copied DB or
// a different origin is not an authorization to initialize another instance.
export async function ownerTarget(db: DB) {
  guard(process.env.APP_URL && process.env.DATABASE_URL && process.env.QCW_DEMO !== "1",
    "OWNER_BOOTSTRAP_CLOSED", "Owner initialization is not enabled.", 403);
  const url = new URL(process.env.APP_URL);
  guard(!url.username && !url.password && url.pathname === "/" && !url.search && !url.hash &&
    (url.protocol === "https:" || (url.protocol === "http:" && ["127.0.0.1","localhost","[::1]"].includes(url.hostname))),
    "OWNER_BOOTSTRAP_CLOSED", "A secure installation origin is required.", 403);
  const configured = new URL(process.env.DATABASE_URL);
  const actual = await one<{ name: string; oid: number; host: string | null; port: number | null }>(db,
    "SELECT current_database() AS name, oid, inet_server_addr()::text AS host, inet_server_port() AS port FROM pg_database WHERE datname=current_database()");
  guard(actual.name === decodeURIComponent(configured.pathname.slice(1)), "OWNER_BOOTSTRAP_CLOSED", "Installation target mismatch.", 403);
  const origin = appOrigin();
  const fingerprint = createHmac("sha256", pepper()).update(JSON.stringify([origin, configured.host, actual])).digest("hex");
  return { origin, database: actual.name, fingerprint };
}

async function isNewInstallation(db: DB) {
  return (await one<{ empty: boolean }>(db, `SELECT NOT EXISTS (SELECT 1 FROM owner_bootstrap_audit)
    AND NOT EXISTS (SELECT 1 FROM owner_setup_grants WHERE state='consumed')
    AND NOT EXISTS (SELECT 1 FROM users) AND NOT EXISTS (SELECT 1 FROM organizations)
    AND NOT EXISTS (SELECT 1 FROM legal_entities) AND NOT EXISTS (SELECT 1 FROM merchant_instances) AS empty`)).empty;
}

export async function requireUninitialized(db: DB) {
  await lock(db, OWNER_LIFECYCLE_LOCK_KEY);
  guard(await isNewInstallation(db), "OWNER_BOOTSTRAP_CLOSED", "This installation cannot be initialized again.", 403);
}

type Grant = { id: string; verified_email: string; state: string; grant_digest: string | null; browser_digest: string | null;
  pending_mfa: Buffer | null; failed_mfa: number; expires_at: Date };

async function activeGrant(db: DB, forUpdate: boolean) {
  const target = await ownerTarget(db);
  return (await db.query<Grant>(
    `SELECT id, verified_email, state, grant_digest, browser_digest, pending_mfa, failed_mfa, expires_at
     FROM owner_setup_grants WHERE state IN ('issued','enrolling') AND target_origin=$1 AND target_database=$2
       AND target_fingerprint=$3 AND failed_mfa < 5 AND expires_at > clock_timestamp()
       ${forUpdate ? "FOR UPDATE" : ""}`,
    [target.origin, target.database, target.fingerprint])).rows[0] ?? null;
}

// Never return token, email, enrollment secret, or even a registration control
// for a closed installation. Refreshing a bound browser may resume without
// reissuing its TOTP seed or granting access to a different browser.
export async function ownerEntry(db: DB, browser: string) {
  if (!(await isNewInstallation(db))) return null;
  const grant = await activeGrant(db, false);
  if (!grant) return null;
  if (grant.state === "issued") return { stage: "begin" as const, expires: null };
  return browser && grant.browser_digest === hash(browser)
    ? { stage: "complete" as const, expires: grant.expires_at.toISOString() } : null;
}

export async function startOwnerSetup(db: DB, input: z.infer<typeof startOwnerSchema>) {
  await requireUninitialized(db);
  const grant = await activeGrant(db, true);
  guard(grant?.state === "issued", "OWNER_BOOTSTRAP_CLOSED", "No active installation grant.", 403);
  await authorizeOwnerBootstrap(db, hash(input.credential), grant.grant_digest);
  guard(input.email === grant.verified_email.toLowerCase(), "BOOTSTRAP_CREDENTIAL_INVALID", "Verify the authorized work email and credential.", 403);
  const browser = randomBytes(32).toString("base64url");
  const secret = randomBytes(20).toString("hex");
  const used = await db.query(`UPDATE owner_setup_grants SET state='enrolling', grant_digest=NULL, browser_digest=$2, pending_mfa=$3
     WHERE id=$1 AND state='issued' AND expires_at>clock_timestamp()`, [grant.id, hash(browser), seal(secret)]);
  guard(used.rowCount === 1, "OWNER_BOOTSTRAP_CLOSED", "Installation grant expired.", 403);
  await audit(db, null, "begin_owner_enrollment", "owner_setup_grants", grant.id);
  return { browser, secret, expires: grant.expires_at.toISOString() };
}

export async function completeOwnerSetup(db: DB, browser: string, input: z.infer<typeof finishOwnerSchema>) {
  await requireUninitialized(db);
  const grant = await activeGrant(db, true);
  guard(browser && grant?.state === "enrolling" && grant.pending_mfa, "OWNER_BOOTSTRAP_CLOSED", "Owner enrollment has expired.", 403);
  await authorizeOwnerBootstrap(db, hash(browser), grant.browser_digest);
  const secret = unseal(grant.pending_mfa);
  const counter = verifyTotpHex(secret, input.totp_code);
  if (counter === null) {
    const close = grant.failed_mfa >= 4;
    await db.query(`UPDATE owner_setup_grants SET failed_mfa=failed_mfa+1,
      state=CASE WHEN $2 THEN 'revoked' ELSE state END,
      browser_digest=CASE WHEN $2 THEN NULL ELSE browser_digest END,
      pending_mfa=CASE WHEN $2 THEN NULL ELSE pending_mfa END WHERE id=$1`, [grant.id, close]);
    await audit(db, null, "reject_owner_mfa", "owner_setup_grants", grant.id, { revoked: close });
    return { state: "denied" as const, revoked: close };
  }

  await lock(db, "email:" + grant.verified_email.toLowerCase());
  // Serialize the empty-installation check with any concurrent first registration.
  await db.query("LOCK TABLE users, organizations, legal_entities, merchant_instances IN SHARE ROW EXCLUSIVE MODE");
  guard(await isNewInstallation(db), "OWNER_BOOTSTRAP_CLOSED", "Installation already in use.", 403);
  const user = uuid();
  const actor: Actor = { id: user, org: null, kind: "staff", roles: ["super_admin"] };
  const codes = Array.from({ length: 8 }, () => randomBytes(6).toString("hex").toUpperCase());
  const employeeNo = numericCode(`EMP-${shanghaiYYMMDD()}-`, 4);
  await db.query(`INSERT INTO users(id, display_name, locale, status, password_hash, mfa_secret_enc)
    VALUES ($1,$2,$3,'active',$4,$5)`, [user, input.display_name, input.locale === "zh-CN" ? "zh-CN" : "en",
      passwordHash(input.password), seal(secret).toString("base64url")]);
  await db.query(`INSERT INTO user_emails(user_id, original_email, normalized_email, verified_at, is_primary, login_enabled)
    VALUES ($1,$2::text,($2::text)::citext,now(),true,true)`, [user, grant.verified_email]);
  await db.query(`INSERT INTO staff_profiles(user_id, employee_no, work_email, employment_status, account_security_status,
      preferred_locale, mfa_enrolled_at, mfa_secret_ciphertext, recovery_code_hashes, last_login_at, created_by)
    VALUES ($1,$2,$3,'active','active',$4,now(),$5,$6::text[],now(),$1)`,
  [user, employeeNo, grant.verified_email, input.locale, grant.pending_mfa, codes.map(code => hash(code))]);
  await db.query("INSERT INTO staff_roles(user_id,role) VALUES ($1,'super_admin')", [user]);
  await db.query("INSERT INTO idempotency_keys(scope,key,request_hash) VALUES ($1,$2,'totp')", [`mfa:${user}`, String(counter)]);
  const secretSession = await session(db, user, "staff", true);
  const entity = await createLegalEntityDraft(db, actor, input.entity, hash(secretSession));
  const consumed = await db.query(`UPDATE owner_setup_grants SET state='consumed', pending_mfa=NULL, browser_digest=NULL,
      completed_at=clock_timestamp(), completed_by=$2 WHERE id=$1 AND state='enrolling' AND expires_at>clock_timestamp()`, [grant.id, user]);
  guard(consumed.rowCount === 1, "OWNER_BOOTSTRAP_CLOSED", "Installation grant expired.", 403);
  await db.query(`INSERT INTO owner_bootstrap_audit(bootstrapped_user_id,legal_entity_id,notes)
      VALUES ($1,$2,'Verified installation authority, owner identity confirmed, MFA enrolled; legal entity draft only')`, [user, entity.id]);
  await db.query("INSERT INTO account_security_events(user_id,actor_id,kind,outcome,request_id) VALUES($1,$1,'staff_activated','succeeded',$2)", [user,uuid()]);
  await audit(db, actor, "first_owner_initialized", "owner_setup_grants", grant.id,
    { employee_no: employeeNo, legal_entity_id: entity.id, identity_confirmed: true, commercial_authorization: false });
  return { state: "signed_in" as const, kind: "staff" as const, secret: secretSession, recovery_codes: codes };
}
