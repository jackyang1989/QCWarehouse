import type { DB } from "../db";
import { guard } from "./common";

type EvidenceTime = Date | string | null;

export type PhysicalReadinessEvidence = Readonly<{
  receivedAt: EvidenceTime;
  identifiedAt: EvidenceTime;
  labelReadbackRequired: boolean;
  verifiedReadbackAt: EvidenceTime;
}>;

type BatchReadinessEvidence = Readonly<{
  paidAt: EvidenceTime;
  scopeLockedAt: EvidenceTime;
  /** Signed checkout terms, an explicit customer choice, or a complete dependency set. */
  deliveryGatesReadyAt: EvidenceTime;
  actualNotAfter: Date;
  items: readonly PhysicalReadinessEvidence[];
}>;

function recordedInstant(raw: EvidenceTime, notAfter: number): number | null {
  if (raw === null || (typeof raw === "string" && !/T.*(?:Z|[+-]\d{2}:\d{2})$/.test(raw))) return null;
  const millis = raw instanceof Date ? raw.getTime() : Date.parse(raw);
  return Number.isFinite(millis) && millis <= notAfter ? millis : null;
}

export function verifiedPhysicalReadiness(
  items: readonly PhysicalReadinessEvidence[],
  actualNotAfter: Date,
): Date | null {
  const limit = actualNotAfter.getTime();
  if (!items.length || !Number.isFinite(limit)) return null;
  let latest = -Infinity;
  for (const item of items) {
    const received = recordedInstant(item.receivedAt, limit);
    const identified = recordedInstant(item.identifiedAt, limit);
    if (received === null || identified === null || identified < received) return null;
    const readback = item.labelReadbackRequired ? recordedInstant(item.verifiedReadbackAt, limit) : identified;
    if (readback === null || readback < identified) return null;
    latest = Math.max(latest, readback);
  }
  return new Date(latest);
}

/** Compute the first evidenced instant at which every required gate was met. */
export function verifiedBatchReadiness(evidence: BatchReadinessEvidence): Date | null {
  const limit = evidence.actualNotAfter.getTime();
  const paid = recordedInstant(evidence.paidAt, limit);
  const locked = recordedInstant(evidence.scopeLockedAt, limit);
  const delivery = recordedInstant(evidence.deliveryGatesReadyAt, limit);
  const physical = verifiedPhysicalReadiness(evidence.items, evidence.actualNotAfter);
  if (!physical || paid === null || locked === null || delivery === null) return null;
  return new Date(Math.max(paid, locked, delivery, physical.getTime()));
}

// Call only after the warehouse command has verified the current label.
export async function recordVerifiedLabelReadback(db: DB, itemId: string, actorId: string, jobId: string | null) {
  const {rows:[latest]} = await db.query<{job_id:string;status:string;job_status:string}>(`
    SELECT li.job_id,li.status,j.status AS job_status
    FROM label_print_job_items li JOIN label_print_jobs j ON j.id=li.job_id AND NOT j.is_test
    WHERE li.target_type='item' AND li.target_id=$1
    ORDER BY li.created_at DESC,li.id DESC LIMIT 1`, [itemId]);
  // A never-printed legacy item can still use its verified identity code.
  // Once printed, a voided/superseded/still-unprinted sticker is not evidence.
  guard(latest
    ? latest.job_id === jobId && latest.job_status !== "cancelled" &&
      ["device_printed","awaiting_readback","readback_verified"].includes(latest.status)
    : jobId === null, "LABEL_READBACK_MISMATCH",
    "Verify the latest active production sticker, or print a new sticker if the previous one was voided.", 409);
  await db.query(`UPDATE warehouse_items SET label_readback_verified_at=statement_timestamp(),
       label_readback_verified_by=$2,label_readback_job_id=COALESCE($3::uuid,label_readback_job_id)
     WHERE id=$1 AND (label_readback_verified_at IS NULL OR label_readback_verified_at < identified_at
       OR ($3::uuid IS NOT NULL AND label_readback_job_id IS DISTINCT FROM $3::uuid))`, [itemId,actorId,jobId]);
}

export async function withReadbackLock<T>(read: () => Promise<T>): Promise<T> {
  try {
    return await read();
  } catch (error) {
    guard((error as {code?:string}).code !== "55P03", "VERSION_CONFLICT",
      "A sticker or its item is being updated. Reload and retry the readback.", 409);
    throw error;
  }
}
