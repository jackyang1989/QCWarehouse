# QC Warehouse 统一门禁与 CI 说明

本项目使用 **`scripts/gate.sh`** 作为本地开发、沙箱执行与 GitHub Actions CI（[`.github/workflows/core-contract.yml`](../.github/workflows/core-contract.yml)）的唯一统一门禁入口，避免本地命令与 CI 脚本各自演进导致漂移。

> **权威性原则**：GitHub Actions CI 在干净的 Ubuntu 24.04 环境中严格按锁定依赖版本运行，是独立于本机与沙箱的权威门禁；本地 `.venv` 仅作为开发便利，不替代 CI 权威结果。任何情况下不得为了转绿而放宽门禁脚本、断言或测试。

---

## 1. CI Job 与门禁对照表

| CI Job | 执行命令 | 覆盖范围与断言 | 运行环境 |
| :--- | :--- | :--- | :--- |
| `python-contracts` | `bash scripts/gate.sh python-contracts` | `docs/contracts/check.py` 与 `tests/contract-check.test.py`（264 任务 DAG、121 页面、67 项生产门禁、OpenAPI 与链接契约） | Python 3.12（`setup-python` v7.1.0），严格按 `scripts/ocr-requirements.txt` 与 `scripts/contract-requirements.txt` 安装 |
| `node-checks` | `bash scripts/gate.sh node-checks` | `npm run check`（`tsc --noEmit`）与 `npm run check:i18n`（双语键与 SEO 路由配对） | Node 22，`npm ci` |
| `database` | `bash scripts/gate.sh database` | 强制使用独立空库 `GATE_DATABASE_URL`，先断言 `public` schema 为空，再按序执行 `001`–最新迁移、`docs/contracts/verify.sql`，并按精确 `(表名, 触发器名)` 断言 6 个核心不可变触发器在正常会话下启用（`tgenabled IN ('O', 'A')`） | PostgreSQL 16 service + Node 22 |
| `build` | `bash scripts/gate.sh build` | `QCW_DEMO=0 npx next build`（仅使用占位环境变量，零真实密钥） | Node 22，`npm ci` |
| `integration` | `bash scripts/gate.sh integration` | 自动创建并清理一次性 `qcw_test-gate-*` 隔离数据库，运行全量 `npm run test:integration`（含 `tests/workflow.test.mts`、`tests/round5-payments-ocr.test.mts` 及各 Wave 集成测试） | PostgreSQL 16 + Node 22 + Python 3.12 |

---

## 2. 本地运行方式

### 按单阶段运行
```bash
# 1) Python 契约检查
bash scripts/gate.sh python-contracts

# 2) TypeScript 与双语契约检查
bash scripts/gate.sh node-checks

# 3) 空库迁移 + verify.sql + 精确表/触发器不可变断言
#    注意：必须传入独立的 GATE_DATABASE_URL 且目标库必须为空（拒绝复用 DATABASE_URL）
GATE_DATABASE_URL="postgres://localhost:5432/qcw_empty_gate" bash scripts/gate.sh database

# 4) 生产模式构建
bash scripts/gate.sh build

# 5) 全量集成测试（自动创建并清理一次性 qcw_test-gate-* 数据库，不清空本地已有库）
GATE_TEST_ADMIN_URL="postgres://localhost:5432/postgres" bash scripts/gate.sh integration
```

### 一键执行全部门禁
```bash
GATE_DATABASE_URL="postgres://localhost:5432/qcw_empty_gate" \
GATE_TEST_ADMIN_URL="postgres://localhost:5432/postgres" \
bash scripts/gate.sh all
```

### 本地 Python 依赖提示
- 宿主机或 CI（Python >= 3.11）严格按锁定文件安装：
  ```bash
  python3 -m pip install -r scripts/ocr-requirements.txt -r scripts/contract-requirements.txt
  ```
- 若项目根目录存在 `.venv/bin` 且当前不在 CI 中（`CI` 未设置），`scripts/gate.sh` 会自动将 `.venv/bin` 置于 `PATH` 最前。

---

## 3. 安全与协作约定
- CI 仅使用 `permissions: contents: read`，仅在 `pull_request (main)` 与 `push (main)` 触发，避免 PR 分支重复运行；所有外部 Action 均固定到具体 commit SHA，并启用按分支取消旧运行的 `concurrency` 策略（`main` 分支不取消）。
- CI 不读取、不输出任何真实第三方密钥（支付、邮件、OAuth 均使用占位值或沙箱夹具）。
- 默认直接在 `main` 上开发和提交。并行任务可以使用独立分支和工作副本，完成后安全合并到 `main` 并推送远端。本地统一门禁通过后推送，CI 在后台运行。CI 失败时，在开始下一个任务前修复。详见 [AGENTS.md](../AGENTS.md#8-统一门禁与-main-协作规范)。
