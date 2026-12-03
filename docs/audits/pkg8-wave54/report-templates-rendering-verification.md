# PKG-8 Wave 54 (`TASK-218` · E502–E507) 验证报告：专业五类模板及异步渲染

- **任务编号**：`TASK-218`（窗口 `E502–E507`，依赖 `TASK-217, TASK-186, TASK-238A, TASK-177`）
- **开发分支**：`wave/pkg8-task218`
- **日期**：`2026-12-03`
- **权威规范**：§44–§48、`PAGE-M24 /admin/report-templates`、`K01` 第 113 行、`QUEUE_EXECUTION_POOLS.report_render`
- **生产上线门禁声明**：全部 67 项 `L04` 生产上线门禁保持 `PRODUCTION_NOT_READY`，未擅自放行任何生产门禁。

## 1. 交付物清单

1. **数据库增量迁移（Strictly Additive）**：
   - `packages/db/migrations/062_report_templates_and_async_rendering.sql`
   - 新增 `report_templates`（含 `trg_report_templates_guard` SQLSTATE `55000` 防删除/防改标识）、`report_template_versions`（含 DB 级 SoD 约束 `reviewed_by <> created_by AND reviewed_by <> submitted_by`、`uq_report_template_versions_published`、`trg_report_template_versions_immutable` SQLSTATE `55000`）、`report_render_artifacts`（append-only `trg_report_render_artifacts_immutable` SQLSTATE `55000`）与 `report_template_seed_runs`。
   - 未改动任何已应用迁移 `001`–`061` 及既有 `reports`/`report_versions` 流程。
2. **五类专业模板版本管理与安全校验**：
   - `packages/core/report-templates.ts`
   - 内置 5 类标准模板幂等初始化（`product_inspection`、`sample_comparison`、`golden_sample_matching`、`measurement_supplement`、`reinspection_revision`），强校验脚本/SQL 注入拦截（`REPORT_TEMPLATE_UNSAFE_CONTENT`）、主观禁用词拦截（`FORBIDDEN_WORDING`）、章节去重、中英双语文案完整度、草稿→提审→独立 SoD 发布→历史版本回滚与冻结。
3. **同源 HTML / A4 PDF 渲染引擎与异步 Worker 渲染池**：
   - `packages/core/report-renderer.ts`
   - `buildCanonicalRenderDocument` 统一计算 `source_document_hash` 并执行 11 项条件渲染规则（§47.2：未购包装模块省略包装节、无视频省略视频节、无客户公差省略公差合格率并展示无公差声明、缺测差值显示 `—`、在库未检隔离披露）。
   - `renderReportHtml`（严格 HTML 实体转义 + A4 `@page` 分页样式）与 `renderReportPdf`（`pdf-lib` 真实多页 A4 PDF、跨页重复表头、`Page X of Y` 页脚、水印与安全字符编码）共享同一 `CanonicalRenderDocument` 与 `source_document_hash`。
   - `packages/core/worker.ts` 接入 `workOneReportVariantRender()`，按 `QUEUE_EXECUTION_POOLS.report_render`（`maxConcurrency: 2`, `defaultLeaseSeconds: 120`, `maxAttempts: 8`）异步认领并执行 `report_render_jobs`，写入不可变 `storage_objects` + `private_files` + `report_render_artifacts` 并在失败时通过 `SAVEPOINT` 回滚记录 `failure_stage` 支持重试。
4. **HTTP 路由、动态 RBAC、i18n 与 `PAGE-M24` 后台页面**：
   - `packages/core/http.ts`：注册 `/staff/admin/report-templates/*`（`seed`/列表/新建/详情/草稿版本/提审/独立发布/回滚/同源预览）与 `/staff/reports/render-jobs/:jobId/execute`、`/staff/reports/render-artifacts`、`/staff/reports/render-artifacts/:artifactId/download`。
   - `packages/core/authz-contract.ts`、`packages/core/portal-routes.ts`、`packages/core/i18n/messages.ts`：新增 4 项权限动作、8 项中英双语错误码、`/admin/report-templates` 路由映射，严格保持 `staffTabs("admin", ["finance"|"support"|"template_admin"])` 精确不变式。
   - `app/admin-report-templates.tsx` + `app/portal.tsx`：实现 `PAGE-M24` 可视化模板配置、章节排序与条件规则编辑、独立 SoD 发布/回滚及 4 类内置场景的同源 HTML/PDF 实时预览。
5. **集成测试**：
   - `tests/pkg8-wave54-report-templates-rendering.test.mts`（覆盖 `T54-1`–`T54-6`）并已注册至 `package.json` `test:integration`。

## 2. Pre-062 隔离备份恢复演练实测数据

执行 `DATABASE_URL="postgres://127.0.0.1:5432/qcw_t218_pre" npm run ops:backup-verify`（基线 `001`–`061`，演练完毕已清理临时库）：

- `ok`: `true` / `all_assertions_passed`: `true`
- `git_sha`: `89e3f51638a1a17285e65855912c6308b0610060`
- `migrations_verified`: `61`
- `immutable_triggers_verified`: `5`
- `dump_bytes`: `1587037`
- `dump_sha256`: `18a5df22e9102d470ca9d8880e850210094497dacdefc42ca579bd71a5c3b335`
- `manifest_sha256`: `ce2422d21d7b3366fbadab7a1745aa95ec73688614fa5302dd2bb8f4319a4288`
- `corrupt_backup_rejected`: `true`
- `schema_verify_mode`: `direct_empty_db` / `invalid_constraints`: `0`
- `rpo_seconds`: `0` / `rto_ms`: `1272`（`1s`）

## 3. 全量门禁与集成测试结果

| 门禁项 | 执行命令 | 结果 |
| --- | --- | --- |
| TypeScript 类型检查 | `npm run check` | **PASS**（0 错误） |
| 静态 i18n 检查 | `npm run check:i18n` | **PASS**（343 固定键 en-US/zh-CN 完整，16 SEO 路由配对） |
| 权威契约与负向回归 | `.venv/bin/python3 docs/contracts/check.py && .venv/bin/python3 tests/contract-check.test.py` | **PASS**（264 任务 / 16 负向用例全过） |
| 生产模式构建 | `QCW_DEMO=0 DATABASE_URL="postgres://127.0.0.1:5432/postgres" npx next build` | **PASS**（Turbopack 零报错） |
| 数据库空库迁移门禁 | `GATE_DATABASE_URL="postgres://127.0.0.1:5432/qcw_gate_t218" bash scripts/gate.sh database` | **PASS**（001–062、`verify.sql` 与触发器全过） |
| Wave 54 集成测试 | `tests/pkg8-wave54-report-templates-rendering.test.mts` | **PASS**（5/5 用例全绿，`T54-1`–`T54-6`） |
| Wave 53 回归测试 | `tests/pkg8-wave53-report-facts-variants.test.mts` | **PASS**（6/6 用例全绿） |
