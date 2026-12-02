# PKG-7 Wave 45（TASK-212 · E469–E474 · 专业三栏质检台、SVG交互联动与双语发现预译）验证报告

- **任务编号**：`TASK-212` / `PKG-7 Wave 45`（`E469–E474`，承接 `TASK-192`、`TASK-196`、`TASK-209B`、`TASK-210`、`TASK-177`；严格边界：多手机摄影实时编排交由 `TASK-213`、无损照片编辑扩展交由 `TASK-215`、对比组/基准专席交由 `TASK-216`、独立 QA 审批交由 `TASK-219`）
- **基线提交**：`ff9465d8088fc81decc175ac9638dab01a318729`（`origin/main`，`PKG-7 Wave 44 · TASK-209B`）
- **审计结论**：**`VERDICT: PASS`**（Round 1 经 `4af22969-4577-4252-bf5a-b56e3262e626` 识别 2 P1 / 3 P2；全部整改并重跑全量宿主门禁后，Round 2 复审由 `5263cf67-edb5-4ec3-9477-8d61537da91a` 正式签发 **`VERDICT: PASS | 0 P0 / 0 P1 / 0 P2`**）

---

## 1. 红线与增量迁移演练验证

1. **Pre-053 隔离备份恢复演练（`qcw_test`）**：
   - `git_sha`: `ff9465d8088fc81decc175ac9638dab01a318729`
   - `migrations_verified`: `52`（历史迁移 `001`–`052` 零改动）
   - `immutable_triggers_verified`: `5`
   - `dump_bytes`: `3304247`
   - `dump_sha256`: `cbf123dd06df0c0198a8248fd841b1dd3ab079f95dde11414d5b3cc8c0d18c30`
   - `manifest_sha256`: `55c8709e5013a3bbc75055a71998521a1f2868d0c8bdf902cbc2b29a8aee571e`
   - `corrupt_backup_rejected`: `true`
   - `invalid_constraints`: `0`
   - `rpo_seconds`: `1`
   - `rto_ms`: `3444`
   - `all_assertions_passed`: `true`
2. **空库回归（`qcw_t212_empty`）与数据库约束实证**：
   - 严格顺序执行 `001`–`053`（仅增量追加 [053_inspection_workbench_notes_and_telemetry.sql](../../../packages/db/migrations/053_inspection_workbench_notes_and_telemetry.sql)）+ `docs/contracts/verify.sql`，全部表、索引、外键与约束一次建库通过（`EMPTY_DB_AND_QCW_TEST_053_PASS files=53`）。
   - 实证只追加与已确认锁触发器 `guard_inspection_result_translations_protect`（`SQLSTATE '55000'`）：无条件拦截 `DELETE`、核心不可变字段篡改及已确认译文的文稿/事实修改或旧版本 `is_current` 回潮，同时允许追加新版本时前版 `is_current` 由 `true -> false`。
3. **契约与权限基线守恒**：
   - `packages/db/migrations/001`–`052`、`docs/contracts/*` 与 `.env*` 零修改。
   - [开发排期与任务台账.md](../../开发排期与任务台账.md) L04 全部 67 项正式门禁保持 `PRODUCTION_NOT_READY` 零改动。
   - `staffTabs("admin", ["finance" | "support" | "template_admin" | "reviewer"])` 精确页签列表零改动。

---

## 2. 核心工程交付

- **数据库**：[053_inspection_workbench_notes_and_telemetry.sql](../../../packages/db/migrations/053_inspection_workbench_notes_and_telemetry.sql) —— 新增 `inspection_result_translations`（版本化发现备注双语预译账本 + 部分唯一当前索引 `idx_irt_current` + `guard_inspection_result_translations_protect`）、`inspection_task_exceptions`（工作台异常阻断与升级工单追踪）以及 `inspection_tasks` 扩展列（`active_camera_preset_code`、`workbench_autosave_at`、`last_sync_client_seq`）。
- **后端引擎与契约**：
  - [inspection.ts](../../../packages/core/inspection.ts)：导出 `evaluateCompleteness` 与 `roundMetric`；将未确认已读的 `order_instruction_task_bindings`（`instruction_ack`）与 `open`/`escalated` 阻塞异常（`exception`）纳入提交门禁；在 `taskDetail` 与 `checkTaskCompleteness` 中强制执行 `assertWarehouseAccess` 仓库作用域校验；精确按尺码 `size_label` 与 `sku_ref` 严密解析 `resolved_spec`（无隐式跨尺码/跨款号静默回退，暴露 `spec_mismatch_reason`），结合 `is_final` 权威实测与 `component` 作用域实时计算 `measurement_diagram_state`（含公差、`record_actual_only`、偏差、`tolerance_status`、`retry_required` 与拍照证据计数），并返回 `sibling_tasks` 进度、`result_translations` 及 `task_exceptions`。
  - [inspection-workbench.ts](../../../packages/core/inspection-workbench.ts) & [ai-translation-service.ts](../../../packages/core/ai-translation-service.ts)：实现 `autosaveWorkbenchMeasurements`（单调 `client_seq` 幂等去重 + 校验机位预设 + 执行权限/指派归属/仓库范围守卫）、`selectTaskCameraPreset`、`translateInspectionFindingNote`（支持 `request_ai` 接入 `INSPECTION_FINDING_TRANSLATE` 全部 4 个回调钩子、`save_manual`、`confirm` 配合 `verifySemanticFactIntegrity` 数值/否定事实拦截并回写 `inspection_results.details.note_en`）、`reportTaskWorkbenchException` / `resolveTaskWorkbenchException`（含跨单/跨租户 `media_assets` 严密归属校验及内部工单升级）和 `getOrderInspectionWorkbenchIndex`（`PAGE-H09`）。
  - [authz-contract.ts](../../../packages/core/authz-contract.ts)、[portal-routes.ts](../../../packages/core/portal-routes.ts)、[http.ts](../../../packages/core/http.ts)、[messages.ts](../../../packages/core/i18n/messages.ts)：新增 `qc.exception_manage` 与 `qc.finding_translate` 权限，路由新增 `PAGE-H09`（`/wh/orders/[o]/inspect`）与 `PAGE-H17`（`/wh/inspect/[id]`），挂载 6 个受 `csrf(req)`/RBAC/仓库范围保护的工作台 API 及 7 项双语错误码。
- **前端工作台与集成测试**：
  - [warehouse-inspection-workbench.tsx](../../../app/warehouse-inspection-workbench.tsx) & [portal.tsx](../../../app/portal.tsx)：交付 `OrderInspectionRouter` 与 `ThreeColumnInspectionWorkbench`（左栏扫码切件/同单任务/追加指令确认/运营备注；中栏基于 `sanitizeSvgPure` 安全净化的交互式多视图 SVG 测量点位图、规格明细、参考图与机位切换，严格保持零实测输入框；右栏唯一权威实测录入、键盘连续导航、离线 `client_seq` 补传队列、`DefectAnnotator`、`I18N10` 双语预译确认、`WK-02` 异常上报/解决与提交门禁）。
  - [pkg7-wave45-inspection-workbench.test.mts](../../../tests/pkg7-wave45-inspection-workbench.test.mts)：`T45-1`–`T45-5` 覆盖三栏净荷与尺码严格匹配、机位预设合法性、`autosave` 幂等顺序与 `is_final` 复测优先、`I18N10` AI/人工/事实校验/数据库不可变触发器、`WK-02` 异常阻断与跨单/跨租户媒体拒收、跨仓 `403` 隔离、`adminTabs` 守恒及中栏零输入源码断言。

---

## 3. 独立只读审查与复审闭环记录

1. **Round 1**（`4af22969-4577-4252-bf5a-b56e3262e626`）：`VERDICT: FAIL`（0 P0 / 2 P1 / 3 P2）
   - `P1-1`：中栏 SVG 图示未读取真实模板的 `views[].svg` 字段且未走 `sanitizeSvgPure` 净化 -> 已在 [warehouse-inspection-workbench.tsx](../../../app/warehouse-inspection-workbench.tsx) 改为读取 `currentView?.svg ?? currentView?.svg_markup` 并经 `sanitizeSvgPure` 净化后分层渲染于 POM 叠加层之下，并升级 `T45-1`/`T45-5` 回归验证。
   - `P1-2`：`taskDetail` `latestResultsByCheck` 仅按高 `attempt` 且未区分 `component`，可能将未采纳的非最终复测覆盖到 SVG 状态 -> 已在 [inspection.ts](../../../packages/core/inspection.ts) 改为 `latestResultsByCompAndKey`，严格优先采纳 `is_final = true` 结果并按 `primaryComponent` 过滤测点与机位照计数，并在 `T45-2` 增加容差内 2 次复测 `is_final` 优先级测试。
   - `P2-1`：`selectTaskCameraPreset` 允许未知预设编码且 `autosave` 未校验机位预设 -> 已在 [inspection-workbench.ts](../../../packages/core/inspection-workbench.ts) 提取 `assertValidActiveCameraPreset` 统一在两处持久化前强制校验（`INVALID_CAMERA_PRESET` / `CAMERA_PRESET_INACTIVE`）并补齐双语错误码。
   - `P2-2`：`resolved_spec` 在样品尺码/SKU 缺失时静默回退至其他尺码行 -> 已在 [inspection.ts](../../../packages/core/inspection.ts) 改为严格按尺码/SKU 过滤并输出 `spec_mismatch_reason`，前端与 `T45-1` 明确验证零静默回退。
   - `P2-3`：工作台异常凭证媒体校验允许同组织不同订单/任务的媒体 -> 已在 [inspection-workbench.ts](../../../packages/core/inspection-workbench.ts) 严格收紧为 `task_id = $2 OR (task_id IS NULL AND order_id = $3) OR (task_id IS NULL AND order_id IS NULL AND org_id = $4)` 并在 `T45-4` 实测拒收。
2. **Round 2（Re-Audit）**（`5263cf67-edb5-4ec3-9477-8d61537da91a`）：复核确认全部 5 项整改、新增回归锁、红线守恒及末次编辑后全量门禁结果，正式签发 **`VERDICT: PASS | 0 P0 / 0 P1 / 0 P2`**。

---

## 4. 最终宿主机全量门禁结果（末次编辑后执行）

- `npm run check` (`tsc --noEmit`): **0 errors**
- `npm run check:i18n`: **263 fixed keys** (`en-US/zh-CN` complete, 0 placeholder mismatches, 16 SEO routes paired)
- `python3 docs/contracts/check.py`: **PASS** (`264 tasks (174 historical + 90 active), E1–E654, 121 pages, 147 implementation cases, 82 AT groups, 67 production gates, 51 transaction operations`)
- `python3 tests/contract-check.test.py`: **16/16 OK**
- `QCW_DEMO=0 npx next build`: **PASS** (`Next.js 16.4.5 (Turbopack)`)
- `npm run test:integration`: **311/311 PASS** (`fail 0`, `cancelled 0`, `skipped 0`, `todo 0`, `duration_ms 145962.782083`)
