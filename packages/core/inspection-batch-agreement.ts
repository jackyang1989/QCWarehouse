import type { DB } from "../db";
import { one } from "./common";
import { readCurrentSampledReceipt, verifiedPhysicalReadiness, withReadbackLock,
  type PhysicalReadinessEvidence } from "./batch-readiness-evidence";
import { hasDeclaredVariant, matchesDeclaredVariant } from "./commerce-variants";
import { declaredItemTracking } from "./fulfillment-reads";

type Choice = Readonly<{
  mode: "independent_first" | "wait_for_all";
  allowsPartial: boolean;
  revision: number;
  confirmedAt: Date | null;
  confirmedBy: string | null;
}>;

type BatchDeliveryFacts = Readonly<{
  /** A later shipping preference cannot waive an accepted all-cartons term. */
  contractRequiresAll: boolean;
  choice: Choice | null;
  /** Physical receipt and clearance of required parcels/positions, not order.state. */
  allArrivedAt: Date | null;
  /** A comparison set or valid benchmark reservation must be verified as one unit. */
  service: "inspection" | "compare" | "reference_match";
  dependencyReadyAt: Date | null;
  observedAt: Date;
}>;

type ReleaseDecision =
  | { ready: true; via: "all_arrived" | "customer_authorized_batch"; at: Date }
  | { ready: false; reason: "dependency_incomplete" | "waiting_for_all" | "approval_required" };

function actualAt(value: Date | null, observedAt: Date): number | null {
  const result = value?.getTime();
  return typeof result === "number" && Number.isFinite(result) && result <= observedAt.getTime() ? result : null;
}

export function decideInspectionBatchDelivery(facts: BatchDeliveryFacts): ReleaseDecision {
  const allArrived = actualAt(facts.allArrivedAt, facts.observedAt);
  const depends = facts.service !== "inspection";
  const dependency = actualAt(facts.dependencyReadyAt, facts.observedAt);
  if (depends && dependency === null) return { ready: false, reason: "dependency_incomplete" };
  const choice = facts.choice;
  const authorized = actualAt(choice?.confirmedAt ?? null, facts.observedAt);
  const mustWait = facts.contractRequiresAll || depends || choice?.mode === "wait_for_all" || choice?.allowsPartial === false;
  const explicit = !mustWait && choice?.mode === "independent_first" && choice.allowsPartial && choice.confirmedBy &&
    Number.isSafeInteger(choice.revision) && choice.revision >= 1 && authorized !== null;
  // The full shipment can arrive while a truly independent batch is already
  // authorized and locked. Do not retrospectively move its first valid gate.
  if (explicit && (allArrived === null || authorized < allArrived)) {
    return { ready: true, via: "customer_authorized_batch", at: new Date(authorized) };
  }
  if (allArrived !== null) return { ready: true, via: "all_arrived", at: new Date(Math.max(allArrived, dependency ?? allArrived)) };
  return { ready:false, reason:mustWait?"waiting_for_all":"approval_required" };
}

function readOrderDeliveryTerms(db: DB, orderId: string, orgId: string) {
  return one<{
    manual_order: boolean;
    batch_delivery_mode: Choice["mode"] | null;
    allow_partial_batch_inspection: boolean | null;
    batch_choice_revision: number | null;
    batch_choice_at: Date | null;
    batch_choice_by: string | null;
    pending_cartons: boolean;
    last_check_in: Date | null;
    pending_resolved_at: Date | null;
    last_bulk_readback: Date | null;
    observed_at: Date;
  }>(db,`SELECT (o.structured_manual_quote_id IS NOT NULL OR EXISTS (
         SELECT 1 FROM inspection_quotes q WHERE q.order_id=o.id AND q.accepted_at IS NOT NULL
           AND q.id::text=o.submission_snapshot->>'quote_id' AND q.terms_snapshot ? 'manual_request_id'
       )) AS manual_order,
       c.batch_delivery_mode,c.allow_partial_batch_inspection,c.batch_choice_revision,c.batch_choice_at,c.batch_choice_by,
       (COALESCE(c.tracking_pending_declared,false) OR inbound.incomplete OR bulk.incomplete) AS pending_cartons,
       inbound.last_check_in,bulk.last_bulk_readback,c.tracking_pending_resolved_at AS pending_resolved_at,
       statement_timestamp() AS observed_at
     FROM orders o
     LEFT JOIN order_send_items_configs c ON c.order_id=o.id AND c.org_id=o.org_id
     CROSS JOIN LATERAL (
       SELECT COALESCE(bool_or(p.id IS NULL OR p.state NOT IN ('checked_in','stored')
                OR p.unpack_status IS DISTINCT FROM 'contents_mapped'
                OR COALESCE(p.contents_mapped_at,prior.completed_at) IS NULL),false) AS incomplete,
              max(COALESCE(p.contents_mapped_at,prior.completed_at)) AS last_check_in
       FROM advice_orders a
       LEFT JOIN packages p ON p.advice_id=a.advice_id AND p.org_id=a.org_id
       LEFT JOIN LATERAL (
         SELECT min(ev.at) AS completed_at FROM audit_events ev
         WHERE p.contents_mapped_at IS NULL AND ev.entity_type='packages' AND ev.entity_id=p.id
           AND ev.action='unpack_package_with_components' AND ev.after->>'unpack_status'='contents_mapped'
       ) prior ON true
       LEFT JOIN tracking_records t ON t.advice_id=a.advice_id AND t.org_id=a.org_id
         AND t.direction='inbound' AND t.closed_at IS NULL
       WHERE a.order_id=o.id AND a.org_id=o.org_id
         AND NOT EXISTS(
           SELECT 1 FROM scope_revisions r
           JOIN order_lines dropped_line ON dropped_line.order_id=o.id AND dropped_line.org_id=o.org_id
             AND dropped_line.id::text=r.proposed_snapshot->>'order_line_id'
           JOIN expected_items e ON e.order_line_id=dropped_line.id AND NOT e.in_scope
             AND e.id::text=r.proposed_snapshot->>'dropped_expected_item_id'
           WHERE r.order_id=o.id AND r.accepted_at IS NOT NULL AND r.accepted_by IS NOT NULL
             AND r.proposed_snapshot->>'conversion'='three_to_two'
             AND (${declaredItemTracking}=t.tracking_norm OR EXISTS(
               SELECT 1 FROM audit_events ev WHERE ev.entity_type='package_advices'
                 AND ev.entity_id=a.advice_id AND ev.action='declare_late_comparison_parcel'
                 AND ev.after->>'scope_revision_id'=r.id::text))
             AND NOT EXISTS(SELECT 1 FROM order_lines retained
               JOIN expected_items e ON e.order_line_id=retained.id AND e.in_scope
               WHERE retained.order_id=o.id AND retained.org_id=o.org_id AND ${declaredItemTracking}=t.tracking_norm))
     ) inbound
     CROSS JOIN LATERAL (
       SELECT COALESCE(bool_or(verified.units<g.expected_inbound_qty),false) AS incomplete,
              max(verified.last_verified) AS last_bulk_readback
       FROM commerce_service_groups g
       CROSS JOIN LATERAL (
         SELECT count(*) AS units,max(greatest(w.identified_at,
           CASE WHEN w.label_readback_required THEN w.label_readback_verified_at END)) AS last_verified
         FROM warehouse_items w
         JOIN identification_batches ib ON ib.id=w.identification_batch_id
           AND ib.org_id=w.org_id AND ib.order_id=o.id AND ib.service_group_id=g.id
         JOIN packages p ON p.id=w.package_id AND p.org_id=w.org_id AND p.state IN ('checked_in','stored')
         WHERE w.org_id=o.org_id AND w.service_group_id=g.id AND w.item_kind='physical_unit'
           AND w.identity_state='identified' AND w.identified_at IS NOT NULL
           AND (NOT COALESCE(w.label_readback_required,false) OR w.label_readback_verified_at>=w.identified_at)
       ) verified
       WHERE g.converted_order_id=o.id AND g.org_id=o.org_id AND g.is_full_batch_inbound
     ) bulk
     WHERE o.id=$1 AND o.org_id=$2`,[orderId,orgId]);
}

// Legacy automatic READY generation is a whole-order action. A paid
// independent batch may only take the scoped compiler path, not this fallback.
export async function canQueueOrderAfterLegacyReceipt(db: DB, orderId: string, orgId: string) {
  const facts = await readOrderDeliveryTerms(db,orderId,orgId);
  return !facts.pending_cartons;
}

// A full-bulk order can deliberately defer assignment until its accepted
// sampling plan compiles. Two fully identified sibling groups must not wait
// for each other to write links. Only current, physically verified locked
// ordinary selections may prove these otherwise unbound positions.
async function readReceiptWithLockedBulk(db: DB, orderId: string, orgId: string, lock: boolean): Promise<Date|null> {
  type Position = PhysicalReadinessEvidence & {
    id:string; line_id:string; group_id:string|null; bulk:boolean; item_id:string|null;
    declared_fields:Record<string,unknown>; verified:boolean; observed_at:Date;
  };
  type Candidate = PhysicalReadinessEvidence & {
    line_id:string; expected_item_id:string|null; item_id:string; actual_attributes:Record<string,unknown>;
  };
  const positionRows = () => db.query<Position>(`SELECT e.id,l.id AS line_id,g.id AS group_id,
      COALESCE(g.is_full_batch_inbound AND st.code='inspection',false) AS bulk,w.id AS item_id,e.declared_fields,
      COALESCE(w.identity_state='identified' AND w.custody_state IN ('received','stored')
        AND p.state IN ('checked_in','stored'),false) AS verified, w.received_at AS "receivedAt",
      w.identified_at AS "identifiedAt", COALESCE(w.label_readback_required,false) AS "labelReadbackRequired",
      w.label_readback_verified_at AS "verifiedReadbackAt",statement_timestamp() AS observed_at
    FROM orders o JOIN order_lines l ON l.order_id=o.id AND l.org_id=o.org_id
    JOIN service_offers so ON so.id=l.offer_id JOIN service_types st ON st.id=so.service_type_id
    JOIN expected_items e ON e.order_line_id=l.id AND e.in_scope
    LEFT JOIN commerce_service_groups g ON g.id::text=l.options->>'service_group_id' AND g.org_id=o.org_id
      AND g.converted_order_id=o.id
    LEFT JOIN order_line_item_links a ON a.order_line_id=l.id AND a.org_id=o.org_id
      AND a.expected_item_id=e.id AND a.unlinked_at IS NULL
    LEFT JOIN warehouse_items w ON w.id=a.item_id AND w.org_id=o.org_id
    LEFT JOIN packages p ON p.id=w.package_id AND p.org_id=o.org_id
    WHERE o.id=$1 AND o.org_id=$2 AND o.paid_at IS NOT NULL
      AND NOT EXISTS(SELECT 1 FROM order_blocks ob WHERE ob.order_id=o.id AND ob.resolved_at IS NULL)`,[orderId,orgId]);
  let {rows: positions} = await positionRows();
  const missing = positions.filter(p=>!p.item_id);
  if (!missing.length || missing.some(p=>!p.bulk || !p.group_id) ||
      positions.some(p=>p.item_id && !p.verified)) return null;
  const lineIds = [...new Set(missing.map(p=>p.line_id))];
  const candidates = () => db.query<Candidate>(`SELECT sp.order_line_id AS line_id,spi.expected_item_id,
      w.id AS item_id,w.actual_attributes,w.received_at AS "receivedAt",w.identified_at AS "identifiedAt",
      COALESCE(w.label_readback_required,false) AS "labelReadbackRequired",
      w.label_readback_verified_at AS "verifiedReadbackAt"
    FROM sampling_plan_versions sp JOIN sampling_plan_items spi ON spi.plan_version_id=sp.id
    JOIN order_lines l ON l.id=sp.order_line_id AND l.order_id=sp.order_id AND l.org_id=sp.org_id
      AND l.options->>'service_group_id'=sp.service_group_id::text
    JOIN warehouse_items w ON w.id=spi.warehouse_item_id AND w.org_id=sp.org_id
      AND w.service_group_id=sp.service_group_id
    JOIN identification_batches ib ON ib.id=w.identification_batch_id AND ib.org_id=sp.org_id
      AND ib.order_id=sp.order_id AND ib.order_line_id=sp.order_line_id AND ib.service_group_id=sp.service_group_id
    JOIN packages p ON p.id=w.package_id AND p.org_id=sp.org_id AND p.state IN ('checked_in','stored')
    WHERE sp.order_id=$1 AND sp.org_id=$2 AND sp.order_line_id=ANY($3::uuid[]) AND sp.status='locked'
      AND spi.selection_role IN ('selected_for_inspection','replacement_in')
      AND w.item_kind='physical_unit' AND w.identity_state='identified' AND w.custody_state IN ('received','stored')
      AND NOT EXISTS(SELECT 1 FROM order_line_item_links a WHERE a.item_id=w.id AND a.unlinked_at IS NULL)
    ORDER BY w.id ${lock?"FOR SHARE OF sp,spi,w NOWAIT":""}`,[orderId,orgId,lineIds]);
  const {rows: candidatesNow} = lock ? await withReadbackLock(candidates) : await candidates();
  if (lock) {
    await withReadbackLock(() => db.query(`SELECT id FROM warehouse_items WHERE org_id=$1 AND id=ANY($2::uuid[])
      ORDER BY id FOR SHARE NOWAIT`,[orgId,positions.flatMap(p=>p.item_id?[p.item_id]:[])]));
    positions = (await positionRows()).rows;
  }
  if (candidatesNow.length !== missing.length ||
      new Set(candidatesNow.map(c=>c.item_id)).size !== candidatesNow.length ||
      positions.length === 0 || positions.some(p=>p.item_id && !p.verified)) return null;

  const unused = new Map(candidatesNow.map(c=>[c.item_id,c]));
  const requiredEvidence:PhysicalReadinessEvidence[] = positions.filter(p=>p.item_id);
  const nowMissing = positions.filter(p=>!p.item_id);
  for (const position of nowMissing) {
    const exact = [...unused.values()].filter(c=>c.line_id===position.line_id && c.expected_item_id===position.id);
    if (exact.length > 1) return null;
    const physical = exact[0] ?? (!hasDeclaredVariant(position.declared_fields)
      ? [...unused.values()].find(c=>c.line_id===position.line_id && c.expected_item_id===null) : undefined);
    if (!physical || !matchesDeclaredVariant(position.declared_fields,physical.actual_attributes)) return null;
    unused.delete(physical.item_id);
    requiredEvidence.push(physical);
  }
  if (unused.size) return null;
  return verifiedPhysicalReadiness(requiredEvidence,positions[0]!.observed_at);
}

export async function readInspectionBatchDelivery(
  db: DB,
  orderId: string,
  orgId: string,
  service: BatchDeliveryFacts["service"],
  dependencyReadyAt: Date | null,
) {
  const readTerms = () => readOrderDeliveryTerms(db,orderId,orgId);
  const currentReceiptAt = async (lock: boolean) => await readCurrentSampledReceipt(db,orderId,lock)
    ?? await readReceiptWithLockedBulk(db,orderId,orgId,lock);
  let facts = await readTerms();
  let currentReceipt = facts.pending_cartons ? null : await currentReceiptAt(false);
  if (currentReceipt) {
    // Pre-existing receipt timestamps are not permission: a label can have
    // been voided or a new position added. Recheck current scoped evidence.
    await withReadbackLock(() => db.query(`SELECT p.id FROM advice_orders a
      JOIN packages p ON p.advice_id=a.advice_id AND p.org_id=a.org_id
      WHERE a.order_id=$1 AND a.org_id=$2 ORDER BY p.id FOR SHARE OF p NOWAIT`,[orderId,orgId]));
    currentReceipt = await currentReceiptAt(true);
    facts = await readTerms();
  }
  const allArrivedAt = !facts.pending_cartons && currentReceipt
    ? new Date(Math.max(currentReceipt.getTime(),facts.last_check_in?.getTime()??-Infinity,
      facts.pending_resolved_at?.getTime()??-Infinity,
      facts.last_bulk_readback?.getTime()??-Infinity)) : null;
  const choice = facts.batch_delivery_mode === null
    ? null
    : {mode:facts.batch_delivery_mode, allowsPartial:facts.allow_partial_batch_inspection===true,
      revision:facts.batch_choice_revision??0, confirmedAt:facts.batch_choice_at, confirmedBy:facts.batch_choice_by};
  const decision=decideInspectionBatchDelivery({
    // Legacy manual quotes have prose terms, not a separately signed per-batch
    // choice. Their waiting condition cannot be removed by a shipping preference.
    contractRequiresAll:facts.manual_order, choice, allArrivedAt, service,
    dependencyReadyAt, observedAt:facts.observed_at,
  });
  return { ...decision, allArrivedAt };
}
