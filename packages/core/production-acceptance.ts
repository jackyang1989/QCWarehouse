import { createHash, createPublicKey, verify } from "node:crypto";
import { constants } from "node:fs";
import { open, realpath } from "node:fs/promises";
import { isAbsolute, join, resolve } from "node:path";
import { z } from "zod";
import scope from "../../docs/contracts/release-scope.json";
import { STAFF_ROLES } from "./authz-contract";
import { verifyCIObjects, verifyCITrust } from "./production-ci-evidence";

const digest = z.string().regex(/^[0-9a-f]{64}$/);
const candidate = z.string().regex(/^[0-9a-f]{40}$/);
const userId = z.uuid().refine(id => id === id.toLowerCase());
const detail = z.string().min(2).max(4096).refine(value => value.trim() === value &&
  !/^(?:-|n\/?a|todo|pending|待登记|待验证|未验证|无|placeholder|mock|demo|sample)$/i.test(value));
const utc = z.iso.datetime();
const identity = {
  candidate_git_sha: candidate,
  commercial_approval_id: userId,
  pricing_version_id: userId,
  sla_version_id: userId,
  reviewer_user_id: userId,
  reviewed_at: utc,
};
const acceptanceSchema = z.strictObject({
  task: z.literal("TASK-243"),
  verdict: z.literal("PRODUCTION_APPROVED"),
  ...identity,
  report_sha256: digest,
});

const evidenceSchema = z.strictObject({
  candidate_git_sha: candidate,
  runtime_build_id: candidate,
  executor_user_id: userId,
  covered_ids: z.array(z.string().min(1).max(128)).min(1).max(1024),
  role: z.enum(STAFF_ROLES),
  merchant_instance_id: userId.optional(),
  environment: detail,
  dataset: detail,
  operation: detail,
  observed_at: utc,
  source: z.enum(["browser", "api", "db", "object", "physical", "external", "command", "impact"]),
  // The report must contain the redacted original output, not just its URL or hash.
  output_utf8: z.string().min(16).max(2_000_000),
});
const attemptSchema = z.strictObject({
  result: z.enum(["PASS", "FAIL", "PENDING_EXTERNAL_VALIDATION"]),
  observed: detail,
  evidence_sha256: digest,
  remediation: detail.optional(),
});
const recordSchema = z.strictObject({
  id: z.string().min(1).max(128),
  assertion_sha256: digest,
  assertion: detail,
  attempts: z.array(attemptSchema).min(1).max(100),
  reviewed_at: utc,
});
const packages = Object.keys(scope.packages);
const ids = new Set([...Object.keys(scope.cases), ...Object.keys(scope.tasks), ...Object.keys(scope.gates), ...packages]);
const whatsapp = "WHATSAPP_CHANNEL_LIVE_VERIFIED";
// Redacted source projections. The signed object hashes cover these exact
// bytes; IDs are internal references, not gateway credentials or addresses.
const stripeReceipt = z.strictObject({
  provider: z.literal("stripe"),
  environment: z.enum(["live", "sandbox"]),
  merchant_instance_id: userId,
  payment_event_id: userId,
  payment_summary_sha256: digest,
  billing_intent_id: userId,
  statement_id: userId,
  payment_audit_id: z.number().int().positive(),
  currency: z.enum(["USD", "CNY"]),
  amount_cents: z.number().int().positive().max(2147483647),
  allocated_cents: z.array(z.number().int().positive()).min(1),
}).refine(row => row.allocated_cents.reduce((sum, n) => sum + n, 0) === row.amount_cents);
const deliveryReceipt = z.strictObject({
  provider: z.enum(["postmark", "resend", "whatsapp_cloud"]),
  environment: z.literal("live"),
  delivery_id: userId, webhook_id: userId, attempt_id: userId, message_sha256: digest,
});
const translationReceipt = z.strictObject({
  environment: z.literal("production"),
  instance_id: userId, invocation_id: userId, model_id: userId, request_sha256: digest,
});
const liveBilling = z.strictObject({ checkout: stripeReceipt, delivery: deliveryReceipt });
const billingCase = z.strictObject({ checkout: stripeReceipt, release_checkout: stripeReceipt });
// A command log cannot stand in for a live provider, a physical pilot or
// actual browser work. These are minimum primary sources, not sign-offs.
const requiredSources: Partial<Record<keyof typeof scope.gates | keyof typeof scope.cases,
  z.infer<typeof evidenceSchema>["source"]>> = {
  CODE_VERIFIED: "command",
  INTEGRATION_VERIFIED: "command",
  BUSINESS_APPROVED: "db",
  BILLING_NOTIFICATION_VERIFIED: "external",
  "BILL-01": "external",
  "NTF-01": "external",
  AI_TRANSLATION_LIVE_VERIFIED: "external",
  AI24: "external",
  MEDIA_STORAGE_VERIFIED: "object",
  WHATSAPP_CHANNEL_LIVE_VERIFIED: "external",
  CAPTURE_REAL_DEVICE_PILOT_VERIFIED: "physical",
  CAP14: "physical",
  CAP15: "physical",
  CAP17: "physical",
  "LBL-01": "physical",
  WAREHOUSE_VERIFIED: "physical",
  ALL_PAGE_CONTRACTS_VERIFIED: "browser",
  STAFF_ACCOUNT_LIFECYCLE_VERIFIED: "browser",
  CUSTOMER_UX_VERIFIED: "browser",
};
export const releaseReportSchema = z.strictObject({
  format: z.literal(2),
  ...identity,
  scope_sha256: z.literal(scope.scope_sha256),
  task240: z.strictObject({
    verification_id: userId,
    candidate_git_sha: candidate,
    trial_report_utf8: z.string().min(16).max(2_000_000),
    assessment: z.enum(["same_candidate", "unchanged_after_review"]),
    assessment_evidence_sha256: digest,
  }),
  objects: z.record(digest, evidenceSchema),
  records: z.array(recordSchema).length(ids.size),
  ledger: z.string().startsWith("## L03｜"),
});
type Report = z.infer<typeof releaseReportSchema>;
type RecordRow = z.infer<typeof recordSchema>;
type Acceptance = z.infer<typeof acceptanceSchema>;

function sha256(bytes: string | Buffer) {
  return createHash("sha256").update(bytes).digest("hex");
}
function check(value: unknown): asserts value {
  if (!value) throw new Error("Invalid TASK-243 acceptance evidence");
}

// The receipt does not contain the final report digest, so the ledger can be
// filled before signature. Keys are serialized in the strict schema order.
export function acceptanceReceipt(row: RecordRow, report: Pick<Report, "objects" | "candidate_git_sha" | "reviewer_user_id">) {
  const executor = report.objects[row.attempts.at(-1)!.evidence_sha256].executor_user_id;
  return ["TASK243", report.candidate_git_sha, executor, report.reviewer_user_id,
    sha256(JSON.stringify(recordSchema.parse(row)))].join(":");
}

function validateLedger(report: Report, records: Map<string, RecordRow>) {
  const sections = report.ledger.split(/^## L04｜/m);
  check(sections.length === 2 && !/\n## (?!L04｜)/.test(report.ledger));
  const seen = new Set<string>();
  const headers = new Set<string>();
  for (const [part, text] of sections.entries()) {
    for (const line of text.split("\n")) {
      if (!line.trimStart().startsWith("|")) continue;
      check(line.startsWith("| ") && line.endsWith(" |"));
      if (/^\|(?: --- \|){3,6}$/.test(line)) continue;
      const cells = line.slice(1, -1).split("|").map(cell => cell.trim());
      if ((part === 0 ? ["任务 / 计划日"] : ["工作包", "原始用例", "AT/T", "正式门禁"]).includes(cells[0])) {
        check(!headers.has(cells[0]) && !line.includes("TASK243:"));
        headers.add(cells[0]);
        continue;
      }
      const id = part === 0 ? cells[0].split(" ")[0] : cells[0];
      const record = records.get(id);
      check(record && !seen.has(id));
      const receipt = acceptanceReceipt(record, report);
      if (part === 0) {
        check(Object.hasOwn(scope.tasks, id) && cells.length === 6 && cells[3] &&
          sha256(JSON.stringify(cells.slice(0, 3))) === scope.task_bindings[id as keyof typeof scope.task_bindings] &&
          !/[/、，,;；]|^(?:待登记|待核|待补|待验收|原负责人待核|待领取|—|-)$/.test(cells[3]) &&
          cells[4] === "已完成" && cells[5].endsWith(receipt) &&
          !cells[5].slice(0, -receipt.length).includes("TASK243:"));
      } else {
        check(!Object.hasOwn(scope.tasks, id) && cells.at(-1) === receipt);
        if (Object.hasOwn(scope.gates, id)) {
          const owner = scope.gates[id as keyof typeof scope.gates].owner;
          const pending = record.attempts.at(-1)!.result === "PENDING_EXTERNAL_VALIDATION";
          check(cells.length === 4 && cells[1] === owner && cells[2] === (pending ? "PENDING_EXTERNAL_VALIDATION" : "已验收"));
        } else {
          check(cells.length === 3 && cells[1] === (packages.includes(id) ? "已准出" : "已通过"));
        }
      }
      seen.add(id);
    }
  }
  check(headers.size === 5 && seen.size === ids.size);
}

function verifyReport(report: Report) {
  const records = new Map(report.records.map(record => [record.id, record]));
  check(records.size === ids.size && [...ids].every(id => records.has(id)));
  const at = (id: string) => Date.parse(records.get(id)!.reviewed_at);
  const used = new Map<string, Set<string>>();
  const executors = new Map<string, { id: string; role: string }>();
  const evidence = (ref: string, id: string) => {
    const obj = report.objects[ref];
    check(obj);
    if (!used.has(ref)) {
      check(obj.candidate_git_sha === report.candidate_git_sha && obj.runtime_build_id === report.candidate_git_sha &&
        obj.executor_user_id !== report.reviewer_user_id && sha256(obj.output_utf8) === ref &&
        obj.output_utf8.trim().length >= 16 && !/^(?:https?:|file:|[0-9a-f]{64}$)/i.test(obj.output_utf8.trim()));
      used.set(ref, new Set());
      executors.set(obj.executor_user_id + ":" + obj.role, { id: obj.executor_user_id, role: obj.role });
    }
    used.get(ref)!.add(id);
    return obj;
  };
  const final = (id: string) => records.get(id)!.attempts.at(-1)!;
  const finalObject = (id: string) => evidence(final(id).evidence_sha256, id);
  const observedAt = (id: string) => Date.parse(finalObject(id).observed_at);
  // A later signature cannot retroactively legitimize an early release
  // decision. All other reviews must exist before this final observation.
  const releaseObservedAt = observedAt("PRODUCTION_APPROVED");
  for (const { id, assertion_sha256, attempts } of records.values()) {
    check(assertion_sha256 === scope.assertions[id as keyof typeof scope.assertions]);
    if (id !== "PRODUCTION_APPROVED") check(at(id) <= releaseObservedAt);
    const source = requiredSources[id as keyof typeof requiredSources];
    if (source && final(id).result !== "PENDING_EXTERNAL_VALIDATION") check(finalObject(id).source === source);
    let previous = -Infinity;
    for (const [index, attempt] of attempts.entries()) {
      const observed = Date.parse(evidence(attempt.evidence_sha256, id).observed_at);
      check(previous < observed && observed <= at(id));
      previous = observed;
      if (index < attempts.length - 1) {
        check(attempt.result === "FAIL" && attempt.remediation);
      } else {
        check(!attempt.remediation && (attempt.result === "PASS" ||
          (id === whatsapp && attempt.result === "PENDING_EXTERNAL_VALIDATION")));
      }
    }
  }
  check(at("PRODUCTION_APPROVED") <= Date.parse(report.reviewed_at));
  // The terminal decision itself (not just its later countersignature)
  // must follow the review of every required predecessor.
  for (const group of [scope.tasks, scope.packages, scope.cases]) {
    for (const [id, deps] of Object.entries(group)) {
      check(deps.every((dep: string) => at(dep) <= observedAt(id)));
    }
  }
  for (const [id, gate] of Object.entries(scope.gates)) {
    const available = (dep: string) => at(dep) <= observedAt(id);
    check(gate.cases.every(available));
    check(gate.tasks.every(task => task === gate.owner || available(task)));
  }
  const shift = report.task240;
  const assessment = evidence(shift.assessment_evidence_sha256, "TASK-242");
  check(assessment.source === "impact" && Date.parse(assessment.observed_at) <= at("TASK-242") &&
    (shift.candidate_git_sha === report.candidate_git_sha) === (shift.assessment === "same_candidate"));
  const ci = verifyCIObjects(report.candidate_git_sha, finalObject("CODE_VERIFIED"),
    final("INTEGRATION_VERIFIED").evidence_sha256, evidence);
  // A later import of an old passing run is not a retest after a failure.
  for (const id of ["CODE_VERIFIED", "INTEGRATION_VERIFIED"]) {
    const failure = records.get(id)!.attempts.at(-2);
    if (failure) {
      const failedAt = Date.parse(evidence(failure.evidence_sha256, id).observed_at);
      check(ci.manifest.stages.every(job => Date.parse(job.started_at) > failedAt));
    }
  }
  check(Object.keys(report.objects).length === used.size);
  // A shared transcript is valid only for the exact, independently named
  // assertions it covers. Swapping observations between rows is not a replay.
  for (const [ref, actual] of used) {
    const declared = report.objects[ref].covered_ids;
    check(declared.length === actual.size && new Set(declared).size === actual.size &&
      declared.every(id => actual.has(id)));
  }
  validateLedger(report, records);
  const business = finalObject("BUSINESS_APPROVED");
  check(business.role === "super_admin");
  const source = (id: string, environment: string) => {
    const obj = finalObject(id);
    check(obj.environment === environment);
    return parseJson(Buffer.from(obj.output_utf8));
  };
  // §73.2 explicitly requires the sandbox callback. Keep it separate
  // from the §76.1 real receipt, even when the same reviewer covers both.
  const bill = billingCase.parse(source("BILL-01", "sandbox"));
  const live = liveBilling.parse(source("BILLING_NOTIFICATION_VERIFIED", "live"));
  const merchantId = live.checkout.merchant_instance_id;
  check(live.checkout.environment === "live" && bill.checkout.environment === "sandbox" &&
    bill.checkout.allocated_cents.length >= 2 && bill.checkout.merchant_instance_id !== merchantId &&
    bill.checkout.payment_event_id !== live.checkout.payment_event_id &&
    bill.checkout.billing_intent_id !== live.checkout.billing_intent_id &&
    bill.checkout.statement_id !== live.checkout.statement_id &&
    finalObject("BILL-01").merchant_instance_id === merchantId &&
    finalObject("BILLING_NOTIFICATION_VERIFIED").merchant_instance_id === merchantId &&
    JSON.stringify(bill.release_checkout) === JSON.stringify(live.checkout));
  const email = deliveryReceipt.parse(source("NTF-01", "live"));
  check(email.provider !== "whatsapp_cloud" && JSON.stringify(live.delivery) === JSON.stringify(email));
  const ai = translationReceipt.parse(source("AI24", "production"));
  const verifiedAI = z.strictObject({ translation: translationReceipt }).parse(source("AI_TRANSLATION_LIVE_VERIFIED", "production"));
  check(JSON.stringify(ai) === JSON.stringify(verifiedAI.translation));
  const whatsappPending = final(whatsapp).result === "PENDING_EXTERNAL_VALIDATION";
  const wa = whatsappPending ? null : deliveryReceipt.parse(source(whatsapp, "live"));
  if (wa) check(wa.provider === "whatsapp_cloud");
  else check(finalObject(whatsapp).source === "db");
  return {
    ci,
    executors: [...executors.values()],
    merchantId,
    channels: {
      stripe: [bill.checkout, live.checkout].map(row => ({ ...row, observed_at: finalObject("BILL-01").observed_at })),
      email: { ...email, observed_at: finalObject("NTF-01").observed_at },
      ai: { ...ai, observed_at: finalObject("AI24").observed_at },
      whatsapp: wa && { ...wa, observed_at: finalObject(whatsapp).observed_at },
    },
    assessmentObservedAt: assessment.observed_at,
    businessOwner: business.executor_user_id,
    businessObservedAt: business.observed_at,
    shiftId: shift.verification_id,
    shiftCandidate: shift.candidate_git_sha,
    shiftDigest: sha256(shift.trial_report_utf8),
    whatsappPending,
    ledger: report.ledger,
  };
}

function parseJson(bytes: Buffer) {
  const value: unknown = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
  // Reject ambiguous encodings (including duplicate JSON keys).
  check(Buffer.from(JSON.stringify(value)).equals(bytes));
  return value;
}

async function verifiedBytes(directory: string, name: string, digest: string) {
  check(isAbsolute(directory));
  const root = await realpath(directory);
  check(resolve(directory) === root);
  const file = await open(join(root, name), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = await file.stat();
    check(stat.isFile() && stat.size > 0 && stat.size <= 16 * 1024 * 1024);
    const bytes = Buffer.alloc(stat.size + 1);
    let offset = 0;
    while (offset < bytes.length) {
      const chunk = await file.read(bytes, offset, bytes.length - offset, offset);
      if (!chunk.bytesRead) break;
      offset += chunk.bytesRead;
    }
    check(offset === stat.size && sha256(bytes.subarray(0, offset)) === digest);
    return bytes.subarray(0, offset);
  } finally {
    await file.close();
  }
}

// Cache only validated parsing work. Every use reopens the controlled object,
// rehashes its bytes and verifies the current key, signature and deployment.
let cached: { digest: string; report: Report; verified: ReturnType<typeof verifyReport> } | undefined;

export async function verifiedAcceptance(builtCandidate: string, builtTree: string) {
  const { QCW_RELEASE_GIT_SHA, TASK243_ACCEPTANCE_BASE64URL, TASK243_ACCEPTANCE_SIGNATURE,
    TASK243_REVIEWER_USER_ID, TASK243_REVIEW_PUBLIC_KEY, TASK243_EVIDENCE_DIR } = process.env;
  if (!builtCandidate || !builtTree || builtCandidate !== QCW_RELEASE_GIT_SHA || !TASK243_EVIDENCE_DIR ||
      !TASK243_ACCEPTANCE_BASE64URL || TASK243_ACCEPTANCE_BASE64URL.length > 4096 ||
      !TASK243_ACCEPTANCE_SIGNATURE || TASK243_ACCEPTANCE_SIGNATURE.length !== 86 ||
      !TASK243_REVIEWER_USER_ID || !TASK243_REVIEW_PUBLIC_KEY) return null;
  try {
    const bytes = Buffer.from(TASK243_ACCEPTANCE_BASE64URL, "base64url");
    const signature = Buffer.from(TASK243_ACCEPTANCE_SIGNATURE, "base64url");
    const key = createPublicKey(TASK243_REVIEW_PUBLIC_KEY);
    check(key.asymmetricKeyType === "ed25519" && signature.length === 64 &&
      signature.toString("base64url") === TASK243_ACCEPTANCE_SIGNATURE &&
      bytes.toString("base64url") === TASK243_ACCEPTANCE_BASE64URL && verify(null, bytes, key, signature));
    const token: Acceptance = acceptanceSchema.parse(parseJson(bytes));
    check(token.candidate_git_sha === builtCandidate && token.reviewer_user_id === TASK243_REVIEWER_USER_ID &&
      Date.parse(token.reviewed_at) <= Date.now());
    const raw = await verifiedBytes(TASK243_EVIDENCE_DIR, token.report_sha256 + ".json", token.report_sha256);
    if (cached?.digest !== token.report_sha256) {
      const report = releaseReportSchema.parse(parseJson(raw));
      cached = { digest: token.report_sha256, report, verified: verifyReport(report) };
    }
    const { report, verified } = cached;
    check((Object.keys(identity) as (keyof typeof identity)[]).every(field => token[field] === report[field]));
    const { ci, ...facts } = verified;
    verifyCITrust(ci, builtTree, key);
    return { ...token, ...facts, artifacts: { ...ci.manifest.artifacts }, sha256: sha256(bytes) };
  } catch {
    return null;
  }
}

// The ledger CLI checks the signed artifact originals before deployment.
// The serving process additionally checks its own copies on every use.
export async function verifiedDeployedAcceptance(candidate: string, tree: string) {
  const acceptance = await verifiedAcceptance(candidate, tree);
  if (!acceptance) return null;
  try {
    for (const [name, digest] of Object.entries(acceptance.artifacts)) {
      await verifiedBytes(resolve(".next"), name, digest);
    }
    return acceptance;
  } catch {
    return null;
  }
}
