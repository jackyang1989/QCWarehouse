"""Check the schedule, K01/L03/K03/K04/L04 DAG closure, and shared transaction schemas. Requires PyYAML and jsonschema."""
from pathlib import Path
import hashlib
import json
import os
import re
import subprocess
import sys
import yaml
from jsonschema import Draft202012Validator

DOCS = Path(__file__).resolve().parents[1]
board = (DOCS / "开发排期与任务台账.md").read_text()
spec = (DOCS / "开发规格.md").read_text()
prd = (DOCS / "QCWarehouse_PRD_v3_MultiCategory.md").read_text()
matrix = (DOCS / "生产级统一重构分包排期与需求追踪矩阵.md").read_text()
contract = yaml.safe_load((DOCS / "contracts/core.openapi.yaml").read_text())

STRICT_TASK_RE = re.compile(r"^TASK-[0-9]{3}[A-Z]?$")
ANY_TASK_TOKEN_RE = re.compile(r"\bTASK-[A-Za-z0-9]+\b")
GATE_TOKEN_RE = re.compile(r"\b[A-Z][A-Z0-9_]+_(?:VERIFIED|APPROVED|COMPLETED)\b")


def require(condition, message):
    if not condition:
        raise ValueError(message)


def extract_strict_tasks(text, context):
    tokens = ANY_TASK_TOKEN_RE.findall(text)
    for token in tokens:
        require(STRICT_TASK_RE.match(token), f"Malformed task ID '{token}' in {context}")
    return tokens


def section_slice(text, start_heading, end_heading=None):
    # Never treat headings cited in historical/evidence cells as real sections.
    for heading in (start_heading, end_heading):
        if heading:
            require(text.count("\n" + heading + "｜") == 1, f"Missing or duplicate section {heading}")
    start = text.find("\n" + start_heading + "｜")
    require(start != -1, f"Missing section {start_heading}")
    start += 1
    if end_heading is None:
        return text[start:]
    end = text.find("\n" + end_heading + "｜", start + len(start_heading))
    require(end != -1, f"Missing section {end_heading}")
    return text[start:end + 1]


def check_ledger_tables(text, headers):
    # Markdown also renders rows with no space or an indented leading pipe.
    # They must not be able to hide an additional receipt from either parser.
    seen = set()
    for line in text.splitlines():
        if not line.lstrip().startswith("|"):
            continue
        require(line.startswith("| ") and line.endswith(" |"), "Malformed acceptance table row")
        first = line.split("|")[1].strip()
        if first in headers:
            require(first not in seen and line == headers[first], f"Invalid acceptance header: {first}")
            seen.add(first)
        elif first.startswith("---"):
            require(re.fullmatch(r"\|(?: --- \|){3,6}", line), "Invalid acceptance table separator")
        else:
            require(not first.startswith(("工作包", "任务 /", "原始用例", "AT/T", "正式门禁")),
                    "Invalid acceptance table row")
    require(seen == set(headers), "Missing acceptance table header")


l03_text = section_slice(board, "## L03", "## L04")
check_ledger_tables(l03_text, {
    "任务 / 计划日": "| 任务 / 计划日 | 工作与验收产出 | 完整前置任务（与K01一致，含A/B） | 负责人 | 状态 | 结果与证据 |",
})


# 1. Parse all board tasks (L02 historical 174 + L03 active 90) with strict TASK-[0-9]{3}[A-Z]?
tasks = {}
l02_tasks = {}
l03_tasks = {}
l03_rows = {}
historical_owner = {
    **dict.fromkeys(("TASK-194", "TASK-195", "TASK-196", "TASK-198", "TASK-200", "TASK-201"), "原负责人待核"),
    **dict.fromkeys(("TASK-202", "TASK-203", "TASK-204"), "Gemini / codex-antigravity"),
}
in_section = None
for row in board.splitlines():
    if row.startswith("## L02"):
        in_section = "L02"
    elif row.startswith("## L03"):
        in_section = "L03"
    elif row.startswith("## "):
        in_section = None
    if not row.startswith("| TASK-"):
        continue
    cells = [cell.strip() for cell in row.strip("|").split("|")]
    task = cells[0].split()[0]
    require(STRICT_TASK_RE.match(task), f"Invalid task ID format: {task}")
    window = re.search(r"E(\d+)–E(\d+)$", cells[0])
    require(window and task not in tasks, f"Invalid task window or duplicate {task}")
    deps = extract_strict_tasks(cells[2], f"board {task} deps")
    require(task not in deps, f"Self dependency at {task}")
    entry = (int(window[1]), int(window[2]), deps)
    tasks[task] = entry
    if in_section == "L02":
        l02_tasks[task] = entry
    elif in_section == "L03":
        require(len(cells) == 6, f"Invalid L03 column count at {task}")
        owner, status, result = cells[3:]
        require(status in {"待领取", "进行中", "阻塞", "待联调", "待验收", "已完成"}, f"Invalid L03 state at {task}")
        if status != "待领取":
            legacy = owner == historical_owner.get(task) and status == "待验收"
            named = owner not in {"", "-", "—", "待领取", "待登记", "待核", "原负责人待核", "待验收", "待补"}
            require(legacy or (named and not re.search(r"[/、，,;；]", owner)), f"Invalid L03 owner at {task}")
            require(result not in {"", "-", "—", "待登记", "待补"}, f"Missing L03 evidence at {task}")
        l03_rows[task] = cells
        l03_tasks[task] = entry

require(len(l02_tasks) == 174, f"Expected 174 historical L02 tasks, found {len(l02_tasks)}")
require(len(l03_tasks) == 90, f"Expected 90 active L03 tasks, found {len(l03_tasks)}")

previous_end = 0
for task, (start, end, deps) in sorted(tasks.items(), key=lambda pair: pair[1][0]):
    require(start == previous_end + 1 and start <= end, f"Overlap or gap at {task}")
    for dep in deps:
        require(dep in tasks and tasks[dep][1] < start, f"{task} cannot start before {dep}")
    previous_end = end

# Explicit cycle detection over full board DAG
visiting, visited = set(), set()


def check_cycle(node, graph):
    visiting.add(node)
    for dep in graph[node]:
        require(dep in graph, f"Unknown dependency {dep} from {node}")
        require(dep not in visiting, f"Dependency cycle involving {node} -> {dep}")
        if dep not in visited:
            check_cycle(dep, graph)
    visiting.remove(node)
    visited.add(node)


board_graph = {t: info[2] for t, info in tasks.items()}
for t in board_graph:
    if t not in visited:
        check_cycle(t, board_graph)


def unique_ids(pattern, source):
    ids = re.findall(pattern, source, re.MULTILINE)
    require(len(set(ids)) == len(ids), f"Duplicate ID in {pattern}")
    return set(ids)


# 2. Validate PAGE, T, and AT IDs with strict A/B task references
pages = unique_ids(r"^\| (PAGE-[A-Z]\d+[a-z]?) ·", spec)
tests = unique_ids(r"^\| (T\d+) \|", spec)
gates = unique_ids(r"^\| (AT-\d+) \|", prd)

for row in prd.splitlines():
    if row.startswith("| AT-"):
        cells = [cell.strip() for cell in row.strip("|").split("|")]
        owner = re.search(r"(TASK-[0-9]{3}[A-Z]?) / (T[0-9]+) \|$", row)
        require(owner and owner[1] in tasks and owner[2] in tests, f"Unmapped gate: {row}")
        # Verify strict task tokens in col 3 (实施责任) and ensure main owner matches col 3 (no parent substitution)
        impl_match = re.search(r"实施责任：([^；]+)", cells[2])
        if impl_match:
            impl_tasks = extract_strict_tasks(impl_match.group(1), f"PRD {cells[0]} 实施责任")
            require(impl_tasks and all(t in tasks for t in impl_tasks), f"Unknown impl task in {cells[0]}")
            require(
                owner[1] in impl_tasks,
                f"AT owner drift at {cells[0]}: end-of-row '{owner[1]}' not in 实施责任 {impl_tasks}",
            )

for row in spec.splitlines():
    if re.match(r"^\| PAGE-\w+ ·", row):
        last_col = row.split("|")[-2]
        task_refs = extract_strict_tasks(last_col, f"Spec PAGE row {row[:30]}")
        legacy_d_refs = [f"TASK-{int(d):03}" for d in re.findall(r"\bD(\d+)\b", last_col)]
        all_refs = task_refs + legacy_d_refs
        require(all_refs and all(ref in tasks for ref in all_refs), f"Unscheduled page: {row}")

# 3. Validate K01 vs L03 exact parity (90 tasks, full A/B deps, E-windows, cycle-free, TASK-243 closure)
k01_text = section_slice(matrix, "## K01", "## K02")
k01_tasks = {}
for row in k01_text.splitlines():
    if not row.startswith("| TASK-"):
        continue
    cells = [cell.strip() for cell in row.strip("|").split("|")]
    tid = cells[0].split()[0]
    require(STRICT_TASK_RE.match(tid) and tid not in k01_tasks, f"Invalid or duplicate K01 task: {tid}")
    deps = extract_strict_tasks(cells[2], f"K01 {tid} deps")
    require(tid not in deps, f"K01 self dependency at {tid}")
    ewin = re.search(r"^E(\d+)–E(\d+)$", cells[6])
    require(ewin, f"Invalid K01 E-window at {tid}: {cells[6]}")
    k01_tasks[tid] = (int(ewin[1]), int(ewin[2]), deps)

require(
    set(k01_tasks) == set(l03_tasks),
    f"K01 vs L03 task set mismatch: {set(k01_tasks) ^ set(l03_tasks)}",
)
for tid, (ks, ke, kdeps) in k01_tasks.items():
    ls, le, ldeps = l03_tasks[tid]
    require((ks, ke) == (ls, le), f"K01 vs L03 E-window drift at {tid}: E{ks}–E{ke} != E{ls}–E{le}")
    require(set(kdeps) == set(ldeps), f"K01 vs L03 dependency drift at {tid}: {sorted(kdeps)} != {sorted(ldeps)}")

k01_graph = {t: info[2] for t, info in k01_tasks.items()}
k01_anc = {}


def ancestors(node):
    if node in k01_anc:
        return k01_anc[node]
    acc = set()
    for dep in k01_graph[node]:
        require(dep in k01_graph, f"K01 unknown dependency {dep} from {node}")
        acc.add(dep)
        acc |= ancestors(dep)
    k01_anc[node] = acc
    return acc


for tid in k01_graph:
    ancestors(tid)

require(
    (k01_anc["TASK-243"] | {"TASK-243"}) == set(k01_tasks),
    f"TASK-243 DAG closure misses: {sorted(set(k01_tasks) - k01_anc['TASK-243'] - {'TASK-243'})}",
)

# 4. Validate K03 67 production gates transitive closure + L04/K04 parity
k03_text = section_slice(matrix, "## K03", "## K04")
k03_gates = {}
k03_requirements = {}
case_rows = [row for row in section_slice(spec, "## S13", "## S14").splitlines()
             if row.startswith("| ") and not row.startswith(("| ---", "| 原始ID"))]
require(len(case_rows) == 368, "Invalid S13 registration count")
case_rows += [row for row in spec.splitlines() if re.match(r"^\| T\d+ \|", row)]
case_rows += [row for row in prd.splitlines() if re.match(r"^\| AT-\d+ \|", row)]
case_ids = [row.split("|")[1].strip() for row in case_rows]
case_tasks = {}
for case_id, row in zip(case_ids, case_rows):
    cells = row.split("|")
    owner_cell = cells[-2] if re.fullmatch(r"T\d+", case_id) else cells[-3]
    owners = extract_strict_tasks(owner_cell.split("冻结复验")[0], f"Implementation at {case_id}")
    require(owners and set(owners).issubset(k01_tasks), f"Missing or invalid case owner: {case_id}")
    case_tasks[case_id] = list(dict.fromkeys(owners))
require(tests == {f"T{i:02}" for i in range(1, 148)} and gates == {f"AT-{i:02}" for i in range(1, 83)},
        "Invalid S14 or P08 registration")
require(len(set(case_ids)) == len(case_ids) == 597, "Invalid original acceptance scope")
for row in k03_text.splitlines():
    if not row.startswith("| ") or row.startswith("| ---") or row.startswith("| 门禁"):
        continue
    cells = [cell.strip() for cell in row.strip("|").split("|")]
    gate_name = cells[0]
    require(len(cells) == 5, f"Invalid K03 column count at {gate_name}")
    require(GATE_TOKEN_RE.fullmatch(gate_name) and gate_name not in k03_gates, f"Invalid or duplicate K03 gate: {gate_name}")
    assertions = [token.strip() for token in cells[2].split(",")]
    require(len(assertions) == len(set(assertions)) and set(assertions).issubset(case_ids),
            f"Invalid K03 original assertion at {gate_name}")
    evidence_tasks = extract_strict_tasks(cells[3], f"K03 {gate_name} evidence")
    signoff_tokens = extract_strict_tasks(cells[4], f"K03 {gate_name} signoff")
    require(len(signoff_tokens) == 1 and signoff_tokens[0] in k01_tasks, f"Invalid K03 signoff task at {gate_name}")
    signoff = signoff_tokens[0]
    require(evidence_tasks and all(t in k01_tasks for t in evidence_tasks), f"Unknown K03 evidence task at {gate_name}")
    needed = {task for token in assertions for task in case_tasks[token]}
    require(needed.issubset(evidence_tasks), f"Missing case prerequisites in K03 {gate_name}: {needed - set(evidence_tasks)}")
    closure = k01_anc[signoff] | {signoff}
    missing = [t for t in evidence_tasks if t not in closure]
    require(not missing, f"Premature K03 gate {gate_name} at {signoff}: evidence {missing} not in DAG closure")
    k03_gates[gate_name] = signoff
    k03_requirements[gate_name] = {"owner": signoff, "tasks": evidence_tasks, "cases": assertions}

require(len(k03_gates) == 67, f"Expected 67 K03 production gates, found {len(k03_gates)}")

l04_text = section_slice(board, "## L04", "## L05")
check_ledger_tables(l04_text, {
    "工作包": "| 工作包 | 状态 | SHA/证据/Reviewer |",
    "原始用例": "| 原始用例 | 状态 | 证据 |",
    "AT/T": "| AT/T | 状态 | 证据 |",
    "正式门禁": "| 正式门禁 | 综合签收任务（K03） | 状态 | 证据 |",
})
l04_gates = {}
l04_rows = {}
packages = {f"PKG-{i}" for i in range(12)}
for row in l04_text.splitlines():
    if row.startswith("| ") and not row.startswith(("| ---", "| 工作包 |", "| 原始用例 |", "| AT/T |", "| 正式门禁 |")):
        cells = [cell.strip() for cell in row.strip("|").split("|")]
        name = cells[0]
        require(name not in l04_rows and name in (set(case_ids) | packages | set(k03_gates)),
                f"Unknown or duplicate L04 entry: {name}")
        require(len(cells) == (4 if name in k03_gates else 3), f"Invalid L04 column count at {name}")
        l04_rows[name] = cells
    m = re.match(r"^\|\s*([A-Z][A-Z0-9_]+_(?:VERIFIED|APPROVED|COMPLETED))\s*\|\s*([^|]+)\s*\|", row)
    if not m:
        continue
    gate_name = m.group(1)
    owner_tokens = extract_strict_tasks(m.group(2), f"L04 {gate_name}")
    require(len(owner_tokens) == 1 and gate_name not in l04_gates, f"Invalid or duplicate L04 gate: {gate_name}")
    l04_gates[gate_name] = owner_tokens[0]
    require(m.group(2).strip() == owner_tokens[0], f"Invalid L04 gate owner: {gate_name}")

require(
    l04_gates == k03_gates,
    f"K03 vs L04 gate owner drift: {[(g, k03_gates.get(g), l04_gates.get(g)) for g in sorted(set(k03_gates) | set(l04_gates)) if k03_gates.get(g) != l04_gates.get(g)]}",
)

k04_text = section_slice(matrix, "## K04", "## K05")
k04_gate_owners = {}
for row in k04_text.splitlines():
    if not row.startswith("| TASK-"):
        continue
    cells = [cell.strip() for cell in row.strip("|").split("|")]
    tid = cells[0].split()[0]
    require(STRICT_TASK_RE.match(tid) and tid in k01_tasks, f"Invalid K04 task: {tid}")
    for gate_name in GATE_TOKEN_RE.findall(cells[4]):
        require(gate_name not in k04_gate_owners, f"Duplicate K04 gate assignment: {gate_name}")
        k04_gate_owners[gate_name] = tid

require(
    k04_gate_owners == k03_gates,
    f"K03 vs K04 gate owner drift: {[(g, k03_gates.get(g), k04_gate_owners.get(g)) for g in sorted(set(k03_gates) | set(k04_gate_owners)) if k03_gates.get(g) != k04_gate_owners.get(g)]}",
)

# The index is generated from the authoritative rows, not from the current
# check-off status. Content drift (even a substitution by another real ID)
# requires a deliberate source/index review, never a run-time auto-update.
obligations = dict(zip(case_ids, case_rows))
package_members = {}
task_bindings = {}
for row in k03_text.splitlines():
    if row.startswith("| ") and row.split("|")[1].strip() in k03_gates:
        obligations[row.split("|")[1].strip()] = row
for body in re.split(r"(?m)^### (?=PKG-)", k01_text)[1:]:
    pkg = body.splitlines()[0].strip()
    rows = [row for row in body.splitlines() if row.startswith("| TASK-")]
    require(pkg in packages and pkg not in package_members and rows, f"Invalid K01 package: {pkg}")
    package_members[pkg] = []
    obligations[pkg] = "\n".join([pkg, *rows])
    for row in rows:
        cols = [col.strip() for col in row.strip("|").split("|")]
        tid = cols[0]
        package_members[pkg].append(tid)
        # Bind the read-only L03 projection, not the mutable owner/state/evidence.
        # Rebuilding the index cannot bless a different task, package or DAG.
        binding = [f"{tid} / {pkg} · {cols[6]}", cols[3] + "；准出：" + cols[4], cols[2]]
        require(l03_rows[tid][:3] == binding, f"K01 vs L03 task binding drift at {tid}")
        task_bindings[tid] = hashlib.sha256(json.dumps(binding, ensure_ascii=False, separators=(",", ":")).encode()).hexdigest()
        obligations[tid] = row
require(set(obligations) == packages | set(case_ids) | set(k03_gates) | set(k01_tasks), "Incomplete release assertions")
assertion_hashes = {key: hashlib.sha256(value.encode()).hexdigest() for key, value in obligations.items()}
scope_text = "\n".join(f"{key}:{value}" for key, value in assertion_hashes.items())
scope = {
    "scope_sha256": hashlib.sha256(scope_text.encode()).hexdigest(),
    "assertions": assertion_hashes,
    "cases": case_tasks,
    "tasks": k01_graph,
    "packages": package_members,
    "task_bindings": task_bindings,
    "gates": k03_requirements,
}
if sys.argv[1:] == ["--print-release-scope"]:
    # Keep one obligation per line for a reviewable diff.
    print("{")
    print('  "scope_sha256": ' + json.dumps(scope["scope_sha256"]) + ",")
    for part in ("assertions", "cases", "tasks", "packages", "task_bindings", "gates"):
        print('  "' + part + '": {')
        print(",\n".join("    " + json.dumps(key) + ": " + json.dumps(value) for key, value in scope[part].items()))
        print("  }" + ("" if part == "gates" else ","))
    print("}")
    sys.exit(0)
require(scope == json.loads((DOCS / "contracts/release-scope.json").read_text()),
        "Production acceptance scope drift: check S13/S14/P08/K01/K03 and rebuild the release index")
require(set(l04_rows) == packages | set(case_ids) | set(k03_gates), "Incomplete L04 coverage")
receipt = re.compile(r"TASK243:([0-9a-f]{40}):([a-f0-9-]{36}):([a-f0-9-]{36}):[0-9a-f]{64}$")
signed = set()
candidates = set()
for name, cells in l04_rows.items():
    status, proof = cells[-2:]
    waiting, accepted = (("未验收", "已验收") if name in k03_gates else
                         ("待准出", "已准出") if name in packages else ("待实际执行", "已通过"))
    if status == waiting:
        require(proof == "待登记", f"Inconsistent pending L04 evidence: {name}")
        continue
    if status in {"已执行待复核", "未通过", "待复验"}:
        require(proof not in {"", "待登记", "-", "—"} and "TASK243:" not in proof, f"Missing L04 result: {name}")
        continue
    require(status == accepted or (name == "WHATSAPP_CHANNEL_LIVE_VERIFIED" and status == "PENDING_EXTERNAL_VALIDATION"),
            f"Invalid L04 state: {name}")
    match = receipt.fullmatch(proof)
    require(match and match[2] != match[3], f"Invalid L04 acceptance receipt: {name}")
    signed.add(name)
    candidates.add(match[1])
for name, cells in l03_rows.items():
    if cells[4] == "已完成":
        require(all(l03_rows[dep][4] == "已完成" for dep in k01_graph[name]), f"Premature L03 completion: {name}")
        require(cells[5] not in {"待验收", "未执行", "待验证"}, f"Missing L03 completion evidence: {name}")
        if name in k03_gates.values():
            require(all(g in signed for g, owner in k03_gates.items() if owner == name),
                    f"Missing independent acceptance for {name}")
if signed:
    require(signed == set(l04_rows) and len(candidates) == 1, "Incomplete or mixed-candidate L04 acceptance")
    require(all(row[4] == "已完成" for row in l03_rows.values()), "Incomplete L03 prerequisites")
    # The post-freeze commit may contain receipts, never changed executable
    # sources. The signature and embedded ledger must also match this checkout.
    candidate = candidates.pop()
    def git(*args):
        return subprocess.run(["git", *args], cwd=DOCS.parent, capture_output=True, check=True).stdout
    require(Path(git("rev-parse", "--show-toplevel").decode().strip()).resolve() == DOCS.parent,
            "Signed ledger must belong to this checkout")
    git("merge-base", "--is-ancestor", candidate, "HEAD")
    for revisions in ([candidate, "HEAD"], ["--cached", candidate], [candidate]):
        git("diff", "--quiet", *revisions, "--", ".", ":(exclude)docs/开发排期与任务台账.md")
    require(not git("ls-files", "--others", "--exclude-standard"), "Untracked files on signed candidate")
    require(not re.search(rb"(?m)^[a-zS] ", git("ls-files", "-v")), "Hidden files on signed candidate")
    frozen = git("show", candidate + ":docs/开发排期与任务台账.md").decode("utf-8")
    def outside_receipts(text):
        return text.replace(section_slice(text, "## L03", "## L05"), "", 1)
    require(outside_receipts(frozen) == outside_receipts(board), "Post-freeze edits outside L03/L04")
    # A receipt-only HEAD has a different tree; verify the frozen revision itself.
    tree = git("rev-parse", "--verify", candidate + "^{tree}").decode("ascii").strip()
    subprocess.run(["node", "--import", "tsx", "scripts/verify-release-acceptance.mts", candidate, tree],
                   cwd=DOCS.parent, input=section_slice(board, "## L03", "## L05"), text=True, check=True)

# 5. Relative link integrity across docs/*.md and AGENTS.md
for file in [*DOCS.glob("*.md"), DOCS.parent / "AGENTS.md"]:
    historical = file.name == "My-Workspace整改报告.md"
    if historical:
        archive = "\n".join(re.findall(r"\]\((/[^ )]+)\)", file.read_text()))
        require(hashlib.sha256(archive.encode()).hexdigest() ==
                "e16342cb2d34b0dc7f3226dc34aad0f9bde8a6d75e1b80f5915d76fc46065f07",
                "Changed historical local visualization links")
    for target in re.findall(r"\]\(([^ )]+)\)", file.read_text()):
        if historical and target.startswith("/Users/"):
            continue
        if not target.startswith(("https://", "http://", "#")):
            require(not Path(target).is_absolute() and Path(os.path.abspath(file.parent / target.split("#")[0])).is_relative_to(DOCS.parent),
                    f"Non-portable evidence link: {target}")
            require((file.parent / target.split("#")[0]).exists(), f"Broken link: {target}")

# 6. OpenAPI schema & transaction invariants
schemas = contract["components"]["schemas"]


def resolve(node):
    if isinstance(node, list):
        return [resolve(value) for value in node]
    if not isinstance(node, dict):
        return node
    if "$ref" in node:
        name = node["$ref"].removeprefix("#/components/schemas/")
        return resolve(schemas[name])
    return {key: resolve(value) for key, value in node.items()}


ops = set()
for path, methods in contract["paths"].items():
    for op in methods.values():
        name = op["operationId"]
        require(name not in ops and op["x-roles"], f"Invalid operation: {name}")
        ops.add(name)
        params = {p["name"] for p in op["parameters"] if p["in"] == "path" and p["required"]}
        require(params == set(re.findall(r"{(\w+)}", path)), f"Invalid parameters: {path}")
        for entry in [op.get("requestBody", {}), *op["responses"].values()]:
            for media in entry.get("content", {}).values():
                Draft202012Validator.check_schema(resolve(media["schema"]))

result = Draft202012Validator(resolve(schemas["Result"]))
base = {"component": "main", "item_key": "width", "method": "ruler", "attempt": 1, "is_final": True}
require(result.is_valid(dict(base, status="RECORDED", typed_value=0)), "Measured zero lost")
require(not result.is_valid(dict(base, status="RECORDED")), "Missing value accepted")
require(not result.is_valid(dict(base, status="NOT_TESTED", reason="Unavailable", typed_value=0)), "Missing measurement became zero")
entry = contract["paths"]["/me/items/{id}/dispositions"]["post"]["requestBody"]["content"]["application/json"]["schema"]
instruction = Draft202012Validator(resolve(entry))
request = {
    "action": "return_to_seller",
    "terms_version_id": "00000000-0000-4000-8000-000000000001",
    "destination": {"recipient": "Seller", "phone": "test", "address": "Test destination"},
}
require(not instruction.is_valid(request), "Return without customer confirmation accepted")
request["return_info"] = {"requested_from_seller": True, "customer_pays_shipping": True}
require(instruction.is_valid(request), "Valid return without outbound number rejected")
print(
    f"{len(tasks)} tasks ({len(l02_tasks)} historical + {len(l03_tasks)} active), E1–E{previous_end}, "
    f"{len(pages)} pages, {len(tests)} implementation cases, {len(gates)} AT groups, "
    f"{len(k03_gates)} production gates, {len(ops)} transaction operations"
)
