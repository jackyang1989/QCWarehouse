# PKG-7 Wave 46（TASK-216 · E483–E488 · 比较/基准现场专席、库位容量与盘点及七类内部标签现场闭环）验证报告

- **任务编号**：`TASK-216` / `PKG-7 Wave 46`（`E483–E488`，承接 `TASK-183`、`TASK-187`、`TASK-210`、`TASK-212`、`TASK-216A`、`TASK-228A`、`TASK-177`；严格边界：确认样托管协议计价与实付激活交由 `TASK-228`、对比完整客户端/QA 报告闭环交由 `TASK-216B`、付费基准匹配扩展闭环交由 `TASK-228B`）
- **基线提交**：`61d2e3aebbc2f8f374f9d81363956d066aea871f`（`origin/main`，`PKG-7 Wave 45 · TASK-212`）
- **审计结论**：**`VERDICT: PASS`**（Round 1 经 `df4df2c0-4fd1-4347-883d-3ce90821a662` 识别 1 P0 / 4 P1 / 4 P2；全量在根因层修复并重跑全量宿主机门禁后，Round 2 复审由 `4b0a7374-6236-47ae-9c69-8db78a8b34d0` 正式签发 **`VERDICT: PASS | 0 P0 / 0 P1 / 0 P2`**）

---

## 1. 红线与增量迁移演练验证

1. **Pre-054 隔离备份恢复演练（`qcw_test`）**：
   - `git_sha`: `61d2e3aebbc2f8f374f9d81363956d066aea871f`
   - `migrations_verified`: `53`（历史迁移 `001`–`053` 零改动）
   - `immutable_triggers_verified`: `5`
   - `dump_bytes`: `3320812`
   - `dump_sha256`: `b3a3e830312124fbe8312dfbbdb1cc95168917011f33cfc7bb223f28ca3ae2ca`
   - `manifest_sha256`: `356ac9b3a801ea8b50639c2ab80812630c66eda87dd53c4e4251b26ff7265229`
   - `corrupt_backup_rejected`: `true`
   - `invalid_constraints`: `0`
   - `rpo_seconds`: `0`
   - `rto_ms`: `2899`
   - `all_assertions_passed`: `true`
2. **空库回归（`qcw_t216_empty`）与数据库约束实证**：
   - 严格顺序执行 `001`–`054`（仅增量追加 [054_compare_golden_putaway_desk.sql](../../../packages/db/migrations/054_compare_golden_putaway_desk.sql)）+ `docs/contracts/verify.sql`，全部表、索引、外键与约束一次建库通过（`EMPTY_DB_AND_QCW_TEST_054_PASS files=54`）。
   - 实证数据库检查约束与触发器 `guard_golden_sample_benchmarks_protect` 及 `guard_golden_callout_events_immutable`（`SQLSTATE '55000'`）：无条件强制职责分离（`qa_approved_by <> proposed_by`），拦截 `DELETE`、历史快照/提报人/独立审批人/首封存字段篡改及未实付 `custody_receivable_settled = false` 时跃迁 `state = 'active'`，并锁定调出事件账本只追加不可变。
3. **契约与权限基线守恒**：
   - `packages/db/migrations/001`–`053`、`docs/contracts/*` 与 `.env*` 零修改。
   - [开发排期与任务台账.md](../../开发排期与任务台账.md) L04 全部 67 项正式门禁保持 `PRODUCTION_NOT_READY` 零改动。
   - `staffTabs("admin", ["finance" | "support" | "template_admin" | "reviewer"])` 精确页签列表零改动。

---

## 2. 核心工程交付

- **数据库**：[054_compare_golden_putaway_desk.sql](../../../packages/db/migrations/054_compare_golden_putaway_desk.sql) —— 新增 `comparison_assessments`（同光线/同台面/同尺校准/同品类校验、`size_variance_mode` 与 `incomparable_blocked` 阻断判定）、`comparison_side_by_side_evidence`（同框对比照与成员差异证据）、`golden_sample_benchmarks`（候选->独立 QA 批准->专柜 `sealed` 封存->合同激活调用台账与双重保护触发器）、`golden_sample_callout_events`（受控调用/复封只追加台账），并向 `warehouse_items` 增量追加 `measured_weight_g`、`container_id`。
- **后端引擎与契约**：
  - [compare-golden-desk.ts](../../../packages/core/compare-golden-desk.ts)：实现 `listComparisonAndGoldenQueue`、`getComparisonDesk`（成员身份/受限态/`label_readback` 齐套性、跨品类拦截、实测数值差值矩阵）、`saveComparisonAssessment`（同条件校验、矛盾 `size_variance_mode` 拦截、`incomparable_blocked` 原因必填）、`recordSideBySideEvidence`（同组>=2成员与媒体归属验证）、`proposeGoldenBenchmarkCandidate`（严禁无主实物）、`approveGoldenBenchmarkCandidate`（SoD + 仓库作用域）、`sealGoldenBenchmarkToVault`（强制保持 `state = 'sealed'` 且 `custody_receivable_settled = false`，同步校验在库/未隔离/未冻结/容量/重量并递增 `revision`）、`calloutGoldenBenchmarkForTask` / `resealGoldenBenchmarkToVault`（严拒未付 `sealed`/`frozen`/`expired`/`retired` 基准调用并防双借）以及 `getPutawayWorkbenchContext` / `executePutawayMove`（`WH-03` 幂等重扫、在库态与 `assertZonePurpose` 分区约束、多件预留逐件扣减守恒、物理承重守恒、周转容器容量守恒、`UX-W08` 盘点冻结拦截、`reference` 专柜准入及跨仓禁止）。提取 `resolveCompareTaskWarehouseId` 覆盖无 SLA 承诺的对比组跨仓校验。
  - [inspection.ts](../../../packages/core/inspection.ts) & [label-templates.ts](../../../packages/core/label-templates.ts)：`evaluateCompleteness` 在 `comparison_assessments.comparability_status = 'incomparable_blocked'` 时阻断提交；`resolvePrintTargets` 为 `reference_seal` 类标签支持直接解析 `golden_sample_benchmarks` 目标及 `assertWarehouseAccess`。
  - [authz-contract.ts](../../../packages/core/authz-contract.ts)、[portal-routes.ts](../../../packages/core/portal-routes.ts)、[http.ts](../../../packages/core/http.ts)、[messages.ts](../../../packages/core/i18n/messages.ts)：新增 `qc.compare_assess`、`golden.candidate_manage`、`golden.vault_seal`、`golden.callout_manage`，注册 `PAGE-H18`（`/wh/compare`、`/wh/compare/[id]`）与 `PAGE-H20`（`/wh/putaway`），挂载 11 个受 `extraWrite`（CSRF + 鉴权 + 幂等 + 事务）与仓库作用域保护的 API 及 17 项双语错误码。
- **前端工作台与集成测试**：
  - [warehouse-compare-putaway.tsx](../../../app/warehouse-compare-putaway.tsx) & [portal.tsx](../../../app/portal.tsx)：交付 `WarehouseCompareDesk`（`PAGE-H18`）与 `WarehousePutawayDesk`（`PAGE-H20`），含严格对齐 7 类内部热敏标签枚举的快捷打印面板、实时库位/预留/承重/盘点看板与完整上传错误处理。
  - [pkg7-wave46-compare-golden-putaway.test.mts](../../../tests/pkg7-wave46-compare-golden-putaway.test.mts)：`T46-1`–`T46-5` 覆盖全部对比席位、跨品类与 `incomparable_blocked`、确认样 SoD + `sealed` 边界 + 未付禁用 + `55000` 触发器、`WH-03` 幂等/容量/承重/多件预留/容器/分区/`UX-W08`、`LBL-01`/`LBL-02` 7 类标签 `reference_seal` 打印/回读/重打/50枚批打与离线回退、`200 OK` 队列上下文与跨仓 `403`（含无 SLA 对比组）以及 `adminTabs` 守恒。

---

## 3. 独立只读审查与复审闭环记录

1. **Round 1**（`df4df2c0-4fd1-4347-883d-3ce90821a662`）：`VERDICT: FAIL`（1 P0 / 4 P1 / 4 P2）
   - `P0-1`：`getPutawayWorkbenchContext` 查询不存在的 `stocktakes.zone` / `stocktakes.created_at` 列导致 `GET /staff/storage/putaway/context` 运行时报 PostgreSQL `42703`（500） -> 改为真实列 `COALESCE(s.scope->>'zone', 'all')`、`s.snapshot_at` 及仓库作用域过滤。
   - `P1-1`：`PAGE-H20` 7 类标签选择器包含无效枚举 `container_transfer`/`workstation_device` 且缺失 `outbound_carton` -> 对齐 [label-templates.ts](../../../packages/core/label-templates.ts) 精确 `LABEL_TYPES`。
   - `P1-2`：`executePutawayMove` 缺少 `custody_state` 与 `assertZonePurpose` 分区/出柜防护 -> 增加 `['received','stored']` 守卫、`assertZonePurpose` 校验及禁止已封存/已激活确认样移出 `reference` 专柜区。
   - `P1-3`：`executePutawayMove` 对 `quantity > 1` 的库位预留直接整行置 `consumed` 却只减 1 个 `reserved_units` -> 修复为逐件扣减 `location_reservations.quantity`（`quantity <= 1` 时置 `consumed`）并与 `storage_locations.reserved_units` 1:1 守恒，且拦截同库位消耗预留。
   - `P1-4`：对比组订单无 `order_sla_commitments` 行时 `resolveTaskWarehouseId` 返回 `null` 导致跨仓校验放行 -> 提取共享 `resolveCompareTaskWarehouseId` 回溯 `group_members -> warehouse_items` 并统一接入全部对比席接口。
   - `P2-1`–`P2-4`：`getComparisonDesk` 补齐 `condition_state !== 'restricted'`；`saveComparisonAssessment` 阻断 `comparable` + `blocked_incomparable` 矛盾组合；`sealGoldenBenchmarkToVault` 补齐在库/隔离/空间重量校验及与 `executePutawayMove` 同步递增 `revision`；前端两处文件上传补充 `try/catch` 提示；`T46-3`/`T46-5` 补齐 `200 OK`、无 SLA 对比组及多件预留与在库/隔离回归测试。
2. **Round 2（Re-Audit）**（`4b0a7374-6236-47ae-9c69-8db78a8b34d0`）：全面核验红线与 9 项整改并重跑目标集成套件后，正式签发 **`VERDICT: PASS | 0 P0 / 0 P1 / 0 P2`**。

---

## 4. 最终宿主机全量门禁结果（末次编辑后执行）

- `npm run check` (`tsc --noEmit`): **0 errors**
- `npm run check:i18n`: **280 fixed keys** (`en-US/zh-CN` complete, 0 placeholder mismatches, 16 SEO routes paired)
- `python3 docs/contracts/check.py`: **PASS** (`264 tasks (174 historical + 90 active), E1–E654, 121 pages, 147 implementation cases, 82 AT groups, 67 production gates, 51 transaction operations`)
- `python3 tests/contract-check.test.py`: **16/16 OK**
- `QCW_DEMO=0 npx next build`: **PASS** (`Next.js 16.4.5 (Turbopack)`)
- `npm run test:integration`: **316/316 PASS** (`fail 0`, `cancelled 0`, `skipped 0`, `todo 0`, `duration_ms 158495.94675`)
