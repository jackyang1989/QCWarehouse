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

export async function needsMislabelRecovery(db: DB, itemId: string): Promise<boolean> {
  const {rows:[row]}=await db.query<{needed:boolean}>(`
    SELECT EXISTS(SELECT 1 FROM receiving_exceptions
      WHERE item_id=$1 AND exception_type='mislabelled_item' AND scope_level='item_level' AND status<>'resolved') AS needed`,
    [itemId]);
  return row?.needed===true;
}

// Call only after the warehouse command has verified the current label.
export async function recordVerifiedLabelReadback(db: DB, itemId: string, actorId: string, jobId: string | null, scannedSerial?: string) {
  const {rows:[latest]} = await db.query<{job_id:string;status:string;job_status:string;label_serial:string;printed_after_exception:boolean;recovery_qr:boolean}>(`
    SELECT li.job_id,li.status,j.status AS job_status,li.label_serial,
      (li.rendered_fields->>'qr_payload'=li.label_serial) AS recovery_qr,
      NOT EXISTS(SELECT 1 FROM receiving_exceptions ex WHERE ex.item_id=$1
        AND ex.exception_type='mislabelled_item' AND ex.scope_level='item_level' AND ex.status<>'resolved'
        AND li.created_at<=ex.created_at) AS printed_after_exception
    FROM label_print_job_items li JOIN label_print_jobs j ON j.id=li.job_id AND NOT j.is_test
    WHERE li.target_type='item' AND li.target_id=$1
    ORDER BY li.created_at DESC,li.id DESC LIMIT 1`, [itemId]);
  if (await needsMislabelRecovery(db,itemId)) {
    guard(latest?.printed_after_exception && latest.recovery_qr && latest.job_id===jobId &&
      latest.label_serial.toUpperCase()===scannedSerial?.trim().toUpperCase(),
      "MISLABEL_REPRINT_READBACK_REQUIRED",
      "Print a replacement sticker and use the print job to scan its unique QR before resolving the exception.",409);
  }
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

// Called under the order lock. The displayed first receipt is historical;
// permission to start a new batch requires the *current* linked scope.
export async function readCurrentSampledReceipt(db: DB, id: string, lockItems = false): Promise<Date | null> {
  if (lockItems) {
    await withReadbackLock(() => db.query(`SELECT w.id FROM orders o
      JOIN order_lines l ON l.order_id=o.id AND l.org_id=o.org_id
      JOIN expected_items e ON e.order_line_id=l.id AND e.in_scope
      JOIN order_line_item_links a ON a.expected_item_id=e.id AND a.order_line_id=l.id
        AND a.org_id=o.org_id AND a.unlinked_at IS NULL
      JOIN warehouse_items w ON w.id=a.item_id AND w.org_id=o.org_id
      WHERE o.id=$1 ORDER BY w.id FOR SHARE OF w NOWAIT`, [id]));
  }
  const {rows} = await db.query<PhysicalReadinessEvidence & {
    verified: boolean;
    not_after: Date;
  }>(`SELECT w.received_at AS "receivedAt", w.identified_at AS "identifiedAt",
        COALESCE(w.label_readback_required,false) AS "labelReadbackRequired",
        w.label_readback_verified_at AS "verifiedReadbackAt",
        COALESCE(w.identity_state='identified' AND p.state IN ('checked_in','stored') AND
          (w.custody_state IN ('received','stored') OR
            (w.custody_state IN ('outbound','disposed','shipped','dispatched','handed_over') AND
              EXISTS(SELECT 1 FROM inspection_tasks t
                WHERE t.order_line_id=l.id AND t.state IN ('SUBMITTED','QA_APPROVED')
                  AND (t.assignment_id=a.id OR EXISTS(SELECT 1 FROM group_members gm
                    WHERE gm.group_id=t.group_id AND gm.assignment_id=a.id AND gm.order_line_id=l.id))))),false) AS verified,
        statement_timestamp() AS not_after
      FROM orders o
      JOIN order_lines l ON l.order_id=o.id AND l.org_id=o.org_id
      JOIN expected_items e ON e.order_line_id=l.id AND e.in_scope
      LEFT JOIN order_line_item_links a ON a.expected_item_id=e.id AND a.order_line_id=l.id
        AND a.org_id=o.org_id AND a.unlinked_at IS NULL
      LEFT JOIN warehouse_items w ON w.id=a.item_id AND w.org_id=o.org_id
      LEFT JOIN packages p ON p.id=w.package_id AND p.org_id=o.org_id
      WHERE o.id=$1 AND o.paid_at IS NOT NULL
        AND o.state IN ('awaiting_samples','queued','inspecting','qa_review')
        AND EXISTS(SELECT 1 FROM compiled_task_batches b
          WHERE b.order_id=o.id AND b.org_id=o.org_id AND b.status<>'cancelled')
        AND NOT EXISTS(SELECT 1 FROM order_blocks ob WHERE ob.order_id=o.id AND ob.resolved_at IS NULL)`, [id]);
  if (!rows.length || rows.some(r => !r.verified)) return null;
  return verifiedPhysicalReadiness(rows, rows[0]!.not_after);
}
