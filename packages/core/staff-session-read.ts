import type { DB } from "../db";
import { guard, type Actor } from "./common";

// Call after waiting for the resource lock and before reading a sensitive
// receipt or applying a decision. Acquiring a staff-execution lock here
// would reverse the order of staff control and organization transactions.
export async function requireLiveStaffSession(db:DB,actorId:string,sessionHash:string):Promise<Actor> {
  const {rows:[current]}=await db.query<Actor&{available:boolean}>(`
    SELECT u.id,s.kind,NULL AS org,ARRAY(SELECT role FROM staff_roles WHERE user_id=u.id) roles,
      (p.user_id IS NULL OR (p.employment_status='active' AND p.account_security_status='active')) available
    FROM sessions s JOIN users u ON u.id=s.user_id AND s.auth_version=u.auth_version
    LEFT JOIN staff_profiles p ON p.user_id=u.id
    WHERE s.token_hash=$1 AND s.user_id=$2 AND s.kind='staff' AND u.status='active'
      AND s.revoked_at IS NULL AND s.expires_at>clock_timestamp()`,[sessionHash,actorId]);
  guard(current,"SIGN_IN_REQUIRED","Sign in to continue.",401);
  guard(current.available,"FORBIDDEN","The staff profile is no longer active.",403);
  return {id:current.id,kind:current.kind,org:current.org,roles:current.roles};
}
