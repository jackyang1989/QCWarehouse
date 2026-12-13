// Unsigned, local gate observations only. No network, signing, verification
// keys, or release credentials. A separate custodian must authenticate the
// originating run, job IDs, conclusions and original files before signing.
import { createHash } from "node:crypto";
import { execFileSync, spawn } from "node:child_process";
import { closeSync, constants, fstatSync, openSync, readSync, realpathSync, writeFileSync } from "node:fs";
import { constants as os } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { maxLogBytes, projectLog, stages } from "./ci-evidence-logs.mjs";

const workflow = ".github/workflows/core-contract.yml";
const names = ["build-manifest.json", "routes-manifest.json"];
const sha256 = data => createHash("sha256").update(data).digest("hex");
const validId = id => typeof id === "string" && /^[1-9]\d{0,19}$/.test(id);
const gitId = id => typeof id === "string" && /^[0-9a-f]{40}$/.test(id);
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
function check(ok) {
  if (!ok) throw new Error("Invalid unsigned CI observation.");
}

function identity({ repository_id, run_id, run_attempt, candidate_git_sha, candidate_git_tree }) {
  check(validId(repository_id) && validId(run_id) && Number.isSafeInteger(run_attempt) && run_attempt > 0 &&
    gitId(candidate_git_sha) && gitId(candidate_git_tree));
  return { repository_id, workflow, event_name: "push", ref: "refs/heads/main", runner: "ubuntu-24.04",
    run_id, run_attempt, candidate_git_sha, candidate_git_tree };
}

export function sourceFromRunner(name, env, revision) {
  check(stages.includes(name) && env.GITHUB_JOB === name && env.GITHUB_ACTIONS === "true" &&
    env.GITHUB_EVENT_NAME === "push" && env.GITHUB_REF === "refs/heads/main" &&
    env.RUNNER_OS === "Linux" && env.ImageOS === "ubuntu24" &&
    /^[\w.-]+\/[\w.-]+$/.test(env.GITHUB_REPOSITORY) &&
    env.GITHUB_WORKFLOW_REF === `${env.GITHUB_REPOSITORY}/${workflow}@refs/heads/main` &&
    env.GITHUB_SHA === revision.candidate && env.GITHUB_WORKFLOW_SHA === revision.candidate &&
    validId(env.GITHUB_RUN_ATTEMPT));
  return identity({ repository_id: env.GITHUB_REPOSITORY_ID, run_id: env.GITHUB_RUN_ID,
    run_attempt: Number(env.GITHUB_RUN_ATTEMPT), candidate_git_sha: revision.candidate, candidate_git_tree: revision.tree });
}

function regularFile(dir, name, max) {
  check(realpathSync(dir) === dir);
  const fd = openSync(join(dir, name), constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW);
  try {
    const stat = fstatSync(fd);
    check(stat.isFile() && stat.nlink === 1 && stat.size > 0 && stat.size <= max);
    const bytes = Buffer.alloc(stat.size + 1);
    let size = 0;
    while (size < bytes.length) {
      const n = readSync(fd, bytes, size, bytes.length - size, size);
      if (!n) break;
      size += n;
    }
    const after = fstatSync(fd);
    check(size === stat.size && stat.size === after.size && stat.ctimeMs === after.ctimeMs);
    return bytes.subarray(0, size);
  } finally {
    closeSync(fd);
  }
}

// No file names from the report. No contents here, even for routes which
// may carry private headers or redirects. The real originals remain required.
function pinBuild(dir, sha) {
  check(regularFile(dir, "BUILD_ID", 40).equals(Buffer.from(sha)));
  const artifacts = {};
  for (const name of names) {
    const bytes = regularFile(dir, name, 2_000_000);
    const data = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
    if (name === names[0]) {
      check(data.pages && typeof data.pages === "object" && !Array.isArray(data.pages) &&
        Array.isArray(data.rootMainFiles) && data.rootMainFiles.length > 0);
    } else {
      check(Number.isInteger(data.version) && Array.isArray(data.staticRoutes) && Array.isArray(data.dynamicRoutes));
    }
    artifacts[name] = { byte_length: bytes.length, sha256: sha256(bytes) };
  }
  return { build_id: sha, artifacts };
}

function stageHeader({ source, name, started_at, finished_at, exit_code,
  termination = exit_code === null ? "unknown" : "exited", signal = null, capture_error = null }) {
  check(stages.includes(name) && same(identity(source), source) &&
    [started_at, finished_at].every(t => typeof t === "string" && new Date(t).toISOString() === t) &&
    Date.parse(started_at) <= Date.parse(finished_at) && Date.parse(finished_at) <= Date.now() &&
    ["exited", "start_failed", "signaled", "unknown"].includes(termination) &&
    (termination === "exited" ? Number.isInteger(exit_code) && exit_code >= 0 && exit_code <= 255 : exit_code === null) &&
    (termination === "signaled" ? typeof signal === "string" && Object.hasOwn(os.signals, signal) : signal === null) &&
    [null, "output_limit", "read_error"].includes(capture_error));
  return { type: "qcw.unsigned-stage/v1", source, name, command: "bash scripts/gate.sh " + name,
    started_at, finished_at, exit_code, termination, signal, capture_error };
}

function stageWithLog(header, raw, build, projected = false) {
  const { output_utf8, tests } = projectLog(header.name, raw, projected);
  check(header.termination === "exited" && header.capture_error === null);
  const supported = header.name !== "python-contracts" ||
    /^==> \[gate:python-contracts\] Using \[tool\] \(Python 3\.12\.\d{1,3}\)\n/.test(output_utf8);
  const eligible = supported && header.exit_code === 0 && (!tests || tests.total === tests.passed);
  return { ...header, state: eligible ? "awaiting_independent_review" : "blocked",
    output_utf8, output_sha256: sha256(output_utf8), tests, build };
}

export function observeStage(input) {
  const { source, name, exit_code, output, after, nextDir } = input;
  const header = stageHeader(input);
  try {
    check(same(source, after) && exit_code !== null && !header.capture_error);
    const build = name === "build" && exit_code === 0 ? pinBuild(nextDir, source.candidate_git_sha) : null;
    return stageWithLog(header, output, build);
  } catch {
    // Do not print parser errors: they can contain raw paths, log fragments
    // or manifest fields. Keep the original command status distinct.
    return { ...header, state: "blocked", reason: "unverified_inputs" };
  }
}

function validate(record) {
  const { source, name, exit_code, build } = record;
  const header = stageHeader(record);
  if (same(record, { ...header, state: "blocked", reason: "unverified_inputs" })) return;
  if (name === "build" && exit_code === 0) {
    const artifacts = {};
    for (const file of names) {
      const item = build.artifacts[file];
      check(Number.isInteger(item.byte_length) && item.byte_length > 0 && item.byte_length <= 2_000_000 &&
        typeof item.sha256 === "string" && /^[0-9a-f]{64}$/.test(item.sha256));
      artifacts[file] = { byte_length: item.byte_length, sha256: item.sha256 };
    }
    check(same(build, { build_id: source.candidate_git_sha, artifacts }));
  } else check(build === null);
  check(typeof record.output_utf8 === "string" && record.output_utf8.length <= maxLogBytes &&
    same(record, stageWithLog(header, Buffer.from(record.output_utf8), build, true)));
}

// Consume the five parsed local files, not path names supplied by a job.
// This is deliberately NOT a qcw.github-actions.core-contract/v1 envelope.
export function assembleUnsignedRun(records, expectedSource) {
  check(Array.isArray(records) && records.length === stages.length);
  const source = identity(expectedSource);
  check(same(source, expectedSource));
  const ordered = stages.map(name => {
    const record = records.find(r => r.name === name);
    check(record && same(record.source, source) && record.state === "awaiting_independent_review");
    validate(record);
    return record;
  });
  return { type: "qcw.unsigned-run/v1", source, observations: structuredClone(ordered) };
}

function filename({ repository_id, run_id, run_attempt }, name) {
  return `qcw-${repository_id}-${run_id}-${run_attempt}-${name}.json`;
}

export function saveObservation(directory, record) {
  validate(record);
  check(isAbsolute(directory) && realpathSync(directory) === directory);
  const file = join(directory, filename(record.source, record.name));
  writeFileSync(file, JSON.stringify(record), { mode: 0o600, flag: "wx" });
}

// The caller supplies the expected identity independently. Never enumerate
// or trust arbitrary paths, links, duplicate JSON keys or claimed digests.
export function readUnsignedRun(directory, expectedSource) {
  const source = identity(expectedSource);
  check(same(source, expectedSource) && isAbsolute(directory));
  return assembleUnsignedRun(stages.map(name => {
    const bytes = regularFile(directory, filename(source, name), 4 * 1024 * 1024);
    const record = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
    check(record.name === name && Buffer.from(JSON.stringify(record)).equals(bytes));
    return record;
  }), source);
}

export function observationExitCode(record) {
  return record.exit_code || (record.exit_code === 0 && record.state === "awaiting_independent_review" ? 0 : 1);
}

function checkout(name) {
  const revision = JSON.parse(execFileSync(process.execPath, ["scripts/release-candidate.mjs", "--identity", "--require-ci"],
    { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }));
  return sourceFromRunner(name, process.env, revision);
}

const notStarted = { termination: "start_failed", exit_code: null, signal: null, capture_error: null };

// Do not use maxBuffer: it can terminate a legitimate gate before cleanup.
// Once the budget is exceeded, discard everything but keep draining until
// the real exit *and* pipe closure. Never serialize child errors or paths.
export function drainCommand(child) {
  return new Promise(resolve => {
    let spawned = false, used = 0, capture_error = null;
    const bytes = Buffer.alloc(maxLogBytes);
    child.once("spawn", () => { spawned = true; });
    child.once("error", () => { if (spawned) capture_error ??= "read_error"; });
    if (!child.stdout) capture_error = "read_error";
    child.stdout?.on("error", () => { capture_error ??= "read_error"; });
    child.stdout?.on("data", chunk => {
      if (capture_error) return;
      if (!Buffer.isBuffer(chunk)) capture_error = "read_error";
      else if (chunk.length > maxLogBytes - used) capture_error = "output_limit";
      else used += chunk.copy(bytes, used);
    });
    child.once("close", (code, signal) => {
      if (!spawned) return resolve({ ...notStarted });
      const signaled = typeof signal === "string" && Object.hasOwn(os.signals, signal);
      const exited = signal === null && Number.isInteger(code) && code >= 0 && code <= 255;
      resolve({ termination: exited ? "exited" : signaled ? "signaled" : "unknown",
        exit_code: exited ? code : null, signal: signaled ? signal : null, capture_error,
        output: exited && !capture_error ? bytes.subarray(0, used) : undefined });
    });
  });
}

async function main() {
  const name = process.argv[2], directory = process.env.RUNNER_TEMP;
  check(process.argv.length === 3 && stages.includes(name) && process.env.GITHUB_WORKSPACE === process.cwd() &&
    isAbsolute(directory) && realpathSync(directory) === directory);
  const source = checkout(name);
  const started_at = new Date().toISOString();
  // Fixed executable and single allowlisted positional argument. Preserve the
  // real child status and merged output without a shell pipeline or a retry.
  let child;
  try {
    child = spawn("/bin/bash", ["-c", 'exec bash scripts/gate.sh "$1" 2>&1', "qcw-stage", name],
      { stdio: ["ignore", "pipe", "ignore"] });
  } catch { /* synchronous start failure: no invented exit code */ }
  const result = child ? await drainCommand(child) : notStarted;
  const finished_at = new Date().toISOString();
  process.exitCode = result.exit_code || 1;
  let after;
  if (result.termination === "exited" && !result.capture_error) {
    try { after = checkout(name); } catch { /* retain blocked observation */ }
  }
  const record = observeStage({ source, name, started_at, finished_at, ...result, after, nextDir: resolve(".next") });
  saveObservation(directory, record);
  process.exitCode = observationExitCode(record);
  if (process.exitCode) process.stderr.write("CI observation blocked. Independent review required.\n");
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try { await main(); } catch {
    process.exitCode ||= 1;
    process.stderr.write("Unable to export the local CI observation.\n");
  }
}
