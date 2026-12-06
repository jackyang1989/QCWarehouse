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
2. **五类专业模板版本管理、安全校验与强制章节保护（§47.3）**：
   - `packages/core/report-templates.ts`
   - 内置 5 类标准模板幂等初始化（`product_inspection`、`sample_comparison`、`golden_sample_matching`、`measurement_supplement`、`reinspection_revision`），初始化严格保持为草稿（不伪造他人 `reviewed_by` 签名）；接入动态 RBAC `requireStaffPermission`、防脚本/SQL 注入与主观禁用词（`assertAllowedWording`）、强制保护章节锁定（`MANDATORY_SECTIONS_BY_KIND`，拦截关闭或隐藏关键合规/缺陷/证据章节）、异人编辑草稿自动退役旧草稿并归属新作者，以及提审→独立 SoD 发布→不可变新版本回滚。
3. **同源 HTML / A4 真中文字体嵌入 PDF 渲染引擎与 3 阶段出事务异步池**：
   - `packages/core/report-renderer.ts`
   - `buildCanonicalRenderDocument` 统一计算 `source_document_hash` 并执行 11 项条件渲染规则（§47.2），完整输出确认样 `measurement_snapshot` 与 `callout_events`；
   - `renderReportHtml`（严格 HTML 实体转义 + A4 `@page` 分页样式）与 `renderReportPdf`（`pdf-lib` + `@pdf-lib/fontkit@1.1.1` + OFL-1.1 `@reogrid/font-sc@2.0.0` 子集化嵌入 `NotoSansSC-Regular/Bold.ttf` 搭配 Helvetica 混合字形路由，零 `[U+XXXX]` 乱码，原生保留 `±/×/°/Ø/—` 与完整中文化页眉/表头/`第 X 页 / 共 Y 页` 页脚，经 `.venv/bin/python3` + `pypdf` 实测提取文本验证）；
   - `executeReportRenderJobIsolated` 与 `packages/core/worker.ts`（`QUEUE_EXECUTION_POOLS.report_render`）按「短事务认领（兼全链路动态 RBAC/跨仓守卫、`409 REPORT_RENDER_JOB_TERMINAL` 与已替代变体自动取消）→ 事务外渲染校验与统一对象存储上传（`storage-hub` / `storage-service` S3，无外置配置时方落回 `local_private`）→ 短事务写 `storage_objects` + `report_render_artifacts` 闭环」执行，绝不跨长耗时渲染/上传持有数据库事务锁；
   - `previewReportTemplateVersion` 对 `fact_version_id` 实单预览强制要求 `report.facts_read` 与 `assertWarehouseAccess`，隔离 `template_admin` 与跨仓越权读取。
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
| TypeScript 类型检查 | `bash scripts/gate.sh node-checks`（`npm run check`） | **PASS**（0 错误） |
| 静态 i18n 检查 | `npm run check:i18n` | **PASS**（345 固定键 en-US/zh-CN 完整，16 SEO 路由配对） |
| 权威契约与负向回归 | `bash scripts/gate.sh python-contracts` | **PASS**（264 任务 / 16 负向用例全过） |
| 生产模式构建 | `bash scripts/gate.sh build`（`QCW_DEMO=0 npx next build`） | **PASS**（Next.js 16.4.5 Turbopack 零报错） |
| 数据库空库迁移门禁 | `bash scripts/gate.sh database` | **PASS**（001–062、`verify.sql` 与触发器全过） |
| 全量 5 阶段集成测试 | `bash scripts/gate.sh integration`（`scripts/gate.sh all`） | **PASS**（**363/363 PASS**, 0 fail, 0 skip；含 Wave 54 `T54-1`–`T54-6` 6/6 与 Wave 53 `6/6`） |

## 4. 独立只读审计与整改闭环（2026-12-06）

- 首轮独立只读审计（`55b93419-706f-489b-847b-8d7032b1f6c3`）检出 3 P0 / 6 P1 / 3 P2（无真中文字体嵌入及 `[U+XXXX]` 乱码、跨仓/越权预览与下载漏洞、跨长耗时渲染/上传持事务锁及绕过统一对象存储、种子伪造他人审批、绕过动态 RBAC、缺失强制章节锁定等），已在根因层逐一彻底整改并新增 `pypdf` 中文提取与环回 S3 验证用例。
- 复审终审（`867cee43-3868-41dc-8d0b-0f25058fe749`）正式签发 **`VERDICT: PASS | 0 P0 / 0 P1 / 0 P2`**。
