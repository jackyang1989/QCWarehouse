import {hasInstructionTarget, instructionModules, type InstructionScope} from "../packages/core/instruction-scope";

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
    (instruction.service_group_id?spec.service_group_id===instruction.service_group_id:
      !instruction.target_scope_type||!spec.service_group_id));
}

export function linesForInstruction(lines:Row[],items:Row[],scope:string) {
  return lines.filter(line=>{
    if(!line.id||!items.some(item=>item.id&&item.order_line_id===line.id&&item.in_scope===true)) return false;
    switch(scope) {
      case "order_line":
      case "expected_item": return true;
      case "service_group": return !!line.options?.service_group_id;
      case "comparison_group": return ["compare","reference_match"].includes(line.service);
      case "module": return instructionModules(line.attributes).length>0;
      default: return false;
    }
  });
}

// Rebuild from currently visible order data, not a previously loaded selection.
// Do not silently fall back to the order if an item, line or module disappeared.
export function instructionTarget(lines:Row[],items:Row[],selection:InstructionScope):InstructionScope|null {
  if(!hasInstructionTarget(selection)) return null;
  const line=linesForInstruction(lines,items,selection.target_scope_type).find(l=>l.id===selection.order_line_id);
  if(selection.target_scope_type!=="order"&&!line) return null;
  if(selection.service_group_id&&selection.service_group_id!==line?.options?.service_group_id) return null;
  if(selection.target_module_code&&!instructionModules(line?.attributes).includes(selection.target_module_code)) return null;
  if((selection.expected_item_id||selection.target_sku_ref)&&!items.some(item=>item.id&&item.in_scope===true&&
     (!line||item.order_line_id===line.id)&&(!selection.expected_item_id||selection.expected_item_id===item.id)&&
     (!selection.target_sku_ref||selection.target_sku_ref===item.declared_fields?.sku_code?.trim()))) return null;
  return selection;
}

export function missingComparisonPosition(detail:Row|undefined,scope:Row|undefined) {
  const exc=detail?.exception;
  if(!detail?.order?.id||!scope||!exc||exc.order_id!==detail.order.id||
     !["open","waiting_customer","waiting_internal"].includes(exc.state??exc.status)||
     detail.order.state!=="awaiting_samples"||scope.order?.state!==detail.order.state||
     scope.order.id!==detail.order.id||scope.order.revision!==detail.order.revision||!Array.isArray(scope.positions)) return;
  const kind=exc.exception_type??exc.details?.exception_type??exc.details?.discrepancy_type??exc.details?.discrepancy_kind;
  if(!["shortage","shortage_confirmed"].includes(kind)) return;
  const compare=scope.positions.filter((p:Row)=>p.id&&p.in_scope===true&&p.service==="compare");
  if(compare.length!==3||!compare[0].line_id||compare.some((p:Row)=>p.line_id!==compare[0].line_id)) return;
  const missing=compare.filter((p:Row)=>!p.item_id);
  if(missing.length!==1||exc.details?.expected_item_id&&exc.details.expected_item_id!==missing[0].id) return;
  // A shortage on a different order line must not be converted by inference.
  if(!exc.details?.expected_item_id&&scope.positions.some((p:Row)=>p.in_scope&&p.line_id!==compare[0].line_id)) return;
  return missing[0];
}
