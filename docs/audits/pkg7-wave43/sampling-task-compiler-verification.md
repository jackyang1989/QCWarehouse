# PKG-7 Wave 43（TASK-210 · E460–E465 · 实际选样及分批任务编译）验证报告

- **任务编号**：`TASK-210` / `PKG-7 Wave 43`（`E460–E465`，承接 `TASK-184`、`TASK-209`、`TASK-211`、`TASK-177`）
- **基线提交**：`0700d0e4422ef697c6f39c0afae58ef03a3824c9`（`origin/main`，`PKG-7 Wave 42 · TASK-211`）
- **审计结论**：**`VERDICT: PASS`**（独立只读复审终审由 `0befac2b-6019-419a-b8c5-044654990047` 签发，**0 P0 / 0 P1 / 0 P2**）

---

## 1. 红线与增量迁移演练验证

1. **Pre-051 隔离备份恢复演练（`qcw_test`）**：
   - `git_sha`: `0700d0e4422ef697c6f39c0afae58ef03a3824c9`
   - `migrations_verified`: `50`（历史迁移 `001`–`050` 零改动）
   - `immutable_triggers_verified`: `5`
   - `dump_bytes`: `3248542`
   - `dump_sha256`: `ceb2204d6a2a042c53bd2f99cfbb2eedad7c147b3e565ecf4807155f5db6d2e1`
   - `manifest_sha256`: `698a9769ea991bc15fc7e2063055ac26edca358a16f481e83bb4c5a9eea7b3b0`
   - `corrupt_backup_rejected`: `true`
   - `invalid_constraints`: `0`
   - `rpo_seconds`: `1`
   - `rto_ms`: `4589`
   - `all_assertions_passed`: `true`
2. **空库回归（`qcw_t210_empty`）与数据库约束实证**：
   - 严格顺序执行 `001`–`051`（仅追加 [051_sampling_plans_and_batch_task_compilation.sql](../../../packages/db/migrations/051_sampling_plans_and_batch_task_compilation.sql)）+ `docs/contracts/verify.sql`，全部表、索引与约束一次建库通过（`EMPTY_DB_AND_QCW_TEST_051_PASS files=51`）。
   - 实证只追加与不变量触发器：`trg_sampling_plan_versions_immutable` 与 `trg_sampling_replacement_events_immutable` 均以 `SQLSTATE '55000'` 拦截非法修改或删除；确认 `sampling_plan_items`、`compiled_task_batches` 及 `warehouse_items` / `inspection_tasks` 增量扩展字段完整约束生效。
3. **契约与权限基线守恒**：
   - `packages/db/migrations/001`–`050`、`docs/contracts/*` 与 `.env*` 零修改。
   - [开发排期与任务台账.md](../../开发排期与任务台账.md) L04 全部 67 项正式门禁保持 `PRODUCTION_NOT_READY` 零改动。
   - `staffTabs("admin", ["finance" | "support" | "template_admin" | "reviewer"])` 精确页签列表零改动；客户侧仅新增 `/orders/[o]/exceptions/[id]`（`PAGE-C08`）。

---

## 2. 核心工程交付

- **数据库**：[051_sampling_plans_and_batch_task_compilation.sql](../../../packages/db/migrations/051_sampling_plans_and_batch_task_compilation.sql) —— 新增 `sampling_plan_versions`（锁版快照）、`sampling_plan_items`、`compiled_task_batches`、`sampling_replacement_events`（审计替换留痕）及 `warehouse_items`/`inspection_tasks` 选样关联与批次元数据字段。
- **后端核心与兼容层**：
  - [sampling-compiler.ts](../../../packages/core/sampling-compiler.ts)：实现 `getSamplingContext`、`previewSamplingPlan`、`lockSamplingPlan`、`getSamplingPlanDetail`、`replaceSamplingPlanItem`、`cancelSamplingPlan`、`compileSamplingPlanBatch`、`getOrderScopeReconciliation`（`PUB-11` 任务核对段）、`listStaffQueue`（`GET /staff/queue`）与 `getCustomerOrderExceptionDetail`（`PAGE-C08`）。
  - 核心不变量保障：严格区分客户购买范围与已到仓核身实物（如 50 申报 / 47 实收 / 45 已核身选检 20 件 + 25 件 `uninspected_custody_only` 仅保管不计合格或报损）；支持确定性种子随机抽样并防静默重随、百分比/定额/每 SKU/指定样/全量选样及 `allow_partial_batch` 分批编译（需前置存在已核身入仓实物）；优先确定性分配 `dedicated_sample` 模块与 `allow_overlap` 模块重叠控制（消除同事务 UUID 排序导致的误重叠）；`compare` 服务强制整组齐全阻塞分批（`COMPARE_GROUP_INCOMPLETE`）；按子批独立汇总技能/校准门槛（阻止过期校准设备接批）、派工工作项 `dispatch_work_items` 与 SLA 截止日；有审计替换及已开检锁定与未开检撤销解绑释放 `reference_reservations`/`order_line_item_links`。
  - [orders.ts](../../../packages/core/orders.ts) 与 [receiving-workbench.ts](../../../packages/core/receiving-workbench.ts)：扩展 `orderAcceptsSampleAssignmentSql` 与 `readyOrder`（选样控制订单交由批编译触发任务而非收齐即全编），并在 `same_scope_batch` 对 `is_full_batch_inbound` 组延迟至编译阶段绑定 `order_line_item_links`。
  - [authz-contract.ts](../../../packages/core/authz-contract.ts)、[portal-routes.ts](../../../packages/core/portal-routes.ts)、[http.ts](../../../packages/core/http.ts)、[messages.ts](../../../packages/core/i18n/messages.ts)：新增 `warehouse.sampling` 与 `warehouse.task_compile`、挂载 `PAGE-C08` 路由及 10 项 Wave 43 接口（含 `POST /staff/sampling-plans/preview` 的 `csrf(req)` 校验），补齐 10 项双语错误码。
- **前端界面与集成测试**：
  - [warehouse-sampling.tsx](../../../app/warehouse-sampling.tsx)、[warehouse-receiving.tsx](../../../app/warehouse-receiving.tsx)、[customer-order-exception.tsx](../../../app/customer-order-exception.tsx)、[portal.tsx](../../../app/portal.tsx)：交付 `PAGE-H16` 实样选样锁定/分批编译/替换/撤销工作台（含 `percentage` 参数表单与透传）及客户侧 `PAGE-C08` 异常单据与范围对账视图。
  - [pkg7-wave43-sampling-task-compiler.test.mts](../../../tests/pkg7-wave43-sampling-task-compiler.test.mts)：`T43-1`–`T43-6` 完整验证 50/47/45 选检与仅保管分离、`allow_overlap` vs `dedicated_sample` 互斥、防重随及跨 SKU 409 拒绝、多供应商到齐/Compare 整组等待（`WH-01`）、审计替换与 `SQLSTATE '55000'`、设备校准过期阻断与已检防改、未开检撤销释放、`PUB-11` 人工报价-身份-账单-订单-实际任务范围对账、箱包影子模板零代码改写编译（`AT-14`/`AT-30`）、跨客户 `PAGE-C08` 隔离及全部审计回归锁。

---

## 3. 独立只读审查闭环记录

1. **Round 1**（`0befac2b-6019-419a-b8c5-044654990047`）：`VERDICT: FAIL`（0 P0 / 3 P1 / 4 P2）
   - `P1-1`：`cancelSamplingPlan` 在撤销 `is_full_batch_inbound` 已编译批次时释放 `reference_reservations` 并解绑延迟创建的 `order_line_item_links`。
   - `P1-2`：`loadLineScopeContext` 与 `getOrderScopeReconciliation` 统一贯通多来源 `warehouse_id`（`advice_orders -> packages`、`order_line_item_links`、`warehouse_items`、`sampling_plan_versions`）与 `assertWarehouseAccess` 隔离校验。
   - `P1-3`：`resolveRemainingModuleCoverages` 扣除活跃选样计划已分配的附加模块数量，防止分批重复超额分配。
   - `P2-4`：`compare` 组在 `buildSelectionAndModules` 全路径无条件执行 `COMPARE_GROUP_INCOMPLETE` 完整性校验。
   - `P2-5`：`replaceSamplingPlanItem` 校验严格服务组/订单归属，跨 SKU 替换须具备 `customer_approved_by` / `supervisor_approved_by` 授权。
   - `P2-6`：[http.ts](../../../packages/core/http.ts) `POST /staff/sampling-plans/preview` 补齐 `csrf(req)` 校验。
   - `P2-7`：[warehouse-sampling.tsx](../../../app/warehouse-sampling.tsx) 补充 `percentage` 输入项并转发至预览与锁定请求。
   - 同步完成非 `random_seeded` 分批重锁守卫精化（Follow-up A）与 `dedicated_sample` 优先确定性模块分配（Follow-up B，消除同事务 UUID 顺序导致 `video` 与 `measurement` 误重叠），新增 `T43-6` 回归测试。
2. **Round 2（Re-Audit）**（`0befac2b-6019-419a-b8c5-044654990047`）：核对上述全部 P1/P2 修复、Follow-up 加固、红线守恒及全量宿主测试证据，正式签发 **`VERDICT: PASS`**（0 P0 / 0 P1 / 0 P2）。

---

## 4. 最终宿主机全量门禁结果（末次编辑后执行）

- `npm run check` (`tsc --noEmit`): **0 errors**
- `npm run check:i18n`: **249 fixed keys** (`en-US/zh-CN` complete, 0 placeholder mismatches, 16 SEO routes paired)
- `python3 docs/contracts/check.py`: **PASS** (`264 tasks (174 historical + 90 active), E1–E654, 121 pages, 147 implementation cases, 82 AT groups, 67 production gates, 51 transaction operations`)
- `python3 tests/contract-check.test.py`: **16/16 OK**
- `QCW_DEMO=0 npx next build`: **PASS** (`Next.js 16.4.5 (Turbopack)`)
- `npm run test:integration`: **301/301 PASS** (`fail 0`, `cancelled 0`, `skipped 0`, `todo 0`, `duration_ms 139326.258542`)
