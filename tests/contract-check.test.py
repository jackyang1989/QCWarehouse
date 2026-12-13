"""CI regression test suite for docs/contracts/check.py enforcing L07.1 contract rules."""
from pathlib import Path
import json
import shutil
import subprocess
import sys
import re
import tempfile
import unittest
import yaml

REPO_ROOT = Path(__file__).resolve().parents[1]


class ContractCheckerRegressionTest(unittest.TestCase):
    def test_signed_check_requires_readonly_history_and_locked_tsx_before_gate(self):
        workflow = yaml.safe_load((REPO_ROOT / ".github/workflows/core-contract.yml").read_text())
        self.assertEqual(workflow["permissions"], {"contents": "read"})
        steps = workflow["jobs"]["python-contracts"]["steps"]
        checkout = next(s for s in steps if s.get("uses", "").startswith("actions/checkout@"))
        self.assertEqual(checkout["with"]["fetch-depth"], 0)
        self.assertIs(checkout["with"]["persist-credentials"], False)
        detection = next(s for s in steps if s.get("id") == "acceptance")
        self.assertIn("TASK243:", detection["run"])
        node = next(s for s in steps if s.get("uses", "").startswith("actions/setup-node@"))
        install = next(s for s in steps if s.get("run", "").startswith("npm ci "))
        gate = next(s for s in steps if s.get("run") == "bash scripts/gate.sh python-contracts")
        self.assertIn("--ignore-scripts", install["run"])
        for s in (node, install):
            self.assertEqual(s["if"], "steps.acceptance.outputs.signed == 'true'")
        order = [steps.index(s) for s in (checkout, detection, node, install, gate)]
        self.assertEqual(order, sorted(order))

    def test_signed_evidence_tracks_the_actual_five_read_only_jobs(self):
        workflow = yaml.safe_load((REPO_ROOT / ".github/workflows/core-contract.yml").read_text())
        jobs = workflow["jobs"]
        self.assertEqual(set(jobs), {"python-contracts", "node-checks", "database", "build", "integration"})
        for name, job in jobs.items():
            self.assertEqual(job["name"], name)
            self.assertEqual(job["runs-on"], "ubuntu-24.04")
            commands = [line for step in job["steps"] for line in step.get("run", "").splitlines()]
            self.assertEqual(commands.count("bash scripts/gate.sh " + name), 1)
            if name == "build":
                index = commands.index("bash scripts/gate.sh build")
                self.assertIn("node scripts/release-candidate.mjs --require-ci", commands[:index])
                self.assertIn("node scripts/release-candidate.mjs --require-ci --require-build", commands[index + 1:])

    @classmethod
    def setUpClass(cls):
        # gate.sh checks the real checkout, including the signed report, first.
        # The mutation suite needs the *pending* ledger and no signing keys.
        cls.frozen_board = None
        path = "docs/开发排期与任务台账.md"
        current = (REPO_ROOT / path).read_text()
        signed = re.search(r"(?m)^\| PRODUCTION_APPROVED \| TASK-243 \| 已验收 \| TASK243:([0-9a-f]{40}):", current)
        if signed:
            subprocess.run([sys.executable, "docs/contracts/check.py"], cwd=REPO_ROOT, check=True)
            cls.frozen_board = subprocess.check_output(
                ["git", "show", signed[1] + ":" + path], cwd=REPO_ROOT, text=True)

    def setUp(self):
        self._tmp = tempfile.TemporaryDirectory()
        self.work = Path(self._tmp.name) / "repo"
        shutil.copytree(REPO_ROOT / "docs", self.work / "docs")
        if self.frozen_board is not None:
            (self.work / "docs/开发排期与任务台账.md").write_text(self.frozen_board)
        for entry in REPO_ROOT.iterdir():
            if entry.name in ("docs", ".git", "node_modules", ".next"):
                continue
            (self.work / entry.name).symlink_to(entry, target_is_directory=entry.is_dir())
        self.checker = self.work / "docs/contracts/check.py"

    def tearDown(self):
        self._tmp.cleanup()

    def run_checker(self):
        return subprocess.run(
            [sys.executable, str(self.checker)],
            capture_output=True,
            text=True,
            cwd=str(self.work),
        )

    def assert_rejected(self, rel_path, transform, expected_fragment=None):
        target = self.work / rel_path
        original = target.read_text()
        updated = transform(original)
        self.assertNotEqual(updated, original, f"Mutation did not change {rel_path}")
        target.write_text(updated)
        res = self.run_checker()
        self.assertNotEqual(res.returncode, 0, f"Checker unexpectedly passed after mutating {rel_path}")
        if expected_fragment:
            combined = res.stdout + "\n" + res.stderr
            self.assertIn(expected_fragment, combined)

    def test_positive_baseline_passes(self):
        res = self.run_checker()
        self.assertEqual(res.returncode, 0, res.stderr)
        self.assertIn(
            "264 tasks (174 historical + 90 active), E1–E654, 121 pages, 147 implementation cases, 82 AT groups, 67 production gates, 51 transaction operations",
            res.stdout,
        )

    def test_01_rejects_unknown_subtask_dependency(self):
        def mutate(s):
            lines = []
            replaced = False
            for line in s.splitlines():
                if line.startswith("| TASK-176 "):
                    cols = line.split("|")
                    cols[3] = " TASK-175, TASK-207Z "
                    line = "|".join(cols)
                    replaced = True
                lines.append(line)
            assert replaced
            return "\n".join(lines) + "\n"

        self.assert_rejected("docs/开发排期与任务台账.md", mutate, "TASK-207Z")

    def test_02_rejects_malformed_subtask_suffix(self):
        self.assert_rejected(
            "docs/开发排期与任务台账.md",
            lambda s: s.replace("| TASK-176 / PKG-0 · E243–E248 |", "| TASK-207AA / PKG-0 · E243–E248 |", 1),
            "TASK-207AA",
        )

    def test_03_rejects_missing_board_subtask_task_207a(self):
        self.assert_rejected(
            "docs/开发排期与任务台账.md",
            lambda s: "\n".join(line for line in s.splitlines() if not line.startswith("| TASK-207A ")),
            "Expected 90 active L03 tasks",
        )

    def test_04_rejects_replacing_subtask_dep_with_parent(self):
        def mutate(s):
            lines = []
            replaced = False
            for line in s.splitlines():
                if line.startswith("| TASK-207 ") and "TASK-207A" in line:
                    line = line.replace("TASK-207A", "TASK-207", 1)
                    replaced = True
                lines.append(line)
            assert replaced
            return "\n".join(lines) + "\n"

        self.assert_rejected("docs/开发排期与任务台账.md", mutate)

    def test_05_rejects_at17_owner_substitution_to_parent(self):
        def mutate(s):
            lines = []
            replaced = False
            for line in s.splitlines():
                if line.startswith("| AT-17 |"):
                    assert line.endswith("TASK-207A / T07 |")
                    line = line[: -len("TASK-207A / T07 |")] + "TASK-207 / T07 |"
                    replaced = True
                lines.append(line)
            assert replaced
            return "\n".join(lines) + "\n"

        self.assert_rejected("docs/QCWarehouse_PRD_v3_MultiCategory.md", mutate, "AT owner drift at AT-17")

    def test_06_rejects_page_pointing_to_unknown_subtask(self):
        def mutate(s):
            lines = []
            replaced = False
            for line in s.splitlines():
                if line.startswith("| PAGE-") and "TASK-207A" in line:
                    line = line.replace("TASK-207A", "TASK-207Z", 1)
                    replaced = True
                    lines.append(line)
                    continue
                lines.append(line)
            assert replaced
            return "\n".join(lines) + "\n"

        self.assert_rejected("docs/开发规格.md", mutate, "Unscheduled page")

    def test_07_rejects_k01_vs_l03_dependency_drift(self):
        def mutate(s):
            lines = []
            replaced = False
            for line in s.splitlines():
                if line.startswith("| TASK-177 |"):
                    line = line.replace("TASK-175, TASK-176", "TASK-175", 1)
                    replaced = True
                lines.append(line)
            assert replaced
            return "\n".join(lines) + "\n"

        self.assert_rejected("docs/生产级统一重构分包排期与需求追踪矩阵.md", mutate, "K01 vs L03 dependency drift at TASK-177")

    def test_08_rejects_k01_vs_l03_ewindow_drift(self):
        def mutate(s):
            lines = []
            replaced = False
            for line in s.splitlines():
                if line.startswith("| TASK-177 |"):
                    line = line.replace("| E256–E258 |", "| E256–E259 |", 1)
                    replaced = True
                lines.append(line)
            assert replaced
            return "\n".join(lines) + "\n"

        self.assert_rejected("docs/生产级统一重构分包排期与需求追踪矩阵.md", mutate, "K01 vs L03 E-window drift at TASK-177")

    def test_09_rejects_duplicate_task_on_board(self):
        self.assert_rejected(
            "docs/开发排期与任务台账.md",
            lambda s: s.replace("| TASK-189A ", "| TASK-176 ", 1),
            "Invalid task window or duplicate TASK-176",
        )

    def test_10_rejects_ewindow_gap_on_board(self):
        self.assert_rejected(
            "docs/开发排期与任务台账.md",
            lambda s: s.replace("E243–E248 |", "E244–E248 |", 1),
            "Overlap or gap at TASK-176",
        )

    def test_11_rejects_dependency_inversion_or_cycle(self):
        def mutate(s):
            lines = []
            replaced = False
            for line in s.splitlines():
                if line.startswith("| TASK-175 /"):
                    cols = line.split("|")
                    cols[3] = " TASK-176 "
                    line = "|".join(cols)
                    replaced = True
                lines.append(line)
            assert replaced
            return "\n".join(lines) + "\n"

        self.assert_rejected("docs/开发排期与任务台账.md", mutate, "TASK-175 cannot start before TASK-176")

    def test_12_rejects_premature_k03_gate_signoff(self):
        def mutate(s):
            lines = []
            replaced = False
            for line in s.splitlines():
                if line.startswith("| INSTRUCTION_EXECUTION_TRACE_VERIFIED |"):
                    line = line.replace("| TASK-243 |", "| TASK-176 |", 1)
                    replaced = True
                lines.append(line)
            assert replaced
            return "\n".join(lines) + "\n"

        self.assert_rejected("docs/生产级统一重构分包排期与需求追踪矩阵.md", mutate, "Premature K03 gate INSTRUCTION_EXECUTION_TRACE_VERIFIED")

    def test_13_rejects_k04_l04_gate_owner_drift(self):
        def mutate(s):
            lines = []
            replaced = False
            for line in s.splitlines():
                if line.startswith("| BUSINESS_APPROVED |"):
                    line = line.replace("| TASK-197B |", "| TASK-242 |", 1)
                    replaced = True
                lines.append(line)
            assert replaced
            return "\n".join(lines) + "\n"

        self.assert_rejected("docs/开发排期与任务台账.md", mutate, "K03 vs L04 gate owner drift")

    def test_14_preserves_relative_link_check(self):
        self.assert_rejected(
            "docs/开发排期与任务台账.md",
            lambda s: s + "\n[broken](audits/does-not-exist.md)\n",
            "Broken link",
        )

    def test_15_preserves_openapi_business_invariant_check(self):
        self.assert_rejected(
            "docs/contracts/core.openapi.yaml",
            lambda s: s.replace("                  required:\n                  - return_info", "                  required: []"),
            "Return without customer confirmation accepted",
        )

    def test_16_rejects_unknown_original_in_gate(self):
        self.assert_rejected("docs/生产级统一重构分包排期与需求追踪矩阵.md",
                             lambda s: s.replace("| REG02, REG03, REG04,", "| INVALID-CASE, REG03, REG04,", 1),
                             "Invalid K03 original assertion")

    def test_17_rejects_pending_evidence_marked_accepted(self):
        self.assert_rejected("docs/开发排期与任务台账.md",
                             lambda s: s.replace("| 未验收 | 待登记 |", "| 已验收 | 待登记 |", 1),
                             "Invalid L04 acceptance receipt")

    def test_18_rejects_missing_active_owner(self):
        self.assert_rejected("docs/开发排期与任务台账.md",
                             lambda s: re.sub(r"(?m)^(\| TASK-176 [^|]*\|[^|]*\|[^|]*\|)[^|]*\|", r"\1  |", s, count=1),
                             "Invalid L03 owner")

    def test_19_rejects_invalid_task_state_and_owner(self):
        self.assert_rejected("docs/开发排期与任务台账.md",
                             lambda s: re.sub(r"(?m)^(\| TASK-176 [^|]*\|[^|]*\|[^|]*\|)[^|]*\|[^|]*\|",
                                              r"\1  | SUCCESS |", s, count=1), "Invalid L03 state")

    def test_20_rejects_original_case_substitution(self):
        self.assert_rejected("docs/开发排期与任务台账.md",
                             lambda s: s.replace("| 32-A | 待实际执行 |", "| 32-B | 待实际执行 |", 1),
                             "Unknown or duplicate L04 entry")

    def test_21_rejects_swapping_a_valid_assertion_for_another(self):
        self.assert_rejected("docs/生产级统一重构分包排期与需求追踪矩阵.md",
                             lambda s: s.replace("| REG02, REG03, REG04,", "| REG01, REG03, REG04,", 1),
                             "Production acceptance scope drift")

    def test_22_rejects_summary_instead_of_original_assertions(self):
        self.assert_rejected("docs/生产级统一重构分包排期与需求追踪矩阵.md",
                             lambda s: s.replace("| T147, AT-82, OPS-04, R06 |", "| 按权威原门禁定义及关联AT/T/实际证据 |", 1),
                             "Invalid K03 original assertion")

    def test_23_rejects_local_only_link_outside_historical_archive(self):
        self.assert_rejected("docs/开发排期与任务台账.md",
                             lambda s: s + "\n[invalid](/Users/test/.codex/visualizations/missing.html)\n",
                             "Non-portable evidence link")

    def test_24_rejects_premature_final_task(self):
        self.assert_rejected("docs/开发排期与任务台账.md",
                             lambda s: re.sub(r"(?m)^(\| TASK-243 [^|]*\|[^|]*\|[^|]*\|[^|]*\|)[^|]*\|",
                                              r"\1 已完成 |", s, count=1), "Premature L03 completion")

    def test_25_rejects_incomplete_signed_scope(self):
        receipt = "TASK243:" + "a" * 40 + ":" + "b" * 36 + ":" + "c" * 36 + ":" + "d" * 64
        self.assert_rejected("docs/开发排期与任务台账.md",
                             lambda s: s.replace("| 32-A | 待实际执行 | 待登记 |", f"| 32-A | 已通过 | {receipt} |", 1),
                             "Incomplete or mixed-candidate L04 acceptance")

    def test_26_rejects_package_reassignment_with_same_id_and_dates(self):
        self.assert_rejected("docs/开发排期与任务台账.md",
                             lambda s: s.replace("| TASK-197B / PKG-11 ·", "| TASK-197B / PKG-4 ·", 1),
                             "K01 vs L03 task binding drift at TASK-197B")

    def test_27_rejects_rewritten_exit_criteria(self):
        self.assert_rejected("docs/开发排期与任务台账.md",
                             lambda s: s.replace("准出：冻结候选版本全部适用门禁", "准出：任选版本任何一项门禁", 1),
                             "K01 vs L03 task binding drift at TASK-243")

    def test_28_rejects_hidden_conflicting_receipt(self):
        self.assert_rejected("docs/开发排期与任务台账.md",
                             lambda s: s.replace("| 32-A | 待实际执行 |", " |32-A| 已通过 | 自行批准 |\n| 32-A | 待实际执行 |", 1),
                             "Malformed acceptance table row")

    def test_29_rejects_duplicate_ledger_sections(self):
        self.assert_rejected("docs/开发排期与任务台账.md",
                             lambda s: s + "\n## L04｜second copy\n| 32-A | 已通过 | no proof |\n",
                             "Missing or duplicate section ## L04")

    def test_30_rejects_undeclared_task_binding_in_release_index(self):
        self.assert_rejected("docs/contracts/release-scope.json",
                             lambda s: s.replace('"PKG-0": ["TASK-175", "TASK-176"', '"PKG-0": ["TASK-175", "TASK-197B"', 1),
                             "Production acceptance scope drift")

    def test_31_rejects_unsigned_business_closure_even_with_completed_predecessors(self):
        def mutate(text):
            graph = json.loads((self.work / "docs/contracts/release-scope.json").read_text())["tasks"]
            required = {"TASK-197B"}
            while any(parent not in required for task in required for parent in graph[task]):
                required.update({parent for task in required for parent in graph[task]})
            def complete(match):
                if match[1] not in required:
                    return match[0]
                cells = match[0].split("|")
                cells[4:7] = [" Assigned ", " 已完成 ", " No signed approval "]
                return "|".join(cells)
            return re.sub(r"(?m)^\| (TASK-\d+[A-Z]?) / PKG-.*$", complete, text)

        self.assert_rejected("docs/开发排期与任务台账.md", mutate, "Missing independent acceptance for TASK-197B")


if __name__ == "__main__":
    unittest.main(verbosity=2)
