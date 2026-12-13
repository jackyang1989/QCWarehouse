// The shipment (s), pass and batch are immutable references for a signed
// handoff. Never infer collection from a booking, today's policy or a missing
// waybill. All identifiers below are SQL aliases/parameters from static queries.
type OrgExpression="b.org_id"|"db.org_id"|"$2";
function signedHandoff(s:"s",org:OrgExpression) {
  return `from outbound_pickup_handoffs h
    join outbound_pickup_passes p on p.id=h.pass_id and p.carton_id=h.carton_id and p.action='issue'
    join outbound_pickup_appointments a on a.id=p.appointment_id and a.job_id=p.job_id and a.customer_id=p.customer_id
    where h.shipment_id=${s}.id and h.pass_id=${s}.pickup_pass_id and h.signature_confirmed and h.identity_checked
      and a.batch_id=${s}.batch_id and a.org_id=${org} and h.handed_at=${s}.shipped_at`;
}

// Only verified walk-in collections need no carrier delivery. Conflicting or
// missing proof never removes an in-transit obligation.
export function verifiedOnSiteSql(s:"s",org:OrgExpression) {
  return `(${s}.pickup_pass_id is not null and ${s}.carrier_code is null and ${s}.tracking_norm is null
    and exists(select 1 ${signedHandoff(s,org)} and a.channel in ('forwarder_pickup','customer_self_pickup'))
    and not exists(select 1 from tracking_records tr where tr.shipment_id=${s}.id and tr.closed_at is null))`;
}

// All reads scope the dispatch batch (b) to the caller's organization. The
// handoff's UNIQUE shipment_id prevents unmatched or duplicate receipts.
export const customerShipmentReceiptJoin=`left join lateral (
  select a.channel,jsonb_build_object('channel',a.channel,'signed_at',h.handed_at,'item_count',h.counted_items) receipt
  ${signedHandoff("s","b.org_id")} and s.batch_id=b.id
) signed_pickup on true`;

// Use the same open, organization-scoped record as the tracking detail endpoint.
// A customer's courier can have a real waybill. A walk-in handoff cannot.
const trackingAvailable=`(s.shipped_at is not null and s.tracking_norm is not null
  and (s.pickup_pass_id is null or signed_pickup.channel is not distinct from 'customer_courier_pickup')
  and exists(select 1 from tracking_records tr where tr.shipment_id=s.id and tr.org_id=b.org_id and tr.closed_at is null))`;
export const customerShipmentReceiptFields=`signed_pickup.receipt as pickup_receipt,${trackingAvailable} as tracking_available`;
export const customerShipmentReceiptJson=`'pickup_receipt',signed_pickup.receipt,'tracking_available',${trackingAvailable}`;
