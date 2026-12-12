import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { knownLegacyEntry } from "../app/legacy-entry";
import { GET as sample } from "../app/sample-report/route";
import { GET as chineseSample } from "../app/zh/sample-report/route";
import { GET as verification } from "../app/report-verify/[code]/route";
import { GET as ticket } from "../app/support/[id]/route";
import { resolvePortalRoute } from "../packages/core/portal-routes";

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
