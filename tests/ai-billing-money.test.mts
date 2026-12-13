import assert from "node:assert/strict";
import test from "node:test";
import { formatAiBillingMinor } from "../app/ai-billing-money";

const en = (english: string, _chinese: string) => english;
const zh = (_english: string, chinese: string) => chinese;
function spaced(display: string) { return display.replace(/\s/g, " "); }

test("USD reserves and actual totals identify major and minor currency units in both locales", () => {
  assert.match(spaced(formatAiBillingMinor(8, "USD", en)), /^USD 0\.08 \(8 US cents\)$/);
  assert.match(spaced(formatAiBillingMinor("5", "USD", zh)), /^USD 0\.05 \(5 美分\)$/);
  assert.match(spaced(formatAiBillingMinor(0, "USD", en)), /^USD 0\.00 \(0 US cents\)$/);
  assert.match(spaced(formatAiBillingMinor(250, "CNY", en)), /^CNY 2\.50 \(250 minor units\)$/);
});

test("unverified, unsafe and malformed monetary inputs do not display as a real zero charge", () => {
  for (const input of [null, undefined, "", "0.2", " ", NaN, Infinity, false, [], {}, -1, Number.MAX_SAFE_INTEGER + 1]) {
    assert.equal(formatAiBillingMinor(input, "USD", en), "—");
  }
  for (const currency of [null, "", "usd", "US", "ZZZ", "BAD CODE"]) assert.equal(formatAiBillingMinor(0, currency, zh), "—");
});

test("large safe integers are formatted to the exact cent", () => {
  assert.match(spaced(formatAiBillingMinor(Number.MAX_SAFE_INTEGER, "USD", en)), /^USD 90,071,992,547,409\.91 /);
});
