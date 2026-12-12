import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { knownLegacyEntry } from "../app/legacy-entry";
import { GET as sample } from "../app/sample-report/route";
import { GET as chineseSample } from "../app/zh/sample-report/route";
import { GET as verification } from "../app/report-verify/[code]/route";
import { GET as ticket } from "../app/support/[id]/route";
import { customerDestination, resolvePortalRoute, withDestination } from "../packages/core/portal-routes";
import { localizePublicPath } from "../packages/core/locale-contract";
import { createEstimateHandoff } from "../app/public-estimate-entry";
import { existingOrderSupportPath, inquiryEntry, PLANNED_INQUIRY_ITEMS } from "../app/public-inquiry-entry";

const old = new Request("http://127.0.0.1/?next=https%3A%2F%2Fexample.invalid&token=synthetic");

test("report guide aliases lead to the same locale-specific public product, without caller data", () => {
  for(const [response,location] of [[sample(),"/report-guide"],[chineseSample(),"/zh/report-guide"]] as const) {
    assert.equal(response.status,308);
    assert.equal(response.headers.get("location"),location);
    assert.equal(response.headers.get("x-robots-tag"),"noindex");
    assert.equal(resolvePortalRoute(location)?.view,"report-guide");
  }
});

test("verification compatibility preserves the exact code without redirecting to an arbitrary origin", async () => {
  assert.equal(knownLegacyEntry("/report-verify/QCW-R27"),true);
  const result=await verification(old,{params:Promise.resolve({code:"QCW-R27"})});
  assert.equal(result.status,308);
  assert.equal(result.headers.get("location"),"/verify/report/QCW-R27");
  assert.equal(result.headers.get("referrer-policy"),"no-referrer");
  for(const code of ["https://example.invalid","../admin","x?token=synthetic",""]) {
    assert.equal((await verification(old,{params:Promise.resolve({code})})).status,404);
  }
});

test("support aliases carry no private content and enter the existing protected customer-case route", async () => {
  const id=randomUUID();
  assert.equal(knownLegacyEntry(`/support/${id}`),true);
  assert.equal(knownLegacyEntry("/support/cases"),false);
  const result=await ticket(old,{params:Promise.resolve({id})});
  assert.equal(result.status,308);
  assert.equal(await result.text(),"");
  assert.equal(result.headers.get("cache-control"),"private, no-store");
  const route=resolvePortalRoute(result.headers.get("location")!);
  assert.equal(route?.area,"customer");
  assert.equal(route?.view,"customer-case");
  assert.equal(route?.id,id);
  assert.equal((await ticket(old,{params:Promise.resolve({id:"../admin"})})).status,404);
});

test("customer after-sales opens the requested order's protected workspace section", () => {
  const route=resolvePortalRoute("/orders/QW-TEST778/after-sales");
  assert.deepEqual(route,{area:"customer",view:"order",id:"QW-TEST778",section:"after-sales"});
  assert.equal(resolvePortalRoute("/orders/not-an-order/after-sales"),undefined);
});

test("PAGE-W09: localized contact intent survives round trips, topic changes and history without forwarding private context", () => {
  const raw=new URLSearchParams("topic=quote&qty=214&mode=advanced&order=QW-TEST778&email=private%40example.invalid&token=secret&next=//outside.invalid&price=12");
  const quote=inquiryEntry(raw);
  assert.equal(quote.search,"?topic=quote&qty=214&mode=advanced");
  assert.equal(quote.quantity,"214");
  const existing=inquiryEntry(raw,"existing");
  assert.equal(existing.search,"?topic=existing");
  assert(!("inquiryType" in existing.topic),"Existing orders do not submit a guest commercial inquiry");
  const entries=[quote,existing,inquiryEntry(raw,"general"),inquiryEntry(raw,"scope"),inquiryEntry(raw,"category")];
  const history:string[]=[];
  for(const intent of entries) {
    let path="/contact"+intent.search;
    for(const language of ["zh-CN","en-US"] as const) {
      const url=new URL(path,old.url);
      path=localizePublicPath(url.pathname,language)+inquiryEntry(url.searchParams).search;
      assert.equal(path,(language==="zh-CN"?"/zh/contact":"/contact")+intent.search);
      assert.equal(resolvePortalRoute(new URL(path,old.url).pathname)?.view,"public-inquiry");
    }
    history.push(path);
  }
  assert.deepEqual(history.reverse().map(path=>inquiryEntry(new URL(path,old.url).searchParams).topic.id),
    ["category","scope","general","existing","quote"]);
  for(const actor of [undefined,"customer"] as const) {
    const path=existingOrderSupportPath(actor);
    assert.equal(path,"/support");
    assert.equal(resolvePortalRoute(path!)?.area,"customer");
    assert.equal(withDestination("/login",customerDestination(path)),"/login?next=%2Fsupport");
  }
  assert.equal(existingOrderSupportPath("staff"),null);
});

test("PAGE-W09: allow only current public category names and bounded quote hints; private fields stay off URLs", () => {
  for(const item of Object.values(PLANNED_INQUIRY_ITEMS)) {
    const parsed=inquiryEntry(new URLSearchParams({topic:"category",item:item.name,order:"QW-TEST778",email:"private@example.invalid"}));
    assert.equal(parsed.item?.nameZh,item.nameZh);
    assert.equal(parsed.search,"?"+new URLSearchParams({topic:"category",item:item.name}));
    assert.equal(inquiryEntry(new URLSearchParams(parsed.search)).item?.name,item.name);
  }
  for(const raw of ["topic=unknown&qty=4","topic=existing&topic=quote","topic=../support","item=QW-TEST778","topic=general&next=//example.invalid"]) {
    const parsed=inquiryEntry(new URLSearchParams(raw));
    assert.equal(parsed.topic.id,"general");
    assert.equal(parsed.search,"");
  }
  for(const raw of ["qty=1&qty=2","mode=no","qty=-1","qty=1e3","qty=100001","qty=Infinity","qty=0","mode=quick&mode=advanced"]) {
    assert.equal(inquiryEntry(new URLSearchParams("topic=quote&"+raw)).search,"?topic=quote");
  }
  for(const raw of ["item=QW-TEST778","item=private%40example.invalid","item=Footwear&item=other","item=Electronics+%26+Battery+Devices"]) {
    assert.equal(inquiryEntry(new URLSearchParams("topic=category&"+raw)).search,"?topic=category");
  }
  const transfer=createEstimateHandoff<string>();
  transfer.stage("zh-CN","visitor:?topic=quote","synthetic draft");
  assert.equal(transfer.take("zh-CN","customer:?topic=quote"),undefined);
  transfer.stage("zh-CN","visitor:?topic=quote","synthetic draft");
  assert.equal(transfer.take("zh-CN","visitor:?topic=quote"),"synthetic draft");
  assert.equal(transfer.take("zh-CN","visitor:?topic=quote"),undefined);
});
