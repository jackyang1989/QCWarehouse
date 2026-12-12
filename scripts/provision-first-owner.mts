// Installation-only command. No public endpoint can mint an Owner grant.
import { randomBytes } from "node:crypto";
import { open, realpath, stat, unlink } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, sep } from "node:path";
import { z } from "zod";
import { pool, transaction } from "../packages/db";
import { audit, guard, hash, one } from "../packages/core/common";
import { ownerTarget, requireUninitialized } from "../packages/core/owner-bootstrap";

let created: string | undefined;
try {
  const args = process.argv.slice(2);
  if (args.length !== 1 || !["--issue", "--revoke"].includes(args[0])) throw new Error("Invalid installation action.");
  await transaction(async db => {
    const target = await ownerTarget(db);
    guard(process.env.QCW_OWNER_TARGET_ORIGIN === target.origin && process.env.QCW_OWNER_TARGET_DATABASE === target.database,
      "INSTALLATION_TARGET_MISMATCH", "Deployment authority must confirm the exact origin and database.", 403);
    await requireUninitialized(db);
    const prior = await db.query(`UPDATE owner_setup_grants SET state='revoked', grant_digest=NULL, browser_digest=NULL, pending_mfa=NULL
      WHERE state IN ('issued','enrolling') RETURNING id`);
    for (const grant of prior.rows) await audit(db,null,"revoke_owner_grant","owner_setup_grants",grant.id);
    if (args[0] === "--revoke") return;
    const email = z.email().max(254).toLowerCase().parse(process.env.QCW_OWNER_VERIFIED_EMAIL);
    const ttl = z.coerce.number().int().min(1).max(900).parse(process.env.QCW_OWNER_TTL_SECONDS ?? "900");
    const path = process.env.QCW_OWNER_BOOTSTRAP_FILE;
    if (!path || !isAbsolute(path)) throw new Error("Specify an absolute path in a private directory.");
    const parent = await realpath(dirname(path));
    const directory = await stat(parent);
    const repository = await realpath(process.cwd());
    if (parent === repository || parent.startsWith(repository + sep) || !directory.isDirectory()
        || directory.uid !== process.getuid?.() || (directory.mode & 0o077) !== 0) throw new Error("Insecure directory.");
    const secret = randomBytes(32).toString("base64url");
    const grant = await one<{ id: string }>(db,`INSERT INTO owner_setup_grants(target_origin, target_database, target_fingerprint,
      verified_email, grant_digest, state, expires_at) VALUES ($1,$2,$3,$4,$5,'issued',now()+make_interval(secs=>$6)) RETURNING id`,
      [target.origin, target.database, target.fingerprint, email, hash(secret), ttl]);
    await audit(db, null, "issue_owner_grant", "owner_setup_grants", grant.id, { ttl_seconds: ttl });
    const destination = join(parent, basename(path));
    const file = await open(destination, "wx", 0o600);
    created = destination;
    try {
      await file.writeFile(secret, "utf8");
      await file.sync();
    } finally { await file.close(); }
  });
  console.log(args[0] === "--revoke" ? "Pending authorization revoked." : "Installation authorization delivered to the private file.");
} catch {
  if (created) await unlink(created).catch(() => undefined);
  console.error("Owner setup unavailable. Verify the fresh database, deployment, verified identity and private delivery destination.");
  process.exitCode = 1;
} finally {
  await pool.end();
}
