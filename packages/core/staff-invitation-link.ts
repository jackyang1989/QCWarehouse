import { createHmac } from "node:crypto";
import type { DB } from "../db";
import { hash } from "./common";
import { pepper } from "./crypto";

// Each issue has a fresh random UUID. The keyed result is reproducible only in
// the sender process; neither a database dump nor an invitation ID is a link.
export function staffInvitationToken(invitationId: string, userId: string, email: string, version: number) {
  return createHmac("sha256", pepper())
    .update(JSON.stringify(["staff.invited:v1", invitationId, userId, email.trim().toLowerCase(), version]))
    .digest("base64url");
}

export async function pendingStaffInvitationLink(
  db: Pick<DB, "query">, invitationId: unknown, userId: string, recipient: string, origin: string,
) {
  if (typeof invitationId !== "string") return null;
  const row = (await db.query<{
    id: string; token_hash: string; auth_version_snapshot: number; locale: string; expires_at: Date;
  }>(
    `select i.id, i.token_hash, i.auth_version_snapshot, i.locale, i.expires_at
       from staff_invitations i
       join users u on u.id = i.user_id
       join staff_profiles p on p.user_id = i.user_id
      where i.id::text = $1 and i.user_id = $2 and lower(i.target_email) = $3
        and lower(p.work_email) = $3 and i.auth_version_snapshot = u.auth_version
        and i.status = 'pending' and i.expires_at > now()
        and p.account_security_status = 'pending_activation' and p.employment_status = 'pending_onboarding'`,
    [invitationId, userId, recipient],
  )).rows[0];
  if (!row) return null;
  const token = staffInvitationToken(row.id, userId, recipient, row.auth_version_snapshot);
  // Pre-upgrade random invitations cannot be reconstructed. Never substitute
  // a different token: retain their validity and require an explicit reissue.
  if (hash(token) !== row.token_hash) return null;
  const url = new URL("/staff/mfa", origin);
  url.searchParams.set("locale", row.locale);
  url.hash = "invite=" + token;
  return { url: url.href, expires: row.expires_at.toISOString() };
}
