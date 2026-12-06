# PKG-8 Wave 53（TASK-217 · E497–E501）验证与交付证据

- **任务编号**：`TASK-217`（PKG-8 · `E497–E501` · 报告事实、语言变体及渲染契约）
- **开发分支**：`wave/pkg8-task217`（基于 `main` 基线 `cc6125b45318bc00743bf5bb5a8e4da719f5b072`，上一业务 Wave 基线 `1d4ff70`）
- **门禁声明**：全部 67 项 `L04` 正式生产门禁保持 `PRODUCTION_NOT_READY`；历史已应用迁移 `001`–`060`、`docs/contracts/*` 与冻结权威指令 `01–116`（SHA-256 `5733d75114f34867d16e77ffa37aff5669837fa108f82af76e5ce265462d02b3`）零改动。

## 1. 交付范围与架构实现

1. **增量数据库迁移**：[`packages/db/migrations/061_report_facts_language_variants_and_render_contract.sql`](../../../packages/db/migrations/061_report_facts_language_variants_and_render_contract.sql)
   - 为 `compiled_task_batches` 追加唯一键 `uq_compiled_task_batches_id_org (id, org_id)`，支撑全链路租户安全复合外键。
   - 新增 4 张核心表：
     - `report_business_reports`：按 `(order_line_id, COALESCE(compiled_batch_id, ...), report_kind)` 区分服务组/批次级报告业务身份，支持 `product_inspection`、`sample_comparison`、`golden_sample_matching` 三类商业报告。
     - `report_fact_versions`：版本化不可变冻结事实快照与规范哈希 `fact_hash`（SHA-256），包含三类报告结构化事实、`report_locale_set` / `primary_report_locale`、未检件隔离声明、客户自供公差约束（含单位换算及 `REPORT_MEASUREMENT_UNIT_MISMATCH` 跨单位拦截）、缺失值 `"—"` 差值规则（`metric_spreads` 排除定性观察项）、D01+ 缺陷引用与原件 `media_evidence_records` SHA-256。
     - `report_language_variants`：逐 `fact_version_id × locale × artifact_kind × generation_revision` 独立变体状态机，带术语版本、翻译状态、QA 独立复核（DB 级 SoD `CHECK (qa_reviewed_by IS NULL OR qa_reviewed_by <> requested_by)` 及服务端全链路 `assertReportQaSod`）与产物哈希。
     - `report_render_jobs`：渲染任务队列与租约机制，保证同一 `(variant_id, idempotency_key)` 及在途任务幂等，且事实重新冻结替换旧版时自动取消旧变体在途渲染任务。
   - 配置 4 个 `BEFORE UPDATE OR DELETE` 不可变防篡改触发器（均抛出 `SQLSTATE '55000'`）：`trg_report_business_identity_guard`、`trg_report_fact_versions_immutable`、`trg_report_language_variants_guard`、`trg_report_render_jobs_terminal`。
2. **核心领域服务**：[`packages/core/report-facts.ts`](../../../packages/core/report-facts.ts)
   - 实现 `canonicalJson` 与 `sha256Canonical` 确定性规范哈希、`convertMeasurementUnit` 兼容单位换算及 `assertReportQaSod` 全链路职责分离校验。
   - 实现 `freezeReportFacts`（含三类商业报告、未检件隔离、`T19`、`T23`、`T24`、D01+ 原件锁定及旧版渲染任务自动取消）、`getReportFactsOverview`、`listOrderBusinessReports`（含空报告订单 `resolveOrderWarehouseScope` 跨仓拦截）、`requestSupplementalReportLocale`、`refreshVariantTranslations`、`enqueueReportRenderJob`、`claimReportRenderJob`、`completeReportRenderJob`、`failReportRenderJob`、`reviewReportVariantQa` 与 `publishReportVariant`（`qc.report_publish`）。
3. **权限、HTTP 路由、i18n 与后台工作台 UI**：
   - [`packages/core/authz-contract.ts`](../../../packages/core/authz-contract.ts)：新增受控动作 `report.facts_read`、`report.facts_freeze`、`report.render_enqueue`、`report.locale_supplement`。
   - [`packages/core/http.ts`](../../../packages/core/http.ts)：接入 11 个 `/staff/reports/*` 接口；原有 `reports` / `report_versions` 旧流程保持零破坏兼容。
   - [`packages/core/i18n/messages.ts`](../../../packages/core/i18n/messages.ts)：新增 9 个双语错误码（含 `REPORT_MEASUREMENT_UNIT_MISMATCH`），全站固定键共 `345` 项中英齐备。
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
| 契约与台账校验 | `bash scripts/gate.sh python-contracts`（`.venv/bin/python3 docs/contracts/check.py`） | **PASS**（264 任务 / E1–E654 / 121 页面 / 147 用例 / 82 AT / 67 生产门禁 / 51 交易操作） |
| 契约负向回归 | `tests/contract-check.test.py` | **PASS**（16/16 OK） |
| TypeScript 类型检查 | `bash scripts/gate.sh node-checks`（`npm run check`） | **PASS**（0 错误） |
| 全站 i18n 一致性 | `npm run check:i18n` | **PASS**（345 固定键 / 0 占位符不匹配 / 16 组 SEO 路由对） |
| 空库迁移与触发器 | `bash scripts/gate.sh database`（`001`–`062` + `verify.sql` + 精确触发器断言） | **PASS**（一次性空库已清理） |
| 生产模式构建 | `bash scripts/gate.sh build`（`QCW_DEMO=0 npx next build`） | **PASS**（Next.js 16.4.5 构建通过） |
| Wave 53 专项测试 | `node --import tsx --test tests/pkg8-wave53-report-facts-variants.test.mts` | **PASS**（**6/6 PASS**，`T53-1`–`T53-6`，0 fail / 0 skip） |
| 全量 5 阶段统一门禁 | `bash scripts/gate.sh all` | **363/363 PASS**（0 fail / 0 skip；含 Wave 53 `6/6`、Wave 54 `6/6` 及 `df9b214` OCR 修复后 `T34-5` 全绿） |

## 4. 独立只读审计与整改闭环（2026-12-06）

- 首轮只读审查（`55b93419-706f-489b-847b-8d7032b1f6c3`）指出跨角色/全链路 SoD、单位换算与定性过滤、替换旧版取消在途渲染任务及空报告订单仓库范围校验待补强；均已在根因层修复并通过 `scripts/gate.sh all`（363/363 PASS）。
- 复审终审（`867cee43-3868-41dc-8d0b-0f25058fe749`）正式签发 **`VERDICT: PASS | 0 P0 / 0 P1 / 0 P2`**。
