// Local protocol tests only: no gate execution, DB, external calls or keys.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { EventEmitter } from "node:events";
import { createHash } from "node:crypto";
import { linkSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { assembleUnsignedRun, drainCommand, observeStage, observationExitCode, readUnsignedRun, saveObservation, sourceFromRunner } from "../scripts/ci-evidence-export.mjs";
import { verifyCIObjects } from "../packages/core/production-ci-evidence.ts";

const digest = content => createHash("sha256").update(content).digest("hex");
const revision = { candidate: "1".repeat(40), tree: "2".repeat(40) };
const runner = {
  GITHUB_ACTIONS: "true", GITHUB_REPOSITORY: "fixture/isolated", GITHUB_REPOSITORY_ID: "3101",
  GITHUB_WORKFLOW_REF: "fixture/isolated/.github/workflows/core-contract.yml@refs/heads/main",
  GITHUB_EVENT_NAME: "push", GITHUB_REF: "refs/heads/main", GITHUB_JOB: "build", RUNNER_OS: "Linux", ImageOS: "ubuntu24",
  GITHUB_SHA: revision.candidate, GITHUB_WORKFLOW_SHA: revision.candidate, GITHUB_RUN_ID: "987", GITHUB_RUN_ATTEMPT: "2",
};
const source = sourceFromRunner("build", runner, revision);
const slow = "isolated-identity@example.invalid";
const integration = JSON.parse(readFileSync(new URL("../package.json", import.meta.url))).scripts["test:integration"];
const applied = readdirSync(new URL("../packages/db/migrations/", import.meta.url))
  .filter(name => /^\d+_.+\.sql$/.test(name)).sort().map(name => "Applied " + name);
const warning = "# (node:1234567) DeprecationWarning: Calling client.query() when the client is already executing a query " +
  "is deprecated and will be removed in pg@9.0. Use async/await or an external async flow control mechanism instead.";
const trace = "# (Use `node --trace-deprecation ...` to show where the warning was created)";
const configTiming = "✓ Running next.config.ts took 5.4s";
const checkoutTest = "Checkout deadlines persist across response loss, expire remotely with recovery " +
  "and distinguish late payments from late callbacks";
const expected500 = ["a", "b"].map(value => `# QC Warehouse request failed POST /charges/${value.repeat(8)}` +
  "-ffff-4fff-bfff-ffffffffffff/checkout { name: 'Error', code: undefined }");
const logs = {
  "python-contracts": [
    `==> [gate:python-contracts] Using /tmp/${slow}/python3 (Python 3.12.9)`,
    "264 tasks (174 historical + 90 active), E1–E654, 121 pages, 147 implementation cases, 82 AT groups, 67 production gates, 51 transaction operations",
    `test_fixture (${slow}) ... ok`, "", "-".repeat(70), "Ran 1 test in 0.1s", "", "OK",
  ],
  "node-checks": [
    `==> [gate:node-checks] Using /tmp/${slow}/node (v22.23.3)`,
    "", "> qcwarehouse@0.1.0 check", "> tsc --noEmit", "", "",
    "> qcwarehouse@0.1.0 check:i18n", "> node --import tsx scripts/check-i18n.mjs", "",
    "i18n CI check OK: 600 fixed keys (en-US/zh-CN complete, 0 placeholder mismatches, 16 SEO routes paired).",
  ],
  database: [
    `==> [gate:database] Applying migrations 001..latest to empty database '${slow}'`,
    "", "> qcwarehouse@0.1.0 db:migrate", "> node --env-file-if-exists=.env scripts/migrate.mjs", "",
    ...applied, "==> [gate:database] Running docs/contracts/verify.sql", "BEGIN", "DO", "ROLLBACK",
    "==> [gate:database] Asserting core immutable triggers on expected tables (origin/always enabled)", "DO",
    "==> [gate:database] Empty-DB migrations, verify.sql, and exact table/trigger immutability verified.",
  ],
  build: [
    "==> [gate:build] Running QCW_DEMO=0 npx next build", "▲ Next.js 16.4.5 (Turbopack)", configTiming,
    "  Creating an optimized production build ...", "✓ Compiled successfully in 6.4s",
    "  Running TypeScript ...", "  Collecting page data using 2 workers ...",
    "✓ Generating static pages using 2 workers (5/5) in 334ms", "  Finalizing page optimization ...",
    "Route (app)", "┌ ○ /", `├ ○ /${slow}   `, "ƒ Proxy (Middleware)", "ƒ  (Dynamic)  server-rendered on demand", "",
  ],
  integration: [
    "==> [gate:integration] Creating disposable test database 'qcw_test-gate-300-20'",
    `==> [gate:integration] Running npm run test:integration on 'qcw_test-gate-300-20' (/tmp/${slow}, /tmp/node)`,
    "", "> qcwarehouse@0.1.0 test:integration", "> " + integration, "", "TAP version 13", warning, trace,
    "# Subtest: group", `    # Subtest: ${slow}`, `    ok 1 - ${slow}`, "      ---", "      duration_ms: 0.7",
    "      type: 'test'", "      ...", "    1..1", "ok 1 - group", "  ---", "  duration_ms: 2.1",
    "  type: 'test'", "  ...", ...expected500, "# Subtest: " + checkoutTest, "ok 2 - " + checkoutTest,
    "  ---", "  duration_ms: 3.2", "  type: 'test'", "  ...", "1..2", "# tests 3", "# suites 0", "# pass 3",
    "# fail 0", "# cancelled 0", "# skipped 0", "# todo 0", "# duration_ms 10.024",
  ],
};
const bytes = name => Buffer.from(logs[name].join("\n") + "\n");
function capture(name, overrides = {}) {
  return observeStage({ source, name, after: source, exit_code: 0, output: bytes(name),
    started_at: "2026-09-22T10:00:00.000Z", finished_at: "2026-09-22T10:06:00.000Z", ...overrides });
}
function local(t) {
  const dir = mkdtempSync(join(realpathSync(tmpdir()), "qcw-unsigned-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}
const files = {
  "build-manifest.json": JSON.stringify({ pages: { "/": [] }, rootMainFiles: [slow] }),
  "routes-manifest.json": JSON.stringify({ version: 3, staticRoutes: [], dynamicRoutes: [], headers: [slow] }),
};
function buildFolder(t) {
  const dir = local(t);
  writeFileSync(join(dir, "BUILD_ID"), revision.candidate);
  for (const [name, data] of Object.entries(files)) writeFileSync(join(dir, name), data);
  return dir;
}
function stages(t) {
  const nextDir = buildFolder(t);
  return Object.keys(logs).map((name, i) => capture(name, { nextDir,
    started_at: `2026-09-22T10:0${i}:00.000Z`, finished_at: `2026-09-22T10:1${i}:00.000Z` }));
}

test("five independent local observations retain redacted evidence, never release authority", t => {
  const records = stages(t);
  for (const item of records) {
    assert.equal(item.state, "awaiting_independent_review", item.name);
    assert.equal(item.output_sha256, digest(item.output_utf8));
    assert.equal(item.exit_code, 0);
    assert.equal(observationExitCode(item), 0);
  }
  const pack = assembleUnsignedRun(records.reverse(), source);
  assert.equal(pack.type, "qcw.unsigned-run/v1");
  assert.equal(JSON.stringify(pack).includes(slow), false);
  assert.doesNotMatch(JSON.stringify(pack), /"signature"|"conclusion"|"job_id"|PRODUCTION_APPROVED/);
  const artifacts = pack.observations.find(row => row.name === "build").build.artifacts;
  assert.deepEqual(Object.keys(artifacts), Object.keys(files));
  for (const [name, content] of Object.entries(files)) {
    assert.deepEqual(artifacts[name], { sha256: digest(content), byte_length: Buffer.byteLength(content) });
  }
  // Exercise only the existing verifier's shape and raw-evidence layer.
  // Noncanonical, deliberately invalid signature; never signed or stored.
  const objects = new Map();
  const collectedAt = "2026-09-22T10:22:00.000Z";
  const rows = pack.observations.map((record, i) => {
    objects.set(record.output_sha256, { source: "command", operation: record.command, environment: "github-actions",
      observed_at: collectedAt, output_utf8: record.output_utf8 });
    return { name: record.name, job_id: String(i + 1), run_id: source.run_id, run_attempt: source.run_attempt,
      candidate_git_sha: source.candidate_git_sha, command: record.command, started_at: record.started_at, finished_at: record.finished_at,
      conclusion: "success", exit_code: record.exit_code, output_sha256: record.output_sha256, tests: record.tests };
  });
  for (const [name, value] of Object.entries(files)) objects.set(digest(value), {
    source: "object", operation: ".next/" + name, environment: "github-actions", observed_at: collectedAt, output_utf8: value,
  });
  const manifest = {
    type: "qcw.github-actions.core-contract/v1", ...source, build_id: revision.candidate, attested_at: "2026-09-22T10:20:00.000Z",
    stages: rows, artifacts: Object.fromEntries(Object.entries(artifacts).map(([k, v]) => [k, v.sha256])),
  };
  const code = { environment: "github-actions", operation: "Core contract", observed_at: "2026-09-22T10:23:00.000Z",
    output_utf8: JSON.stringify({ manifest, signature: "X".repeat(86) }) };
  const verify = (entry = code) => verifyCIObjects(revision.candidate, entry, rows[4].output_sha256, ref => objects.get(ref));
  assert.doesNotThrow(() => verify());
  assert.throws(() => verify({ ...code, output_utf8: code.output_utf8.replace(manifest.attested_at, rows[3].finished_at) }));
  assert.throws(() => verify({ ...code, observed_at: rows[4].finished_at }));
  objects.get(rows[4].output_sha256).observed_at = rows[4].finished_at;
  assert.throws(() => verify());
});

test("runner claims must match the exact job, main push workflow and checkout", () => {
  for (const change of [
    { GITHUB_JOB: "integration" }, { GITHUB_ACTIONS: "false" }, { GITHUB_EVENT_NAME: "pull_request" },
    { GITHUB_REF: "refs/heads/other" }, { GITHUB_WORKFLOW_REF: "unsigned" }, { GITHUB_WORKFLOW_SHA: "3".repeat(40) },
    { GITHUB_SHA: "4".repeat(40) }, { GITHUB_REPOSITORY_ID: "../../other" }, { GITHUB_RUN_ATTEMPT: "0" },
    { GITHUB_RUN_ID: "unknown" }, { ImageOS: "ubuntu22" },
  ]) assert.throws(() => sourceFromRunner("build", { ...runner, ...change }, revision));
  assert.throws(() => sourceFromRunner("build", runner, { candidate: revision.candidate, tree: "" }));
  assert.throws(() => capture("all"));
  assert.throws(() => capture("node-checks", { finished_at: "2020-01-01T00:00:00.000Z" }));
  assert.throws(() => capture("node-checks", { finished_at: "2999-01-01T00:00:00.000Z" }));
  assert.equal(capture("node-checks", { after: { ...source, candidate_git_tree: "3".repeat(40) } }).state, "blocked");
});

test("failed, interrupted and skipped observations never form an eligible run", t => {
  const records = stages(t);
  const skipped = bytes("integration").toString().replace("ok 1 - group", "ok 1 - group # SKIP " + slow)
    .replace("# pass 3", "# pass 2").replace("# skipped 0", "# skipped 1");
  const bad = [
    capture("integration", { exit_code: 37 }),
    capture("integration", { exit_code: null }),
    capture("integration", { output: Buffer.from(skipped) }),
    capture("integration", { output: Buffer.from(skipped.replace("# skipped 1", "# skipped 0")) }),
    capture("integration", { output: Buffer.from(skipped.replace("# SKIP", "# TODO")) }),
    capture("integration", { output: Buffer.from(bytes("integration").toString().replace("ok 1 - group", "not ok 1 - group")) }),
    capture("integration", { output: Buffer.from("TAP version 13\n# pass 2\n") }),
  ];
  assert.equal(bad[0].exit_code, 37);
  assert.equal(observationExitCode(bad[0]), 37);
  assert.equal(observationExitCode(bad[1]), 1);
  assert.equal(observationExitCode(bad[2]), 1);
  assert.equal(bad[0].output_sha256, digest(bad[0].output_utf8));
  assert.equal(bad[1].exit_code, null);
  assert.equal(bad[2].tests.skipped, 1);
  for (const item of bad) {
    assert.equal(item.state, "blocked");
    assert.ok(!JSON.stringify(item).includes(slow));
    assert.throws(() => assembleUnsignedRun([...records.slice(0, -1), item], source));
  }
  const py = bytes("python-contracts").toString().replace("... ok", "... skipped " + slow).replace("\nOK\n", "\nOK (skipped=1)\n");
  assert.equal(capture("python-contracts", { output: Buffer.from(py) }).state, "blocked");
});

test("arbitrary diagnostics, malformed bytes, partial commands and missing migrations fail closed", t => {
  const nextDir = buildFolder(t);
  for (const name of Object.keys(logs)) {
    const text = bytes(name);
    const bad = capture(name, { nextDir, output: Buffer.concat([text, Buffer.from("unrecognized: " + slow + "\n")]) });
    assert.equal(bad.state, "blocked");
    assert.equal("output_utf8" in bad, false);
    assert.ok(!JSON.stringify(bad).includes(slow));
    assert.equal(capture(name, { nextDir, output: text.subarray(0, -1) }).state, "blocked");
  }
  for (const output of [Buffer.alloc(2_000_001), Buffer.from([0xff, 0x0a]), Buffer.from("bad\0data\n")]) {
    assert.equal(capture("node-checks", { output }).state, "blocked");
  }
  const missing = bytes("database").toString().replace(applied[0] + "\n", "");
  assert.equal(capture("database", { output: Buffer.from(missing) }).state, "blocked");
  const wrongPlan = bytes("integration").toString().replace("    1..1", "    1..3");
  assert.equal(capture("integration", { output: Buffer.from(wrongPlan) }).state, "blocked");
  const subset = bytes("integration").toString().replace(integration, "node --test tests/one.test.mts");
  assert.equal(capture("integration", { output: Buffer.from(subset) }).state, "blocked");
});

test("the build binds exactly two bounded regular files and a byte-exact BUILD_ID", t => {
  const nextDir = buildFolder(t);
  const observe = () => capture("build", { nextDir });
  const file = join(nextDir, "routes-manifest.json");
  writeFileSync(join(nextDir, "BUILD_ID"), revision.candidate + "\n");
  assert.equal(observe().state, "blocked");
  writeFileSync(join(nextDir, "BUILD_ID"), revision.candidate);
  writeFileSync(file, "{}");
  assert.equal(observe().state, "blocked");
  writeFileSync(file, Buffer.alloc(2_000_001));
  assert.equal(observe().state, "blocked");
  unlinkSync(file);
  assert.equal(observe().state, "blocked");
  const copy = join(nextDir, "other.json");
  writeFileSync(copy, files["routes-manifest.json"]);
  symlinkSync(copy, file);
  assert.equal(observe().state, "blocked");
  unlinkSync(file);
  linkSync(copy, file);
  assert.equal(observe().state, "blocked");
  unlinkSync(file);
  writeFileSync(file, files["routes-manifest.json"]);
  assert.equal(observe().state, "awaiting_independent_review");
  symlinkSync(nextDir, join(nextDir, "alias"));
  assert.equal(capture("build", { nextDir: join(nextDir, "alias") }).state, "blocked");
});

test("re-read package rejects mixed attempts, duplicate stages, changed metadata, logs or counts", t => {
  const records = stages(t);
  assert.throws(() => assembleUnsignedRun(records.slice(1), source));
  assert.throws(() => assembleUnsignedRun([...records, records[0]], source));
  assert.throws(() => assembleUnsignedRun(records, { ...source, candidate_git_tree: "f".repeat(40) }));
  for (const alter of [
    r => { r[2] = r[0]; },
    r => { r[1].source = { ...source, run_attempt: 3 }; },
    r => { r[1].source = { ...source, run_id: "1" }; },
    r => { r[1].source = { ...source, repository_id: "2" }; },
    r => { r[1].source = { ...source, candidate_git_sha: "4".repeat(40) }; },
    r => { r[1].exit_code = 8; },
    r => { r[1].capture_error = "output_limit"; },
    r => { r[2].termination = "start_failed"; },
    r => { r[2].signal = "SIGTERM"; },
    r => { r[1].command = "unverified"; },
    r => { r[1].output_sha256 = digest("wrong"); },
    r => { r[0].tests.passed++; },
    r => { r[3].build.artifacts["other"] = {}; },
    r => { r[3].build.build_id = "9".repeat(40); },
    r => { r[0].output_utf8 = r[0].output_utf8.replace("[tool]", slow); r[0].output_sha256 = digest(r[0].output_utf8); },
  ]) {
    const altered = structuredClone(records);
    alter(altered);
    assert.throws(() => assembleUnsignedRun(altered, source));
  }
});

test("local output stays private, bounded to one safe name and never overwrites a prior run", t => {
  const directory = local(t), record = capture("node-checks");
  saveObservation(directory, record);
  assert.deepEqual(readdirSync(directory), ["qcw-3101-987-2-node-checks.json"]);
  const file = join(directory, readdirSync(directory)[0]);
  assert.equal(statSync(file).mode & 0o777, 0o600);
  assert.deepEqual(JSON.parse(readFileSync(file)), record);
  assert.throws(() => saveObservation(directory, record));
  assert.throws(() => saveObservation(directory, { ...record, name: "../other" }));
  assert.throws(() => saveObservation(directory, { ...record, raw: slow }));
  const alias = join(directory, "alias");
  symlinkSync(directory, alias);
  assert.throws(() => saveObservation(alias, capture("database")));
  const previous = readFileSync(file);
  symlinkSync(file, join(directory, "qcw-3101-987-2-database.json"));
  assert.throws(() => saveObservation(directory, capture("database")));
  assert.ok(readFileSync(file).equals(previous));
});

test("offline assembly reads only the expected five originals and rejects absent, ambiguous or linked files", t => {
  const dir = local(t), records = stages(t);
  for (const record of records.slice(0, 4)) saveObservation(dir, record);
  assert.throws(() => readUnsignedRun(dir, source));
  saveObservation(dir, records[4]);
  assert.deepEqual(readUnsignedRun(dir, source), assembleUnsignedRun(records, source));
  assert.throws(() => readUnsignedRun(dir, { ...source, run_attempt: 1 }));
  const file = join(dir, "qcw-3101-987-2-integration.json");
  const bytes = readFileSync(file);
  writeFileSync(file, '{"exit_code":1,' + bytes.toString().slice(1));
  assert.throws(() => readUnsignedRun(dir, source));
  unlinkSync(file);
  writeFileSync(join(dir, "other"), bytes);
  symlinkSync("other", file);
  assert.throws(() => readUnsignedRun(dir, source));
});

test("only CI Python 3.12 is eligible and only reviewed Next timing and paired pg diagnostics survive", t => {
  const records = stages(t);
  const localOutput = bytes("python-contracts").toString().replace("Python 3.12.", "Python 3.11.");
  const localOnly = capture("python-contracts", { output: Buffer.from(localOutput) });
  assert.equal(localOnly.state, "blocked");
  assert.match(localOnly.output_utf8, /Python 3\.11\./);
  assert.equal(observationExitCode(localOnly), 1);
  assert.throws(() => assembleUnsignedRun([{ ...localOnly, state: "awaiting_independent_review" }, ...records.slice(1)], source));
  const extraBlank = bytes("python-contracts").toString().replace("ok\n\n", "ok\n\n\n");
  assert.equal(capture("python-contracts", { output: Buffer.from(extraBlank) }).state, "blocked");
  const nextDir = buildFolder(t);
  for (const value of [configTiming + " " + slow, "✓ Running next.config.ts took 1000s", "✓ Running some.ts took 5.4s"]) {
    const output = Buffer.from(bytes("build").toString().replace(configTiming, value));
    assert.equal(capture("build", { nextDir, output }).state, "blocked");
  }
  assert.ok(records[3].output_utf8.includes(configTiming));
  assert.ok(records[4].output_utf8.includes(warning.replace("1234567", "[pid]") + "\n" + trace));
  assert.ok(!records[4].output_utf8.includes("1234567"));
  const pair = warning + "\n" + trace;
  for (const value of [warning, trace, trace + "\n" + warning, pair + " " + slow,
    pair.replace("pg@9.0", "other"), pair.replace("1234567", "[pid]"), pair.replace("1234567", "0")]) {
    const output = Buffer.from(bytes("integration").toString().replace(pair, value));
    assert.equal(capture("integration", { output }).state, "blocked");
  }
});

test("only the exact response-loss test may contain two distinct expected HTTP 500 diagnostics", t => {
  const workflow = readFileSync(new URL("./workflow.test.mts", import.meta.url), "utf8");
  const sections = workflow.split('test("' + checkoutTest + '",');
  assert.equal(sections.length, 2);
  const scenario = sections[1].split("\ntest(")[0];
  assert.ok(scenario.includes("`/charges/${entry.charge}/checkout`"));
  assert.deepEqual([...scenario.matchAll(/await c\.fetch\(path\(cases\[(\d+)\]\),body\(cases\[\1\]\),"POST",500,cases\[\1\]\.key\);/g)]
    .map(match => match[1]), ["0", "3"]);
  const canonical = bytes("integration").toString(), pair = expected500.join("\n") + "\n";
  const approved = capture("integration");
  assert.equal(approved.state, "awaiting_independent_review");
  assert.equal(approved.output_utf8.match(/# expected negative scenario: .+HTTP 500/g)?.length, 2);
  assert.doesNotMatch(approved.output_utf8, /\/charges\/|ffff-4fff|request failed/);
  const records = stages(t);
  for (const output of [
    canonical.replace(pair, ""), canonical.replace(pair, expected500[0] + "\n"),
    canonical.replace(pair, pair + expected500[0] + "\n"), canonical.replace(expected500[1], expected500[0]),
    canonical.replace(pair, "").replace("# Subtest: group", pair + "# Subtest: group"),
    canonical.replaceAll(checkoutTest, "Other case"), canonical.replace("ok 2 - " + checkoutTest, "ok 2 - unrelated"),
    canonical.replace("ok 2 - " + checkoutTest, "not ok 2 - " + checkoutTest),
    canonical.replace("POST /charges", "GET /charges"), canonical.replace("undefined", slow),
    canonical.replace("# Subtest: group", expected500[0] + "\n# Subtest: group"),
  ]) {
    const item = capture("integration", { output: Buffer.from(output) });
    assert.equal(item.state, "blocked");
    assert.equal("output_utf8" in item, false);
    assert.throws(() => assembleUnsignedRun([...records.slice(0, -1), item], source));
  }
  const modified = approved.output_utf8.replace("# expected negative scenario:", "# Other:");
  assert.throws(() => assembleUnsignedRun([...records.slice(0, -1), { ...approved, output_utf8: modified,
    output_sha256: digest(modified) }], source));
});

test("a bounded reader drains oversized synthetic output through cleanup and preserves the real exit", async t => {
  for (const status of [37, 0]) {
    const dir = local(t);
    const child = spawn(process.execPath, ["-e", `
      process.stdout.write(Buffer.alloc(2_100_000, 120), () => {
        process.stdout.write("end of stream", () => {
          require("node:fs").writeFileSync("fixture-cleanup", "done", { flag: "wx" });
          process.exitCode = ${status};
        });
      });
    `], { cwd: dir, env: {}, stdio: ["ignore", "pipe", "ignore"] });
    const result = await drainCommand(child);
    assert.equal(readFileSync(join(dir, "fixture-cleanup"), "utf8"), "done");
    assert.equal(result.exit_code, status);
    assert.equal(result.termination, "exited");
    assert.equal(result.capture_error, "output_limit");
    assert.equal(result.output, undefined);
    const record = capture("integration", result);
    assert.equal(record.state, "blocked");
    assert.equal(observationExitCode(record), status || 1);
    assert.equal("output_utf8" in record, false);
    saveObservation(dir, record);
  }
});

test("start failures, signals and stream faults never invent a gate exit or publish raw diagnostics", async t => {
  const dir = local(t);
  const missing = await drainCommand(spawn(join(dir, "not-an-executable"), [], {
    cwd: dir, env: {}, stdio: ["ignore", "pipe", "ignore"],
  }));
  assert.equal(missing.exit_code, null);
  assert.equal(missing.termination, "start_failed");
  const started = capture("node-checks", missing);
  assert.equal(started.state, "blocked");
  assert.equal(observationExitCode(started), 1);
  saveObservation(dir, started);
  for (const fault of ["signaled", "read_error", "unknown", "none"]) {
    const child = Object.assign(new EventEmitter(), { stdout: new EventEmitter() });
    const pending = drainCommand(child);
    child.emit("spawn");
    child.stdout.emit("data", bytes("integration"));
    if (fault === "read_error") child.stdout.emit("error", new Error(slow));
    const exit = fault === "read_error" ? 17 : fault === "none" ? 0 : null;
    child.emit("close", exit, fault === "signaled" ? "SIGTERM" : null);
    const result = await pending;
    assert.equal(result.exit_code, exit);
    assert.equal(result.termination, exit === null ? fault : "exited");
    assert.equal(result.signal, fault === "signaled" ? "SIGTERM" : null);
    assert.equal(result.capture_error, fault === "read_error" ? "read_error" : null);
    const record = capture("integration", result);
    assert.equal(record.state, fault === "none" ? "awaiting_independent_review" : "blocked");
    assert.equal(observationExitCode(record), exit ?? 1);
    assert.ok(!JSON.stringify(record).includes(slow));
    saveObservation(local(t), record);
  }
});
