import assert from "node:assert/strict";
import { test } from "node:test";
import {
  billingStatementHref, billingStatementRowId, ownedBillingStatementTarget,
} from "../app/billing-statement-navigation";

const id = "84420c6e-ffb1-4683-8aaf-7b6bb36771fe";
const otherId = "db37fdc8-6ceb-40af-833f-87c4ac3884ee";
const reference = "STM-F0A0658F-7";
const ownRows = [
  { id: otherId, statement_no: "STM-F0A0658F-8" },
  { id, statement_no: reference },
];

test("UX-C08: a bill-sourced case links back to the exact authorized statement row", () => {
  assert.equal(billingStatementHref(reference), "/account/billing?statement=STM-F0A0658F-7");
  assert.equal(ownedBillingStatementTarget(reference, ownRows), billingStatementRowId(id));
  assert.notEqual(ownedBillingStatementTarget(reference, ownRows), billingStatementRowId(otherId));
});

test("UX-C08: a missing or invalid statement never selects a neighboring bill", () => {
  for (const value of [null, "", "STM-OTHER-ORG", "STM-F0A0658F", "STM-F0A0658F-7&select=first", "#billing-statement"]) {
    assert.equal(ownedBillingStatementTarget(value, ownRows), undefined);
  }
  assert.equal(ownedBillingStatementTarget(reference, [{ id: "different-element", statement_no: reference }]), undefined);
  assert.equal(ownedBillingStatementTarget(reference, [...ownRows, { id: otherId, statement_no: reference }]), undefined);
  assert.equal(billingStatementHref("STM-A#id"), null);
});
