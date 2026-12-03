# PKG-8 Wave 53（TASK-217 · E497–E501）验证与交付证据

- **任务编号**：`TASK-217`（PKG-8 · `E497–E501` · 报告事实、语言变体及渲染契约）
- **开发分支**：`wave/pkg8-task217`（基于 `main` 基线 `cc6125b45318bc00743bf5bb5a8e4da719f5b072`，上一业务 Wave 基线 `1d4ff70`）
- **门禁声明**：全部 67 项 `L04` 正式生产门禁保持 `PRODUCTION_NOT_READY`；历史已应用迁移 `001`–`060`、`docs/contracts/*` 与冻结权威指令 `01–116`（SHA-256 `5733d75114f34867d16e77ffa37aff5669837fa108f82af76e5ce265462d02b3`）零改动。

## 1. 交付范围与架构实现

1. **增量数据库迁移**：[`packages/db/migrations/061_report_facts_language_variants_and_render_contract.sql`](../../../packages/db/migrations/061_report_facts_language_variants_and_render_contract.sql)
   - 为 `compiled_task_batches` 追加唯一键 `uq_compiled_task_batches_id_org (id, org_id)`，支撑全链路租户安全复合外键。
   - 新增 4 张核心表：
     - `business_reports`：按 `(org_id, order_id, order_line_id, compiled_batch_id)` 区分服务组/批次级报告业务身份，支持 `product_inspection`、`sample_comparison`、`golden_sample_matching` 三类商业报告及冻结客户所选语言集合（`requested_locales`）。
     - `report_fact_versions`：版本化不可变冻结事实快照与规范哈希 `fact_hash`（SHA-256），包含三类报告结构化事实、未检件隔离声明、客户自供公差约束、缺失值 `"—"` 差值规则、D01+ 缺陷引用与原件 `media_evidence_records` SHA-256。
     - `report_language_variants`：逐 `fact_version_id × locale × artifact_kind × generation_revision` 独立变体状态机，带术语版本、翻译状态、QA 独立复核（DB 级 SoD `CHECK (qa_reviewed_by IS NULL OR qa_reviewed_by <> requested_by)`）与产物哈希。
     - `report_render_jobs`：渲染任务队列与租约机制，保证同一 `(variant_id, idempotency_key)` 及在途任务幂等，防止重复渲染。
   - 配置 4 个 `BEFORE UPDATE OR DELETE` 不可变防篡改触发器（均抛出 `SQLSTATE '55000'`）：`trg_business_reports_scope_immutable`、`trg_report_fact_versions_immutable`、`trg_report_language_variants_frozen_guard`、`trg_report_render_jobs_terminal_guard`。
2. **核心领域服务**：[`packages/core/report-facts.ts`](../../../packages/core/report-facts.ts)
   - 实现 `canonicalJson` 与 `sha256Canonical` 确定性规范哈希。
   - 实现 `freezeReportFacts`：冻结三类商业报告事实，严格区分已检件与在库未检件（`uninspected_custody_items`），接入 `T19` 措辞守卫 `assertAllowedWording`、`T23` 仅在客户自供公差时计算达标性、`T24` 缺测项输出 `max_minus_min: null` 与 `display_diff: "—"`，并冻结 D01+ 缺陷及原件哈希。
   - 实现 `getReportFactsOverview`、`listOrderBusinessReports`、`requestSupplementalReportLocale`（复用既有冻结 `fact_version_id` 与 `fact_hash`，绝不改变检验结论）、`refreshVariantTranslations`、`enqueueReportRenderJob`（幂等）、`claimReportRenderJob`、`completeReportRenderJob`、`failReportRenderJob`、`reviewReportVariantQa`（强制异人 SoD）与 `publishReportVariant`。
3. **权限、HTTP 路由、i18n 与后台工作台 UI**：
   - [`packages/core/authz-contract.ts`](../../../packages/core/authz-contract.ts)：新增受控动作 `report.facts_read`、`report.facts_freeze`、`report.render_enqueue`、`report.locale_supplement`。
   - [`packages/core/http.ts`](../../../packages/core/http.ts)：接入 11 个 `/staff/reports/*` 接口；原有 `reports` / `report_versions` 旧流程保持零破坏兼容。
   - [`packages/core/i18n/messages.ts`](../../../packages/core/i18n/messages.ts)：新增 8 个双语错误码（`REPORT_FACTS_INCOMPLETE`、`REPORT_LOCALE_ALREADY_EXISTS`、`REPORT_VARIANT_TRANSLATION_BLOCKED`、`REPORT_VARIANT_IMMUTABLE`、`REPORT_VARIANT_QA_SOD_VIOLATION`、`REPORT_RENDER_JOB_ACTIVE`、`REPORT_RENDER_JOB_TERMINAL`、`REPORT_BATCH_SCOPE_MISMATCH`），全站固定键共 `335` 项中英齐备。
   - [`app/report-facts-panel.tsx`](../../../app/report-facts-panel.tsx) 与 [`app/report-desk.tsx`](../../../app/report-desk.tsx)：在报告工作台挂载 `ReportFactsPanel`，支持事实冻结、逐语言独立变体管理、补充语言申请与渲染任务入队。
4. **专项集成测试**：[`tests/pkg8-wave53-report-facts-variants.test.mts`](../../../tests/pkg8-wave53-report-facts-variants.test.mts)（已注册至 [`package.json`](../../../package.json) `test:integration`），覆盖 `T53-1`–`T53-6` 共 6 组场景。

## 2. Pre-061 隔离备份恢复演练（TASK-177 规程）

对仅含 `001`–`060` 迁移的隔离临时库 `qcw_t217_pre` 执行 `npm run ops:backup-verify`（完成后已销毁临时库）：

- `git_sha`: `cc6125b45318bc00743bf5bb5a8e4da719f5b072`
- `source_label`: `127.0.0.1/qcw_t217_pre`
- `migrations_verified`: `60`
- `immutable_triggers_verified`: `5`
- `dump_bytes`: `1547877`
- `dump_sha256`: `aff12f4428fecf642a02025bca0a898cd79dc2c6ba679890131b642473bbab87`
- `manifest_sha256`: `2d13472cf201750093f23fd54abc82e2e54855964f2155bac2ce2e97028dae13`
- `corrupt_backup_rejected`: `true`
- `schema_verify_mode`: `direct_empty_db`
- `invalid_constraints`: `0`
- `rpo_seconds`: `0` / `rto_ms`: `1244`（`1s`）
- `all_assertions_passed`: `true`

## 3. 空库迁移与全量本地门禁实测

| 门禁阶段 | 执行命令 | 实测结果 |
| --- | --- | --- |
| 契约与台账校验 | `.venv/bin/python3 docs/contracts/check.py` | **PASS**（264 任务 / E1–E654 / 121 页面 / 147 用例 / 82 AT / 67 生产门禁 / 51 交易操作） |
| 契约负向回归 | `.venv/bin/python3 tests/contract-check.test.py` | **PASS**（16/16 OK） |
| TypeScript 类型检查 | `npm run check`（`tsc --noEmit`） | **PASS**（0 错误） |
| 全站 i18n 一致性 | `npm run check:i18n` | **PASS**（335 固定键 / 0 占位符不匹配 / 16 组 SEO 路由对） |
| 空库迁移与触发器 | `bash scripts/gate.sh` `database` 阶段（`001`–`061` + `verify.sql` + 精确触发器断言） | **PASS**（临时库 `qcw_t217_empty` 已清理） |
| 生产模式构建 | `QCW_DEMO=0 npx next build` | **PASS**（Next.js 16.4.5 构建通过） |
| Wave 53 专项测试 | `node --import tsx --test tests/pkg8-wave53-report-facts-variants.test.mts` | **PASS**（**6/6 PASS**，`T53-1`–`T53-6`，0 fail / 0 skip） |
| 全量本地集成测试 | `bash scripts/gate.sh` `integration` 阶段 | **355/357 PASS**（Wave 53 全部 6/6 与历史 349 项通过；仅本机 macOS 历史用例 `T34-5` 异常，见第 4 节说明） |

## 4. 本机 macOS 历史用例 `T34-5` 透明说明

- 在本机 macOS 环境下运行全量 `test:integration` 时，既有 Wave 34 用例 `tests/pkg6-wave34-ocr-governance.test.mts:467`（`T34-5`：`assert.ok(String(jobRes.job.raw_text).includes("SIZE CHART"))`）出现 OCR 识别文本不匹配（`T35-3` 及 `O01`–`O20` PaddleOCR 测试均通过）。
- 本次 `TASK-217` 未触碰任何 OCR 模块、字体渲染或 Wave 34 测试代码，且严禁削弱既有测试断言；该历史用例在 GitHub Actions Ubuntu 权威门禁（PR #1 `Core contract / integration`）上此前已通过，提交 PR 后将以 GitHub Actions 5 项独立权威 CI 检查作为最终合入准绳。
