// Export only reviewed command grammar. Dynamic test titles, paths and DB
// names never cross this boundary. A new diagnostic needs review, not a
// catch-all regex or a "sanitized" copy of arbitrary application output.
import { stripVTControlCharacters } from "node:util";
import { readFileSync, readdirSync } from "node:fs";

const integrationCommand = "> " + JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"))
  .scripts["test:integration"];
const testFiles = "> node --env-file-if-exists=.env --import tsx --test --test-concurrency=1 [test-files]";
const migrations = readdirSync(new URL("../packages/db/migrations/", import.meta.url))
  .filter(name => /^\d+_.+\.sql$/.test(name)).sort();
const pgNotice = "DeprecationWarning: Calling client.query() when the client is already executing a query is deprecated " +
  "and will be removed in pg@9.0. Use async/await or an external async flow control mechanism instead.";
const pgTrace = "# (Use `node --trace-deprecation ...` to show where the warning was created)";
const noEnv = ".env not found. Continuing without it.";

function check(ok) {
  if (!ok) throw new Error("Unrecognized or incomplete gate output.");
}

function totals(total, passed, failed = 0, cancelled = 0, skipped = 0, todo = 0) {
  check(total > 0 && total === passed + failed + cancelled + skipped + todo);
  return { total, passed, failed, cancelled, skipped, todo, skip_reasons: skipped ? ["[redacted]"] : [] };
}

function python(lines) {
  // Recognize local 3.11 transcripts without changing the version. Only
  // 3.12 is eligible for CI in stageWithLog, including on offline re-read.
  check(/^==> \[gate:python-contracts\] Using .+ \(Python 3\.(?:11|12)\.\d{1,3}\)$/.test(lines[0]));
  lines[0] = lines[0].replace(/Using .+ \(Python/, "Using [tool] (Python");
  check(/^\d{1,5} tasks \(\d{1,5} historical \+ \d{1,5} active\), E1–E\d{1,5}, \d{1,5} pages, \d{1,5} implementation cases, \d{1,5} AT groups, \d{1,5} production gates, \d{1,5} transaction operations$/.test(lines[1]));
  let i = 2, passed = 0, skipped = 0;
  for (; i < lines.length && lines[i] !== "-".repeat(70); i++) {
    if (lines[i] === "" && lines[i + 1] === "-".repeat(70)) continue;
    const row = /^test_.+ \.\.\. (ok|skipped .+)$/.exec(lines[i]);
    check(row);
    const ok = row[1] === "ok";
    if (ok) passed++; else skipped++;
    lines[i] = "test_[redacted] ... " + (ok ? "ok" : "skipped [redacted]");
  }
  const count = /^Ran (\d{1,5}) tests? in \d{1,6}(?:\.\d{1,6})?s$/.exec(lines[i + 1]);
  check(count && i + 4 === lines.length && !lines[i + 2] &&
    lines[i + 3] === (skipped ? `OK (skipped=${skipped})` : "OK"));
  return totals(Number(count[1]), passed, 0, 0, skipped);
}

function npm(lines, script) {
  const index = lines.indexOf("> qcwarehouse@0.1.0 " + script);
  check(index > 0 && lines[index - 1] === "");
  return index;
}

function nodeChecks(lines) {
  check(/^==> \[gate:node-checks\] Using .+ \(v22\.\d{1,3}\.\d{1,3}\)$/.test(lines[0]));
  lines[0] = lines[0].replace(/Using .+ \(v22/, "Using [tool] (v22");
  check(npm(lines, "check") === 2 && lines[3] === "> tsc --noEmit" &&
    npm(lines, "check:i18n") === 6 && lines[4] === "" &&
    lines[7] === "> node --import tsx scripts/check-i18n.mjs" && lines[8] === "" &&
    /^i18n CI check OK: \d{1,6} fixed keys \(en-US\/zh-CN complete, 0 placeholder mismatches, \d{1,5} SEO routes paired\)\.$/.test(lines[9]) &&
    lines.length === 10);
  return null;
}

function database(lines, projected) {
  const prefix = "==> [gate:database] ";
  check(/^==> \[gate:database\] Applying migrations 001\.\.latest to empty database '[^']+'$/.test(lines[0]));
  lines[0] = prefix + "Applying migrations 001..latest to empty database '[database]'";
  check(npm(lines, "db:migrate") === 2 && lines[3] === "> node --env-file-if-exists=.env scripts/migrate.mjs" && !lines[4]);
  let i = lines[5] === noEnv ? 6 : 5;
  check(migrations.length > 0);
  for (const name of migrations) {
    const label = "Applied " + name.split("_")[0] + "_[migration].sql";
    check(lines[i] === (projected ? label : "Applied " + name));
    lines[i++] = label;
  }
  check(i > 5 && lines.slice(i).join("\n") === [
    prefix + "Running docs/contracts/verify.sql", "BEGIN", "DO", "ROLLBACK",
    prefix + "Asserting core immutable triggers on expected tables (origin/always enabled)", "DO",
    prefix + "Empty-DB migrations, verify.sql, and exact table/trigger immutability verified.",
  ].join("\n"));
  return null;
}

function build(lines) {
  check(lines[0] === "==> [gate:build] Running QCW_DEMO=0 npx next build");
  const milestones = ["Creating an optimized production build", "Compiled successfully", "Finalizing page optimization",
    "Route (app)", "server-rendered on demand"];
  let next = 0;
  for (let i = 1; i < lines.length; i++) {
    const s = lines[i].trim();
    if (/^(?:[┌├└] [○ƒ●◐] |[│└├] +)\/\S*$/.test(s)) lines[i] = s.replace(/\/\S*$/, "/[route]");
    else if (/^(?:Attention: Next\.js now collects completely anonymous telemetry regarding usage\.|This information is used to shape Next\.js' roadmap and prioritize features\.|You can learn more, including how to opt-out if you'd not like to participate in this anonymous program, by visiting the following URL:|https:\/\/nextjs\.org\/telemetry)$/.test(s)) continue;
    else check(!s || /^▲ Next\.js 16\.\d{1,3}\.\d{1,3}(?: \(Turbopack\))?$/.test(s) ||
      /^✓ Running next\.config\.ts took \d{1,3}(?:\.\d{1,3})?s$/.test(s) ||
      /^(?:✓ )?(?:Creating an optimized production build|Compiled successfully|Running TypeScript|Finished TypeScript|Collecting page data|Generating static pages|Finalizing page optimization|Collecting build traces)(?: using \d{1,3} workers?)?(?: \(\d{1,5}\/\d{1,5}\))?(?: in \d{1,6}(?:\.\d{1,4})?(?:ms|s|m))?(?: \.\.\.)?$/.test(s) ||
      /^(?:Route \(app\)|ƒ Proxy \(Middleware\)|○ +\(Static\) +prerendered as static content|ƒ +\(Dynamic\) +server-rendered on demand)$/.test(s));
    if (next < milestones.length && s.includes(milestones[next])) next++;
  }
  // Next closes the dynamic-route legend with a blank line. Reject a
  // truncated stream even if all earlier milestones were present.
  check(next === milestones.length && lines.at(-1) === "" &&
    /^ƒ +\(Dynamic\) +server-rendered on demand$/.test(lines.at(-2)?.trim()));
  return null;
}

// workflow.test.mts deliberately loses two checkout responses. Keep both
// expected failures visible, with no URI, UUID or variable error detail.
const checkoutTest = "Checkout deadlines persist across response loss, expire remotely with recovery " +
  "and distinguish late payments from late callbacks";
const checkoutLabel = "[checkout response-loss recovery]";
const checkoutFailure = /^# QC Warehouse request failed POST \/charges\/([a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12})\/checkout \{ name: 'Error', code: undefined \}$/;
const expectedFirst = "# expected negative scenario: checkout response loss (HTTP 500 1/2)";
const expectedSecond = "# expected negative scenario: checkout response loss (HTTP 500 2/2)";

function integration(lines, projected) {
  check(/^==> \[gate:integration\] Creating disposable test database '(?:qcw_test-gate-[0-9-]+|\[database\])'$/.test(lines[0]) &&
    /^==> \[gate:integration\] Running npm run test:integration on '(?:qcw_test-gate-[0-9-]+|\[database\])' \(.+, .+\)$/.test(lines[1]));
  check(lines[0].split("'")[1] === lines[1].split("'")[1]);
  lines[0] = "==> [gate:integration] Creating disposable test database '[database]'";
  lines[1] = "==> [gate:integration] Running npm run test:integration on '[database]' ([tool], [tool])";
  const first = lines[6] === noEnv ? 7 : 6;
  check(npm(lines, "test:integration") === 3 && lines[4] === (projected ? testFiles : integrationCommand) &&
    lines[5] === "" && lines[first] === "TAP version 13");
  lines[4] = testFiles;
  const end = lines.length - 9;
  const summary = /^1\.\.(\d{1,6})\n# tests (\d{1,6})\n# suites (\d{1,6})\n# pass (\d{1,6})\n# fail (\d{1,6})\n# cancelled (\d{1,6})\n# skipped (\d{1,6})\n# todo (\d{1,6})\n# duration_ms \d{1,7}(?:\.\d{1,9})?$/.exec(lines.slice(end).join("\n"));
  check(summary);
  const levels = new Map([[0, 0]]), pending = new Set();
  let count = 0, skips = 0, todos = 0, failed = 0;
  const title = projected ? checkoutLabel : checkoutTest;
  let checkoutStart = -1;
  for (let i = first + 1; i < end; i++) {
    if (lines[i] === expectedFirst || lines[i].startsWith("# QC Warehouse request failed")) {
      check(checkoutStart < 0 && !pending.size && levels.size === 1 && i + 3 < end &&
        integrationCommand.split(" ").includes("tests/workflow.test.mts") &&
        lines[i + 2] === "# Subtest: " + title && lines[i + 3] === `ok ${levels.get(0) + 1} - ${title}`);
      if (projected) {
        check(lines[i] === expectedFirst && lines[i + 1] === expectedSecond);
      } else {
        const firstId = checkoutFailure.exec(lines[i])?.[1], secondId = checkoutFailure.exec(lines[i + 1])?.[1];
        check(firstId && secondId && firstId !== secondId);
      }
      checkoutStart = i;
      lines[i] = expectedFirst;
      lines[++i] = expectedSecond;
      continue;
    }
    const row = /^( {0,40})(not ok|ok) (\d{1,6}) - (.+)$/.exec(lines[i]);
    if (row) {
      count++;
      const indent = row[1].length;
      check(pending.delete(indent) && !levels.has(indent + 4) && Number(row[3]) === levels.get(indent) + 1);
      levels.set(indent, Number(row[3]));
      if (row[2] === "not ok") failed++;
      const marker = / # (SKIP|TODO)\b/i.exec(row[4])?.[1].toUpperCase();
      if (marker === "SKIP") skips++;
      if (marker === "TODO") todos++;
      const checkout = checkoutStart >= 0 && i === checkoutStart + 3;
      check(checkout === (row[4] === title));
      lines[i] = row[1] + row[2] + " " + row[3] + " - " + (checkout ? checkoutLabel : "[test]") +
        (marker ? " # " + marker + " [redacted]" : "");
    } else if (/^ {0,40}# Subtest: .+$/.test(lines[i])) {
      const indent = lines[i].indexOf("#");
      check(indent % 4 === 0 && !pending.has(indent) && (!indent || pending.has(indent - 4)));
      pending.add(indent);
      if (!levels.has(indent)) levels.set(indent, 0);
      const checkout = checkoutStart >= 0 && i === checkoutStart + 2;
      check(checkout === (lines[i].trim() === "# Subtest: " + title));
      lines[i] = lines[i].replace(/: .+$/, checkout ? ": " + checkoutLabel : ": [test]");
    } else if (/^ {4,40}1\.\.\d{1,6}$/.test(lines[i])) {
      const indent = lines[i].indexOf("1");
      check(!pending.has(indent) && Number(lines[i].slice(indent + 3)) === levels.get(indent));
      levels.delete(indent);
    } else if (lines[i].startsWith("# (node:")) {
      const prefix = projected ? /^# \(node:\[pid\]\) / : /^# \(node:[1-9]\d{0,8}\) /;
      check(prefix.test(lines[i]) && lines[i].replace(prefix, "") === pgNotice &&
        i + 1 < end && lines[i + 1] === pgTrace);
      lines[i++] = "# (node:[pid]) " + pgNotice;
    } else {
      check(lines[i] === "# " + noEnv || /^ {1,44}(?:---|\.\.\.|type: '(?:test|suite)'|duration_ms: \d{1,7}(?:\.\d{1,9})?)$/.test(lines[i]));
    }
  }
  const [, plan, tests, suites, passed, failures, cancelled, skipped, todo] = summary.map(Number);
  check(checkoutStart >= 0 && levels.size === 1 && levels.get(0) === plan && plan > 0 && !pending.size && count === tests + suites &&
    skipped === skips && todo === todos && failed === failures + cancelled);
  return totals(tests, passed, failures, cancelled, skipped, todo);
}

export const maxLogBytes = 2_000_000;
const parsers = new Map([["python-contracts", python], ["node-checks", nodeChecks],
  ["database", database], ["build", build], ["integration", integration]]);
export const stages = Object.freeze([...parsers.keys()]);

export function projectLog(name, bytes, projected = false) {
  check(parsers.has(name) && Buffer.isBuffer(bytes) && bytes.length <= maxLogBytes);
  const text = stripVTControlCharacters(new TextDecoder("utf-8", { fatal: true }).decode(bytes)).replaceAll("\r\n", "\n");
  check(text.endsWith("\n") && !/[\u0000-\u0009\u000b-\u001f\u007f]/.test(text));
  const lines = text.slice(0, -1).split("\n");
  check(lines.every(line => line.length <= 32768));
  const tests = parsers.get(name)(lines, projected);
  const output_utf8 = lines.join("\n") + "\n";
  check(Buffer.byteLength(output_utf8) <= maxLogBytes);
  return { output_utf8, tests };
}
