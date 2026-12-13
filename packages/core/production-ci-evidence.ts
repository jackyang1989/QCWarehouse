import { createPublicKey, type KeyObject, verify } from "node:crypto";
import { z } from "zod";

// A separate, controlled custodian authenticates the run, exports the job
// transcripts and build outputs, and signs the manifest outside this app.
// A release reviewer cannot attest CI using the TASK-243 signing key.
const stages = ["python-contracts", "node-checks", "database", "build", "integration"] as const;
const git = z.string().regex(/^[a-f0-9]{40}$/);
const digest = z.string().regex(/^[a-f0-9]{64}$/);
const githubId = z.string().regex(/^[1-9]\d{0,19}$/);
const run = { run_id: githubId, run_attempt: z.int().positive(), candidate_git_sha: git };
const stage = z.strictObject({
  name: z.enum(stages), job_id: githubId, ...run,
  command: z.string(), started_at: z.iso.datetime(), finished_at: z.iso.datetime(),
  conclusion: z.literal("success"), exit_code: z.literal(0), output_sha256: digest,
  // No invented test counts for commands without a test runner. A skipped
  // test belongs in an earlier failed attempt, never the passing attempt.
  tests: z.strictObject({
    total: z.int().positive(), passed: z.int().positive(), failed: z.literal(0),
    cancelled: z.literal(0), skipped: z.literal(0), todo: z.literal(0),
    skip_reasons: z.array(z.string()).length(0),
  }).nullable(),
});
const envelope = z.strictObject({
  manifest: z.strictObject({
    type: z.literal("qcw.github-actions.core-contract/v1"),
    repository_id: githubId, workflow: z.literal(".github/workflows/core-contract.yml"),
    event_name: z.literal("push"), ref: z.literal("refs/heads/main"), runner: z.literal("ubuntu-24.04"),
    ...run, candidate_git_tree: git, build_id: git, attested_at: z.iso.datetime(),
    stages: z.array(stage).length(stages.length),
    artifacts: z.strictObject({ "build-manifest.json": digest, "routes-manifest.json": digest }),
  }),
  signature: z.string().regex(/^[a-zA-Z0-9_-]{86}$/),
});
type Evidence = { source: string; operation: string; environment: string; observed_at: string; output_utf8: string };
type Job = z.infer<typeof stage>;
export type CIEnvelope = z.infer<typeof envelope>;

function requireProof(value: unknown): asserts value {
  if (!value) throw new Error("Invalid TASK-243 CI evidence");
}

// Reconcile the signed projection with the actual redacted command output.
// No command text or count, even a plausible TAP transcript, confers trust.
function verifyOutput(job: Job, raw: string) {
  requireProof(raw.includes(`==> [gate:${job.name}] `));
  const counts = job.tests;
  if (job.name === "python-contracts") {
    const summary = /\nRan ([1-9]\d*) tests? in \d+(?:\.\d+)?s\n\nOK\s*$/.exec(raw);
    requireProof(counts && summary && counts.total === counts.passed && counts.total === Number(summary[1]) &&
      (raw.match(/\.{3} ok$/gm) ?? []).length === counts.passed &&
      raw.includes(" production gates, ") && !/^FAILED\b|\.{3} (?:FAIL|ERROR|skipped)\b/m.test(raw));
  } else if (job.name === "integration") {
    const summary = /\n1\.\.(\d+)\n# tests (\d+)\n# suites \d+\n# pass (\d+)\n# fail 0\n# cancelled 0\n# skipped 0\n# todo 0\n# duration_ms [\d.]+\s*$/.exec(raw);
    const top = [...raw.matchAll(/^ok (\d+) - /gm)];
    requireProof(counts && summary && /^TAP version 13$/m.test(raw) &&
      counts.total === counts.passed && counts.total === Number(summary[2]) && counts.passed === Number(summary[3]) &&
      top.length > 0 && top.length === Number(summary[1]) && top.every((match, i) => Number(match[1]) === i + 1) &&
      !/^\s*(?:not ok\b|Bail out!|ok .* # (?:SKIP|TODO)\b)/im.test(raw));
  } else {
    requireProof(counts === null);
    if (job.name === "node-checks") {
      requireProof(raw.includes("tsc --noEmit") && raw.includes("node --import tsx scripts/check-i18n.mjs") &&
        raw.includes("i18n CI check OK:") && !raw.includes("i18n CI check FAILED:"));
    } else if (job.name === "database") {
      requireProof(raw.includes("Applying migrations 001..latest to empty database") &&
        raw.includes("Running docs/contracts/verify.sql") &&
        raw.includes("Empty-DB migrations, verify.sql, and exact table/trigger immutability verified."));
    } else {
      requireProof(raw.includes("Running QCW_DEMO=0 npx next build") && raw.includes("Compiled successfully") &&
        raw.includes("server-rendered on demand"));
    }
  }
}

export function verifyCIObjects(candidate: string, code: Evidence, integrationRef: string,
  evidence: (ref: string, id: string) => Evidence) {
  const parsed = envelope.parse(JSON.parse(code.output_utf8));
  // Reject duplicate keys and any ambiguity over signed field order.
  requireProof(JSON.stringify(parsed) === code.output_utf8 && code.environment === "github-actions" && code.operation === "Core contract");
  const { manifest } = parsed;
  const attested = Date.parse(manifest.attested_at);
  const observed = Date.parse(code.observed_at);
  requireProof(manifest.candidate_git_sha === candidate && manifest.build_id === candidate && attested <= observed);
  const jobs = new Set<string>();
  const outputs = new Set<string>();
  for (const job of manifest.stages) {
    requireProof(!jobs.has(job.job_id) && !outputs.has(job.output_sha256));
    jobs.add(job.job_id);
    outputs.add(job.output_sha256);
    requireProof(job.run_id === manifest.run_id && job.run_attempt === manifest.run_attempt &&
      job.candidate_git_sha === candidate && job.command === "bash scripts/gate.sh " + job.name &&
      Date.parse(job.started_at) <= Date.parse(job.finished_at) && Date.parse(job.finished_at) <= attested);
    const integration = job.name === "integration";
    if (integration) requireProof(job.output_sha256 === integrationRef);
    const log = evidence(job.output_sha256, integration ? "INTEGRATION_VERIFIED" : "CODE_VERIFIED");
    requireProof(log.source === "command" && log.environment === "github-actions" && log.operation === job.command &&
      attested <= Date.parse(log.observed_at) && (integration || Date.parse(log.observed_at) <= observed));
    verifyOutput(job, log.output_utf8);
  }
  requireProof(new Set(manifest.stages.map(job => job.name)).size === stages.length);
  for (const [name, digest] of Object.entries(manifest.artifacts)) {
    const file = evidence(digest, "CODE_VERIFIED");
    requireProof(file.source === "object" && file.environment === "github-actions" &&
      file.operation === ".next/" + name && attested <= Date.parse(file.observed_at) && Date.parse(file.observed_at) <= observed);
    const data = JSON.parse(file.output_utf8);
    if (name === "build-manifest.json") {
      requireProof(data.pages && typeof data.pages === "object" && !Array.isArray(data.pages) &&
        Array.isArray(data.rootMainFiles) && data.rootMainFiles.length > 0);
    } else {
      requireProof(Number.isInteger(data.version) && Array.isArray(data.staticRoutes) && Array.isArray(data.dynamicRoutes));
    }
  }
  return parsed;
}

// Never cache trust decisions: pins and the deployed tree may change even
// if the same immutable report remains available on disk.
export function verifyCITrust({ manifest, signature }: CIEnvelope, tree: string, reviewer: KeyObject) {
  const { TASK243_CI_REPOSITORY_ID, TASK243_CI_ATTESTATION_PUBLIC_KEY } = process.env;
  requireProof(tree === manifest.candidate_git_tree && TASK243_CI_REPOSITORY_ID === manifest.repository_id &&
    TASK243_CI_ATTESTATION_PUBLIC_KEY);
  const key = createPublicKey(TASK243_CI_ATTESTATION_PUBLIC_KEY);
  const bytes = Buffer.from(signature, "base64url");
  requireProof(key.asymmetricKeyType === "ed25519" && !key.equals(reviewer) && bytes.toString("base64url") === signature &&
    verify(null, Buffer.from("QCW/TASK-243/CORE-CONTRACT/v1\n" + JSON.stringify(manifest)), key, bytes));
}
