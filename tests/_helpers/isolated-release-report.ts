// Isolated protocol fixture only. Never writes the real ledger, signs a real
// release or populates deployed configuration. Each run uses fresh test users.
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { z } from "zod";
import scope from "../../docs/contracts/release-scope.json";
import { acceptanceReceipt, releaseReportSchema } from "../../packages/core/production-acceptance";

type Report = z.infer<typeof releaseReportSchema>;
type Identity = Pick<Report, "candidate_git_sha" | "commercial_approval_id" | "pricing_version_id" |
  "sla_version_id" | "reviewer_user_id" | "reviewed_at">;

export function isolatedReleaseReport(identity: Identity, owner: string, operator: string, shiftId: string, trial: string,
  merchantId: string) {
  const objects: Report["objects"] = {};
  type Source = Report["objects"][string]["source"];
  const sources: Record<string, Source> = {
    BUSINESS_APPROVED: "db", AI_TRANSLATION_LIVE_VERIFIED: "external", AI24: "external",
    BILLING_NOTIFICATION_VERIFIED: "external", "BILL-01": "external", "NTF-01": "external",
    WHATSAPP_CHANNEL_LIVE_VERIFIED: "external", MEDIA_STORAGE_VERIFIED: "object",
    CAPTURE_REAL_DEVICE_PILOT_VERIFIED: "physical", WAREHOUSE_VERIFIED: "physical",
    CAP14: "physical", CAP15: "physical", CAP17: "physical", "LBL-01": "physical",
    ALL_PAGE_CONTRACTS_VERIFIED: "browser", STAFF_ACCOUNT_LIFECYCLE_VERIFIED: "browser", CUSTOMER_UX_VERIFIED: "browser",
  };
  const capture = (id: string, source: Source, executor: string) => {
    const output = JSON.stringify({ isolatedProtocolFixture: true, id, operator: executor, passed: true });
    const hash = createHash("sha256").update(output).digest("hex");
    objects[hash] = {
      candidate_git_sha: identity.candidate_git_sha,
      runtime_build_id: identity.candidate_git_sha,
      ...(id === "BILLING_NOTIFICATION_VERIFIED" ? { merchant_instance_id: merchantId } : {}),
      executor_user_id: executor,
      covered_ids: [id === "impact" ? "TASK-242" : id],
      role: executor === owner ? "super_admin" : "inspector",
      environment: "qcw_test isolated",
      dataset: "W81 synthetic fixtures only",
      operation: "exercise protocol for " + id,
      observed_at: identity.reviewed_at,
      source,
      output_utf8: output,
    };
    return hash;
  };
  const ledger = readFileSync(new URL("../../docs/开发排期与任务台账.md", import.meta.url), "utf8");
  const excerpt = ledger.slice(ledger.indexOf("\n## L03｜") + 1, ledger.indexOf("\n## L05｜") + 1);
  const ids = [...Object.keys(scope.tasks), ...Array.from({ length: 12 }, (_, i) => "PKG-" + i),
    ...Object.keys(scope.cases), ...Object.keys(scope.gates)];
  const records: Report["records"] = ids.map(id => ({
    id,
    assertion_sha256: scope.assertions[id as keyof typeof scope.assertions],
    assertion: "Independent isolated assertion " + id,
    attempts: [{ result: "PASS", observed: "Synthetic observation for " + id,
      evidence_sha256: capture(id, sources[id] ?? "command", id === "BUSINESS_APPROVED" ? owner : operator) }],
    reviewed_at: identity.reviewed_at,
  }));
  const report: Report = {
    format: 1, ...identity, scope_sha256: scope.scope_sha256,
    task240: {
      verification_id: shiftId, candidate_git_sha: "a".repeat(40), trial_report_utf8: trial,
      assessment: "unchanged_after_review", assessment_evidence_sha256: capture("impact", "impact", operator),
    },
    objects, records, ledger: "",
  };
  const rows = new Map(records.map(record => [record.id, record]));
  report.ledger = excerpt.split("\n").map(line => {
    if (!line.startsWith("| ")) return line;
    const cells = line.slice(1, -1).split("|").map(cell => cell.trim());
    const id = cells[0].split(" ")[0];
    const row = rows.get(id);
    if (!row) return line;
    if (id.startsWith("TASK-")) cells[3] = "Isolated protocol actor";
    cells[cells.length - 2] = id.startsWith("TASK-") ? "已完成" : id.startsWith("PKG-") ? "已准出" :
      Object.hasOwn(scope.gates, id) ? "已验收" : "已通过";
    cells[cells.length - 1] = acceptanceReceipt(row, report);
    return "| " + cells.join(" | ") + " |";
  }).join("\n");
  return report;
}
