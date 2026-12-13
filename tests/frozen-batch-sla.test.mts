import assert from "node:assert/strict";
import { test } from "node:test";
import { resolveFrozenLineSlaDays as resolve, type FrozenSlaLine } from "../packages/core/frozen-batch-sla";

const a: FrozenSlaLine = Object.freeze({
  id: "line-a", serviceGroupId: "group-a", offerId: "offer", templateVersionId: "version",
  categoryId: "apparel", serviceType: "inspection", quantity: 4,
});
const b = Object.freeze({ ...a, id: "line-b", serviceGroupId: "group-b" });
const compare = Object.freeze({ ...a, id: "line-c", serviceGroupId: null, serviceType: "compare",
  offerId: "comparison", templateVersionId: "comparison-version", quantity: 3 });
const cart = Object.freeze({
  order_line_id: a.id, service_group_id: a.serviceGroupId, offer_id: a.offerId,
  template_version_id: a.templateVersionId, category_id: a.categoryId, quantity: 4, business_days: 7,
});
const manual = Object.freeze({
  order_line_id: b.id, service_group_id: b.serviceGroupId, offer_id: b.offerId,
  template_version_id: b.templateVersionId, service_code: b.serviceType, quantity: 4, business_days: 11,
});

test("T13/T31: adjacent lines of the same service keep distinct frozen promises in either order", () => {
  for (const rows of [Object.freeze([cart, manual]), Object.freeze([manual, cart])]) {
    for (const lines of [Object.freeze([a, b]), Object.freeze([b, a])]) {
      assert.equal(resolve(rows, a, lines), 7);
      assert.equal(resolve(rows, b, lines), 11);
    }
  }
  const amended = { ...a, quantity: 2 };
  assert.equal(resolve([cart, manual], amended, [amended, b]), 7);
  assert.equal(resolve([{ order_line_id: a.id, business_days: 180 }], a, [a]), 180);
});

test("a unique group may identify an unnumbered row, never a crossed or duplicated line", () => {
  const group = { service_group_id: a.serviceGroupId, business_days: 9 };
  assert.equal(resolve([manual, group], a, [a, b]), 9);
  assert.equal(resolve([group], a, [a, { ...b, serviceGroupId: a.serviceGroupId }]), null);
  for (const rows of [
    [cart, cart], [group, group], [cart, group], [cart, { ...cart, business_days: 2 }],
    [{ ...cart, order_line_id: b.id }], [{ ...cart, service_group_id: b.serviceGroupId }],
    [cart, { ...manual, service_group_id: a.serviceGroupId }], [cart, { ...manual, order_line_id: a.id }],
    [{ ...group, order_line_id: null }], [{ ...group, order_line_id: "" }],
    [manual, { service_code: "inspection", quantity: 4, business_days: 6 }],
  ]) assert.equal(resolve(rows, a, [a, b]), null);
});

test("a matching ID cannot overrule a contradictory service, offer, category or template", () => {
  for (const change of [
    { offer_id: "other" }, { template_version_id: "other" }, { category_id: "other" },
    { service_code: "compare" }, { service_type: "compare" }, { service_code: null },
    { service_code: "inspection", service_type: "reference_match" }, { offer_id: 7 },
    { service_group_id: null }, { quantity: "4" }, { quantity: 0 },
  ]) assert.equal(resolve([{ ...cart, ...change }], a, [a]), null);
  assert.equal(resolve([cart], a, []), null);
  assert.equal(resolve([cart], a, [b]), null);
  assert.equal(resolve([cart], a, [a, a]), null);
  assert.equal(resolve([cart], a, [{ ...a, templateVersionId: "other" }]), null);
});

test("a keyed three-piece comparison cannot assign its deadline to two pieces without the proven original scope", () => {
  const three = { order_line_id: compare.id, offer_id: compare.offerId, quantity: 3, business_days: 4 };
  const two = { ...compare, quantity: 2 };
  assert.equal(resolve([three], two, [two]), null);
  assert.equal(resolve([three], compare, [compare]), 4);
  assert.equal(resolve([{ ...three, quantity: 2 }], two, [two]), 4);
});

test("missing, ambiguous or malformed deadlines never coerce, clamp or borrow another duration", () => {
  for (const days of [0, -1, 1.5, "5", true, null, undefined, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1]) {
    assert.equal(resolve([manual, { ...cart, business_days: days }], a, [a, b]), null);
  }
  for (const input of [null, undefined, "bad", {}, [], [null], [4], [[]], [{}], [{ order_line_id: a.id }],
    [{ business_days: 7 }], [{ ...cart, order_line_id: undefined }], [manual]]) {
    assert.equal(resolve(input, a, [a]), null);
  }
  assert.equal(resolve([{ ...cart, business_days: 181 }], a, [a]), 181, "Do not apply today's quote cap to a frozen line");
});

test("a single unkeyed historical line needs the original service or offer", () => {
  const old = { service_code: "inspection", business_days: 5, quantity: 4 };
  assert.equal(resolve([old], a, [a]), 5);
  assert.equal(resolve([{ offer_id: a.offerId, business_days: 180 }], a, [a]), 180);
  assert.equal(resolve([{ ...old, quantity: 8 }], a, [a]), null);
  assert.equal(resolve([{ ...old, service_code: "compare" }], a, [a]), null);
  assert.equal(resolve([{ ...old, offer_id: "wrong" }], a, [a]), null);
  assert.equal(resolve([{ ...old, order_line_id: b.id }], a, [a]), null);
  assert.equal(resolve([{ ...old, service_group_id: b.serviceGroupId }], a, [a]), null);
  assert.equal(resolve([old], a, [a, b]), null);
});

const supplierA = { ...a, serviceGroupId: null };
const supplierB = { ...b, serviceGroupId: null };
const aggregate = Object.freeze({ service_code: "inspection", business_days: 3, quantity: 8 });
const comparison = Object.freeze({ service_code: "compare", business_days: 4, quantity: 3 });

test("T43-2: prove the old 8 = 4 + 4 supplier aggregate separately from the three-piece comparison", () => {
  for (const frozen of [[aggregate, comparison], [comparison, aggregate]]) {
    const lines = [compare, supplierB, supplierA];
    assert.equal(resolve(frozen, supplierA, lines), 3);
    assert.equal(resolve(frozen, supplierB, lines), 3);
    assert.equal(resolve(frozen, compare, lines), 4);
  }
});

test("legacy aggregation requires complete and homogeneous evidence, not a first-by-service match", () => {
  for (const patch of [{ offerId: "another" }, { templateVersionId: "another" }, { categoryId: "another" },
    { quantity: 5 }, { quantity: 0 }]) {
    assert.equal(resolve([aggregate, comparison], supplierA, [supplierA, { ...supplierB, ...patch }, compare]), null);
  }
  for (const rows of [
    [aggregate], [aggregate, aggregate], [aggregate, comparison, comparison],
    [{ ...aggregate, quantity: 7 }, comparison], [{ ...aggregate, quantity: undefined }, comparison],
    [{ ...aggregate, offer_id: "wrong" }, comparison], [aggregate, { ...comparison, service_code: "inspection" }],
    [aggregate, { ...comparison, order_line_id: compare.id }], [aggregate, { ...comparison, business_days: 0 }],
  ]) assert.equal(resolve(rows, supplierA, [supplierA, supplierB, compare]), null);
});
