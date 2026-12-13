import assert from "node:assert/strict";
import { test } from "node:test";
import { decideInspectionBatchDelivery as decide } from "../packages/core/inspection-batch-agreement";

const time = (day: number) => new Date(Date.UTC(2026, 11, day, 9));
const explicit = {mode:"independent_first" as const, allowsPartial:true, confirmedAt:time(4),
  confirmedBy:"actual-customer", revision:1};
const pending = {contractRequiresAll:false, choice:explicit, allArrivedAt:null,
  service:"inspection" as const, dependencyReadyAt:null, observedAt:time(7)};

test("defaults, old double-true payloads, and dangling confirmation are not authority to start a partial batch", () => {
  for (const choice of [null, {...explicit,revision:0}, {...explicit,confirmedAt:null},
    {...explicit,confirmedAt:time(8)}, {...explicit,confirmedBy:null}]) {
    assert.deepEqual(decide({...pending,choice}),{ready:false,reason:"approval_required"});
  }
  assert.deepEqual(decide(pending),{ready:true,via:"customer_authorized_batch",at:time(4)});
  assert.deepEqual(decide({...pending,allArrivedAt:time(6)}),
    {ready:true,via:"customer_authorized_batch",at:time(4)});
  assert.deepEqual(decide({...pending,allArrivedAt:time(3)}),{ready:true,via:"all_arrived",at:time(3)});
});

test("a stored restriction or signed all-cartons condition wins over partial preferences", () => {
  assert.deepEqual(decide({...pending,contractRequiresAll:true}),{ready:false,reason:"waiting_for_all"});
  assert.deepEqual(decide({...pending,choice:{...explicit,allowsPartial:false}}),{ready:false,reason:"waiting_for_all"});
  assert.deepEqual(decide({...pending,choice:{...explicit,mode:"wait_for_all"}}),{ready:false,reason:"waiting_for_all"});
  assert.deepEqual(decide({...pending,contractRequiresAll:true,allArrivedAt:time(6)}),
    {ready:true,via:"all_arrived",at:time(6)});
});

test("comparison members and verified benchmark remain indivisible even with independent consent", () => {
  for (const service of ["compare","reference_match"] as const) {
    assert.deepEqual(decide({...pending,service,allArrivedAt:time(5)}),{ready:false,reason:"dependency_incomplete"});
    assert.deepEqual(decide({...pending,service,dependencyReadyAt:time(5)}),
      {ready:false,reason:"waiting_for_all"});
    assert.deepEqual(decide({...pending,service,allArrivedAt:time(5),dependencyReadyAt:time(6)}),
      {ready:true,via:"all_arrived",at:time(6)});
  }
});
