import assert from "node:assert/strict";
import { createHash } from "node:crypto";

/** Use the same scoped artifact list and byte stream as the QA workbench. */
export async function inspectCandidate(client: {
  fetch(path: string): Promise<{body: any}>;
  fetchRaw(path: string): Promise<{buffer: Buffer}>;
}, variantId: string) {
  const list = await client.fetch("/staff/reports/render-artifacts?variant_id=" + variantId);
  const [artifact] = list.body.artifacts;
  assert.equal(artifact.variant_id, variantId);
  const {buffer} = await client.fetchRaw("/staff/reports/render-artifacts/" + artifact.id + "/download");
  const digest = createHash("sha256").update(buffer).digest("hex");
  assert.equal(digest,artifact.output_sha256);
  assert.equal(buffer.length, Number(artifact.byte_length));
  if (artifact.artifact_kind === "pdf") assert.equal(buffer.subarray(0,5).toString("ascii"),"%PDF-");
  else assert.ok(buffer.toString("utf8").includes(artifact.source_document_hash));
  return {render_artifact_id:artifact.id, candidate_sha256:digest};
}
