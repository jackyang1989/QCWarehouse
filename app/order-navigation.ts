import { orderSections } from "../packages/core/portal-routes";

// Return links contain reconstructed filters, never an href supplied by a client.
type Search = Pick<URLSearchParams, "getAll">;
const states = new Set(["draft","awaiting_payment","awaiting_samples","samples_ready","queued",
  "inspecting","qa_review","report_ready","action_pending","closed","on_hold","cancelled"]);
function single(search:Search,key:string) {
  const values=search.getAll(key);
  return values.length===1?values[0]:"";
}
function stateOf(search:Search) {
  const state=single(search,"state");
  return states.has(state)?state:"";
}
export function fromOrders(search:Search) {
  const value=single(search,"from_orders");
  return new URLSearchParams(value.length<=1200?value:"");
}
export function customerOrderQuery(search:Search) {
  const params=new URLSearchParams();
  const q=single(search,"q").trim(), state=stateOf(search), page=single(search,"page");
  // Number, tracking and SKU searches only; do not forward a pasted address,
  // checkout URL, email or nested query string to a different page.
  if(/^[\p{L}\p{N}][\p{L}\p{N}._ +/\-]{0,67}$/u.test(q)) params.set("q",q);
  if(state) params.set("state",state);
  if(/^[1-9]\d{0,4}$/.test(page)&&Number(page)<=10000) params.set("page",page);
  return params.toString();
}
export function orderNumberFrom(search:Search,key="from_order") {
  const id=single(search,key);
  return /^QW-?[A-Z0-9]{4,16}$/.test(id)?id:"";
}
export function customerLinks(number:string,rawFilters:string) {
  const filters=customerOrderQuery(new URLSearchParams(rawFilters));
  const base="/orders/"+encodeURIComponent(number);
  const suffix=filters?"?from_orders="+encodeURIComponent(filters):"";
  const scoped=new URLSearchParams({reference:number,exact_order:"1"});
  const origin=new URLSearchParams({from_order:number});
  if(filters) {
    scoped.set("from_orders",filters);
    origin.set("from_orders",filters);
  }
  return {
    list:"/orders"+(filters?"?"+filters:""),
    detail:base+suffix,
    businessReports:"/reports?"+scoped,
    legacyReport:base+"/report"+suffix,
    onOrder(path:string) {
      if(path.startsWith(base+"/")) {
        const section=path.slice(base.length+1);
        if(Object.hasOwn(orderSections,section)||/^report\/versions\/[1-9]\d*$/.test(section)) return path+suffix;
      }
      if(path.startsWith(base+"#scope-")&&/^#scope-[a-f\d-]{36}$/i.test(path.slice(base.length)))
        return base+suffix+path.slice(base.length);
      return base+suffix;
    },
    parcel:(id:string)=>"/parcels/"+encodeURIComponent(id)+"?"+origin,
    item:(code:string)=>"/items?item="+encodeURIComponent(code)+"&"+origin,
  };
}
export function scopedReportOrder(search:Search) {
  return single(search,"exact_order")==="1"?orderNumberFrom(search,"reference"):"";
}
export function isPublishedOrderReport(row:Record<string,unknown>,order:string) {
  const latest=row.latest_release as {release_id?:unknown;published_at?:unknown}|undefined;
  return !!order&&row.order_public_no===order&&!!latest?.release_id&&!!latest.published_at&&
    ["valid","under_revision","closed_with_limitations","superseded"].includes(String(row.release_lifecycle_status));
}
function dateOnly(raw:string) {
  if(!/^\d{4}-\d{2}-\d{2}$/.test(raw)) return "";
  const d=new Date(raw);
  return Number.isFinite(d.getTime())&&d.toISOString().startsWith(raw)?raw:"";
}
function staffCursor(raw:string) {
  if(!/^[A-Za-z0-9_-]{1,512}$/.test(raw)) return "";
  try {
    const value=JSON.parse(atob(raw.replace(/-/g,"+").replace(/_/g,"/")));
    const {at,id,filter}=value;
    // The staff API checks the binding to the current filters. Only propagate
    // cursors in its actual canonical format, not arbitrary encoded state.
    if(typeof at==="string"&&/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{6}Z$/.test(at)&&dateOnly(at.slice(0,10))&&Number.isFinite(Date.parse(at))&&
      typeof id==="string"&&/^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/i.test(id)&&
      typeof filter==="string"&&/^[a-f\d]{64}$/.test(filter)&&
      btoa(JSON.stringify({at,id,filter})).replace(/\+/g,"-").replace(/\//g,"_").replace(/=+$/,"")===raw) return raw;
  } catch { /* A malformed cursor cannot be a return target. */ }
  return "";
}
export function staffOrderQuery(search:Search) {
  const params=new URLSearchParams();
  const query=single(search,"query").trim(),state=stateOf(search),test=single(search,"test");
  const from=dateOnly(single(search,"from")),to=dateOnly(single(search,"to"));
  // Typed email searches still work in the queue; never copy contact details
  // or a cursor dependent on them into the order URL.
  const waybillOrOrder=/^[A-Z0-9-]{5,64}$/i.test(query.replace(/ /g,""));
  const receivingTag=/^@(QCW-?[A-Z0-9]{4,12}|[0-9]{5,8})@$/i.test(query);
  if(waybillOrOrder||receivingTag) params.set("query",query);
  if(state) params.set("state",state);
  if(single(search,"exception")==="1") params.set("exception","1");
  if(test==="production"||test==="test"||test==="all") params.set("test",test);
  if(!from||!to||from<=to) {
    if(from) params.set("from",from);
    if(to) params.set("to",to);
  }
  const cursor=staffCursor(single(search,"cursor"));
  if(cursor&&["query","state","test","from","to","exception"].every(k=>
      search.getAll(k).length<=1&&(params.get(k)??"")===single(search,k))) params.set("cursor",cursor);
  return params;
}
export function staffTrackerRef(order:string,advice:string|null,tracker:string) {
  return `tracker:${order}:${advice??"-"}:${tracker}`;
}
