# PKG-8 Wave 55 (`TASK-219` · E508–E513) 验证报告：独立 QA 工作台与多语种原子发布

- **任务编号**：`TASK-219`（窗口 `E508–E513`，依赖 `TASK-218, TASK-177`）
- **开发分支**：`main`（回退基线 `24b044d40705d02f9870a0bc6dda52394a3fb416`）
- **日期**：`2026-12-06`
- **权威规范**：§22、§46.6–§46.8、§48.1–§48.5、§64.1–§64.2、`RP-01`、`RP-03`、`PAGE-W08 /wh/review/:id`
- **生产上线门禁声明**：全部 67 项 `L04` 生产上线门禁保持 `PRODUCTION_NOT_READY`，未擅自放行任何生产门禁。

## 1. 交付物清单

1. **数据库增量迁移（Strictly Additive）**：
   - [063_independent_qa_workbench_and_atomic_publish.sql](../../../packages/db/migrations/063_independent_qa_workbench_and_atomic_publish.sql)
   - 新增四张账本与门禁表及 `SQLSTATE '55000'` 不可变触发器（未改动任何已应用迁移 `001`–`062` 或既有 `reports`/`report_versions` 流程）：
     - `report_qa_reviews`（绑定 `fact_hash`、`candidate_sha256`、`source_document_hash`、`translation_snapshot_hash`、`render_artifact_id`、`verified_item_keys`、DB 级 `reviewer_id <> requested_by_snapshot`、单活有效批准唯一索引 `uq_report_qa_reviews_active_approve` 与 `trg_report_qa_reviews_immutable`）；
     - `report_qa_return_items`（覆盖 7 类定向退回目标与 9 类 §48.3 问题分类、冻结 `before_snapshot`、`resolved_by <> verified_by` 及 `trg_report_qa_return_items_guard`）；
     - `report_publish_releases`（`initial_delivery`/`supplemental_locale`/`amendment` 唯一发行凭证、单次首发部分唯一索引 `uq_report_publish_releases_initial`、`bundle_sha256`、`outbox_event_id`、仓储启动锚点与 `trg_report_publish_releases_immutable`）；
     - `report_publish_attempts`（append-only 发布尝试与 `precheck` / `storage_verify` / `db_commit` 失败审计及 `trg_report_publish_attempts_immutable`）。
2. **漂移防篡改与同源哈希核验加固**：
   - [report-renderer.ts](../../../packages/core/report-renderer.ts)：新增并导出 `computeExpectedSourceDocumentHashForVariant`（复用同源 `buildCanonicalRenderDocument`）、`prepareStorageObjectReadPlan` 与 `fetchAndVerifyStorageObjectBytesOutOfTx`（供 `readReportRenderArtifactContent` 与发布核验共用单一对象存储校验逻辑）。
   - [report-facts.ts](../../../packages/core/report-facts.ts)：在 `assertReportQaSod` 补齐 `evidence_photo_edit_versions` 编辑/更新人防自审；`freezeReportFacts` 与 `refreshVariantTranslations` 替代旧版或更新译文时自动作废旧有效审批及同语种失效产物；`reviewReportVariantQa` 与 `publishReportVariant` 强制校对开放译文阻断、开放定向退回、制品哈希及实时 `source_document_hash` 无漂移。
3. **独立 QA 复核工作台与三阶段出事务原子发布领域服务**：
   - [report-qa-publish.ts](../../../packages/core/report-qa-publish.ts)：
     - `oneClickGenerateBusinessReportForQa`（先校验 `order_blocks` 与 `inspection_task_exceptions` 完备性门禁；无非译文退回及后续数据变更时幂等复用冻结事实，否则重冻；批量幂等入队渲染任务）；
     - `listBusinessReportQaQueue` 与 `getBusinessReportQaWorkbench`（按仓隔离；聚合生命周期阶段、9 类 §48.3 问题分桶、每语种发布就绪度、同语种 `translation_snapshot_hash` 一致性及修改前后 `measurement_and_fact_diffs` / `defect_diffs` / `translation_diffs` 修订差异）；
     - `createReportQaTargetedReturn`、`resolveReportQaReturnItem`、`verifyReportQaReturnItem`（译文退回保留其他语种审批与已提交现场任务，仅使同语种兄弟形态重审；事实类退回仅重开指定任务并关联 `photo_edit_version` 退回与跨语种重审；保留 `verified_item_keys`；闭环全链路 SoD）；
     - `publishBusinessReportReleaseIsolated`（Phase 1 只读校验多语种全集合、`release_kind` 状态机、`assertReportQaSod`、`REPORT_QA_DRIFT_DETECTED` → Phase 2 事务外对象存储实读校验字节、`%PDF-` 文件头与 `SHA-256` → Phase 3 组织锁内 `FOR UPDATE` 复核、写入同哈希发布产物、全单全批次齐备后流转 `orders.state='report_ready'`、按订单快照对非确认样专柜实物一次性启动 15 天免费仓储及写唯一 outbox 通知事件，`supplemental_locale`/`amendment`/重复重试均不重置仓储期限或重复发信）。
4. **后台任务、通知、HTTP 接口、双语错误码与前端工作台**：
   - [worker.ts](../../../packages/core/worker.ts)、[communications.ts](../../../packages/core/communications.ts)、[email.ts](../../../packages/core/email.ts)：接入 `report.business_published` 与 `report.supplemental_locale_published` 去重投递与中英文通知文案。
   - [http.ts](../../../packages/core/http.ts)、[messages.ts](../../../packages/core/i18n/messages.ts)：挂载 7 个 `/staff/reports/*` 端点并新增 8 项双语错误码（全库累计 `353` 固定键）。
   - [report-facts-panel.tsx](../../../app/report-facts-panel.tsx)：在 `PAGE-W08 /wh/review/:id` 升级渲染生命周期标签、9 类问题筛选器、候选文件下载、变体/任务/标注图定向退回表单、补正核验动作、修订对比表及原子发布面板（基于 `/staff/me/effective-permissions` 支持自定义 RBAC 角色）。
5. **集成测试套件**：
   - [pkg8-wave55-independent-qa-atomic-publish.test.mts](../../../tests/pkg8-wave55-independent-qa-atomic-publish.test.mts)（已注册至 [package.json](../../../package.json) `test:integration`），覆盖 `T55-1`–`T55-5`（`RP-01`、`RP-03`）。

## 2. Pre-063 隔离备份恢复演练实测数据

执行 `SOURCE_DATABASE_URL="postgres://jianouyang@127.0.0.1:5432/qcw_test" npm run ops:backup-verify`（基线 `001`–`062`）：

- `ok`: `true` / `all_assertions_passed`: `true`
- `git_sha`: `24b044d40705d02f9870a0bc6dda52394a3fb416`
- `migrations_verified`: `62`
- `immutable_triggers_verified`: `5`
- `dump_bytes`: `1661314`
- `dump_sha256`: `bf2fb8247b7d2db649e69aba18d358970bad09d5098b20f302a07fe7c300c457`
- `manifest_sha256`: `084fa7d87ad9ce2917c6df4707f60a2b57c0775b2f1db80d25cffd4493e91419`
- `corrupt_backup_rejected`: `true`
- `schema_verify_mode`: `schema_only_empty_clone` / `invalid_constraints`: `0`
- `rpo_seconds`: `1` / `rto_ms`: `3311`（`3s`）

## 3. 全量门禁与集成测试结果（末次代码编辑后实测）

| 门禁项 | 执行命令 | 结果 |
| --- | --- | --- |
| 权威契约与负向回归 | `bash scripts/gate.sh python-contracts` | **PASS**（264 任务 / 16 负向回归全过） |
| 类型与双语静态门禁 | `bash scripts/gate.sh node-checks` | **PASS**（`tsc --noEmit` 0 错 / `353` 固定键 / `16` SEO 配对） |
| 数据库空库迁移门禁 | `bash scripts/gate.sh database` | **PASS**（空库 `001`–`063`、`verify.sql` 与触发器全过） |
| 生产模式构建 | `bash scripts/gate.sh build`（`QCW_DEMO=0 npx next build`） | **PASS**（Next.js 16.4.5 Turbopack 零报错） |
| 全量 55 波次集成测试 | `scripts/gate.sh all`（`integration` 阶段） | **PASS**（**368/368 PASS**, `0 fail`, `0 skip`, `239962.94ms`；含 Wave 55 `T55-1`–`T55-5` `5/5`、Wave 53/54 及历史回归） |

## 4. 两轮独立只读审计与整改闭环（2026-12-06）

- **Round-1 独立只读审查**（`eb3b49ff-0dd3-4c29-8d37-fe825e99b4e4`）指出 `2 P0 / 4 P1 / 3 P2`（含非译文退回补正后一键提交误复用旧冻结事实、显式 `supplemental_locale` 绕过首发全语种门禁、同语种 `pdf`/`online_document` 译文哈希分化、多行/多批次订单提前进入 `report_ready`、`verifyReportQaReturnItem` 缺省全链路 SoD、`publishReportVariant` 缺省实时同源哈希核验及前端动态 RBAC 与差异完整度），已全部在根因层完成修复并补充 `T55-2`/`T55-3` 自动化回归断言。
- **Round-2 独立只读复审**（`58df9edc-18b0-4517-a716-2a35bce1748b`）逐项核验全部 9 项修复及受保护边界，正式签发：**`VERDICT: PASS | 0 P0 / 0 P1 / 0 P2`**。
