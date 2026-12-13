import assert from "node:assert/strict";
import { test } from "node:test";
import { verifiedBatchReadiness, verifiedPhysicalReadiness } from "../packages/core/batch-readiness-evidence";

const t = (hour: number) => new Date(Date.UTC(2026, 0, 5, hour));
const requiredReadback = {
  receivedAt: t(8), identifiedAt: t(9), labelReadbackRequired: true, verifiedReadbackAt: t(10),
};
const early = {
  receivedAt: t(7), identifiedAt: "2026-01-05T16:30:00+08:00",
  labelReadbackRequired: false, verifiedReadbackAt: null,
};
const gates = {
  paidAt: t(7), scopeLockedAt: t(11), deliveryGatesReadyAt: t(9), actualNotAfter: t(14),
  items: [requiredReadback, early],
};

test("each batch starts on its own last verified gate, not the current time", () => {
  assert.equal(verifiedBatchReadiness(gates)?.toISOString(), t(11).toISOString());
  const later = { ...gates, scopeLockedAt: t(13), items: [{ ...early, identifiedAt: t(12) }] };
  assert.equal(verifiedBatchReadiness(later)?.toISOString(), t(13).toISOString());
  assert.equal(verifiedBatchReadiness(gates)?.toISOString(), t(11).toISOString());
  assert.equal(verifiedPhysicalReadiness(gates.items, t(14))?.toISOString(), t(10).toISOString());
});

test("late payment or explicit delivery confirmation still gates an otherwise ready batch", () => {
  assert.equal(verifiedBatchReadiness({ ...gates, paidAt: t(13) })?.toISOString(), t(13).toISOString());
  assert.equal(verifiedBatchReadiness({ ...gates, deliveryGatesReadyAt: t(12) })?.toISOString(), t(12).toISOString());
  for (const field of ["paidAt", "scopeLockedAt", "deliveryGatesReadyAt"] as const) {
    assert.equal(verifiedBatchReadiness({ ...gates, [field]: null }), null);
  }
});

test("missing, future or contradictory warehouse evidence does not start SLA", () => {
  for (const patch of [
    { identifiedAt: null }, { verifiedReadbackAt: null }, { identifiedAt: t(7) },
    { verifiedReadbackAt: t(8) }, { verifiedReadbackAt: t(15) },
    { identifiedAt: "2026-01-05T09:00:00" },
  ]) {
    assert.equal(verifiedBatchReadiness({ ...gates, items: [{ ...requiredReadback, ...patch }] }), null);
  }
  assert.equal(verifiedBatchReadiness({ ...gates, items: [] }), null);
  assert.equal(verifiedBatchReadiness({ ...gates, paidAt: t(15) }), null);
});
