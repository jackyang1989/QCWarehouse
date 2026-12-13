type Row=Record<string,any>;
const pendingOrder=(state:string)=>state==="awaiting_samples"||state==="on_hold";
export function isOpenSample(position:Row,orderState:string) {
  return pendingOrder(orderState)&&position.in_scope===true&&!!position.item_id&&position.mismatch_pending===true;
}

// Do not infer the subject of an exception from the only remaining mismatch
// on the order. Other tickets and prior decisions are still available to read.
export function linkedMismatch(detail:Row|undefined,scope:Row|undefined) {
  const exc=detail?.exception;
  if(!detail?.order?.id||!scope||!exc||detail.kind!=="ticket"||exc.category!=="receipt_mismatch"||
     !["open","waiting_customer","waiting_internal"].includes(exc.state)||
     exc.order_id!==detail.order.id||scope.order?.id!==detail.order.id||
     scope.order.revision!==detail.order.revision||!Array.isArray(scope.positions)) return undefined;
  const matched=scope.positions.filter((p:Row)=>isOpenSample(p,scope.order.state)&&
    p.id===exc.details?.expected_item_id&&p.item_id===exc.details?.item_id);
  return matched.length===1?matched[0]:undefined;
}

export function orderActionTarget(row:Row) {
  const prefix:Record<string,string>={parcel_discrepancy:"parcel-discrepancy",sample_mismatch:"sample-mismatch",instruction:"instruction"};
  if(!Object.hasOwn(prefix,row.kind)) return null;
  if(!/^QW-?[A-Z0-9]{4,16}$/.test(row.order_public_no)||!/^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/i.test(row.id))
    return "/actions";
  return "/orders/"+row.order_public_no+"#"+prefix[row.kind]+"-"+row.id;
}

export function instructionChargeIsOpen(row:Row) {
  return row.status==="awaiting_payment"&&row.charge_payment_state==="open"&&!!row.supplemental_charge_item_id&&
    Number.isSafeInteger(row.charge_quote_revision)&&row.charge_quote_revision>0&&
    !row.charge_voided_at&&!row.charge_paid_payment_id&&!row.payment_confirmed_at;
}

export function confirmedInstructionSpecs(specs:unknown,orderId:string,instruction:Row):Row[] {
  if(!Array.isArray(specs)) return [];
  return specs.filter(spec=>spec?.status==="confirmed"&&spec.order_id===orderId&&
    (!instruction.service_group_id||spec.service_group_id===instruction.service_group_id));
}
