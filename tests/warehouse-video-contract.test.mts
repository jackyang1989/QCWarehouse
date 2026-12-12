import assert from "node:assert/strict";
import { test } from "node:test";
import { commercialVideoDeliveries, freezeCommercialVideos, matchingVideoStation, qualifyVideoRoute,
  videoProbeCoversTier, type CommercialVideoSlot, type CommercialVideoSpec } from "../packages/core/commercial-video";

// Arithmetic / contract fixtures only. They never enter the hardware verification registry.
const tier: CommercialVideoSpec = {
  max_duration_sec: 30, min_width: 1920, min_height: 1080, max_size_bytes: 1_000_000, max_clips: 2, mime: "video/mp4",
};
const intake = { warehouse_id: "A", warehouse_address_id: "receiving-A" };
const candidate = {
  warehouse_id: "A", workstation_id: "station-X", device_id: "camera-Y", auth_generation: 4,
  verification_id: "attempt-01", original_sha256: "a".repeat(64), width: 1080, height: 1920, duration_ms: 30_000, size_bytes: 900_000,
};
const route = qualifyVideoRoute(intake, "fixture", tier, [candidate])!;

test("QC-AUD-009: a proof must cover the whole commissioned tier at the same warehouse", () => {
  assert.ok(videoProbeCoversTier(candidate, tier));
  for (const changed of [{ duration_ms: 29_999 }, { width: 1079 }, { height: 1919 }, { size_bytes: 1_000_001 },
    { size_bytes: 0 }, { duration_ms: NaN }, { warehouse_id: "B" }]) {
    assert.equal(qualifyVideoRoute(intake,"fixture",tier,[{ ...candidate, ...changed }]),null);
  }
  assert.equal(qualifyVideoRoute(intake,"fixture",tier,[]),null);
  assert.equal(qualifyVideoRoute(intake,"fixture",{ ...tier,max_duration_sec: 31 },[candidate]),null);
  assert.deepEqual(qualifyVideoRoute(intake,"fixture",tier,[candidate,candidate]),route);
  assert.doesNotMatch(JSON.stringify(route),/station-X|camera-Y|attempt-01/);
  assert.throws(() => freezeCommercialVideos(tier,2,["one"],route), {code:"COMMERCIAL_VIDEO_SCOPE_INVALID"});
  assert.throws(() => freezeCommercialVideos(tier,1,["one"],{...route, qualification_hashes:[]}), {code:"COMMERCIAL_VIDEO_STATION_REQUIRED"});
});

test("QC-AUD-009: a new command must match the authorized station, camera and generation, not a historic success", () => {
  const [slot] = freezeCommercialVideos(tier,1,["Open the hinge"],route);
  assert.deepEqual(matchingVideoStation(slot,[candidate],"A",candidate),candidate);
  assert.equal(matchingVideoStation(slot,[],"A",candidate),undefined);
  assert.equal(matchingVideoStation(slot,[candidate],"B",candidate),undefined);
  for (const changed of [{device_id:"other"},{workstation_id:"other"},{auth_generation:5}]) {
    assert.equal(matchingVideoStation(slot,[candidate],"A",{...candidate,...changed}),undefined);
    assert.equal(matchingVideoStation(slot,[{...candidate,...changed}],"A"),undefined);
  }
  assert.equal(matchingVideoStation(slot,[{...candidate,verification_id:"other-proof"}],"A"),undefined);
});

test("QC-AUD-009: delivery retains measured original and proof per segment; mismatch, oversize or digest reuse cannot fill slots", () => {
  const slots = freezeCommercialVideos(tier,2,["Open the hinge","Close the hinge"],route);
  const original = (slot: CommercialVideoSlot, value: string) => ({
    task_id:"task", warehouse_item_id:"item", item_code:"sample", code:slot.code, evidence_id:value,
    capture_key:"capture-"+value, original_sha256:value.repeat(64), duration_ms: 29_999, width:1920, height:1080,
    size_bytes:999_999, warehouse_id:"A", frozen_slot:slot, qualification_hash:route.qualification_hashes[0],
  });
  const first = original(slots[0],"c"), second = original(slots[1],"d");
  const earned = commercialVideoDeliveries(slots,[first,second]);
  assert.equal(earned.length,2);
  assert.deepEqual(earned.map(v => [v.demonstration,v.duration_ms,v.original_sha256,v.qualification_hash]),
    slots.map((s,i) => [s.demonstration,29_999,[first,second][i].original_sha256,route.qualification_hashes[0]]));
  for (const changed of [{warehouse_id:"B"},{ qualification_hash:null },{qualification_hash:"different"},
    { frozen_slot:slots[1] },{ size_bytes:1_000_001 },{ width:1919 },{duration_ms:30_001},{duration_ms:0},{height:NaN}]) {
    assert.deepEqual(commercialVideoDeliveries(slots,[{...first,...changed}]),[]);
  }
  assert.equal(commercialVideoDeliveries(slots,[first,{...second,original_sha256:first.original_sha256}]).length,1);
  const { route: _route, ...legacy } = slots[0];
  assert.equal(commercialVideoDeliveries([legacy],[{...first,frozen_slot:legacy,qualification_hash:null}]).length,1);
});
