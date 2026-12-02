# PKG-7 Wave 44（TASK-209B · E466–E468 · 追加指令实际应用与任务版本绑定）验证报告

- **任务编号**：`TASK-209B` / `PKG-7 Wave 44`（`E466–E468`，承接 `TASK-209`、`TASK-210`、`TASK-177`；严格边界：执行验证交由 `TASK-212`、QA 交由 `TASK-219`、发布后报告纠错交由 `TASK-221`、售后账务交由 `TASK-232`）
- **基线提交**：`83eb2a1ded08c0ed70551f48cf9434c3c1f27700`（`origin/main`，`PKG-7 Wave 43 · TASK-210`）
- **审计结论**：**`VERDICT: PASS`**（独立只读复审终审由 `447120c7-90e7-476a-94e8-a2c4e1bba569` 签发，**0 P0 / 0 P1 / 0 P2**）

---

## 1. 红线与增量迁移演练验证

1. **Pre-052 隔离备份恢复演练（`qcw_test`）**：
   - `git_sha`: `83eb2a1ded08c0ed70551f48cf9434c3c1f27700`
   - `migrations_verified`: `51`（历史迁移 `001`–`051` 零改动）
   - `immutable_triggers_verified`: `5`
   - `dump_bytes`: `3284552`
   - `dump_sha256`: `e701ae7735b12e15157de3639bf4ebc8d77b96505117d9f4a9f9cd3faad46093`
   - `manifest_sha256`: `1b626408a709f74d625ab906805d38f910db9aa537776323430cd5c6544cc490`
   - `corrupt_backup_rejected`: `true`
   - `invalid_constraints`: `0`
   - `rpo_seconds`: `1`
   - `rto_ms`: `4153`
   - `all_assertions_passed`: `true`
2. **空库回归（`qcw_t209b_empty`）与数据库约束实证**：
   - 严格顺序执行 `001`–`052`（仅追加 [052_instruction_task_bindings.sql](../../../packages/db/migrations/052_instruction_task_bindings.sql)）+ `docs/contracts/verify.sql`，全部表、外键与约束一次建库通过（`EMPTY_DB_AND_QCW_TEST_052_PASS files=52`）。
   - 实证只追加与单次已读确认触发器：`trg_order_instruction_task_bindings_immutable`（`SQLSTATE '55000'`）无条件拒绝 `DELETE` 及绑定/范围/译文/版本/审计列篡改，且仅允许从未确认态单次迁至已读确认态。
3. **契约与权限基线守恒**：
   - `packages/db/migrations/001`–`051`、`docs/contracts/*` 与 `.env*` 零修改。
   - [开发排期与任务台账.md](../../开发排期与任务台账.md) L04 全部 67 项正式门禁保持 `PRODUCTION_NOT_READY` 零改动。
   - `staffTabs("admin", ["finance" | "support" | "template_admin" | "reviewer"])` 精确页签列表零改动。

---

## 2. 核心工程交付

- **数据库**：[052_instruction_task_bindings.sql](../../../packages/db/migrations/052_instruction_task_bindings.sql) —— 扩展 `order_inspection_instructions`（`initiated_by_side`、`applied_obligation_id`）与 `inspection_tasks`（`instruction_generation`、`applied_measurement_spec_version_id`、`active_instruction_ids`），新建不可变任务版本绑定表 `order_instruction_task_bindings`（含复合租户外键与 `UNIQUE (instruction_id, task_id)`）。
- **后端核心与读取集成**：
  - [instruction-application.ts](../../../packages/core/instruction-application.ts)：实现 `previewInstructionApplication`、`applyOrderInstructionToTasks`（`S01 Instruction.apply`）、`acknowledgeTaskInstruction` 与 `proposeStaffOrderInstruction`（`32-P` 复杂度补报与 `CART-04` 平台零加费保护）。严格校验仓库作用域隔离（前置于状态检查）、指令批准态与版本修订、实付到账凭证、高风险译文确认、全范围完整 `task_bindings` 及任务并发版本 `TASK_VERSION_CONFLICT`；已开检/提交/QA 任务不覆盖历史 `inspection_results`，已发布报告拒绝 `auto`/`in_place_task_update` 并仅允许显式 `post_publish_revision_queue` 排队而不改写已发布报告；同步维护 `order_instruction_versions` 与满足 `048` 触发器的 `applied_binding_snapshot`。
  - [order-instructions.ts](../../../packages/core/order-instructions.ts)、[inspection.ts](../../../packages/core/inspection.ts)、[reads.ts](../../../packages/core/reads.ts)、[sampling-compiler.ts](../../../packages/core/sampling-compiler.ts)：任务读接口 `taskDetail` 返回完整双语原文/确认译文 `applied_instructions`、按任务范围精确过滤 `pending_approved_instructions` 并自动合并指令附件至 `reference_attachments`（`source: "instruction"`）；客户读接口对 `task_bindings` 脱敏不泄露员工内部 PII；`staffOrderDetail` 返回订单指令及绑定计数 `binding_count`。
  - [authz-contract.ts](../../../packages/core/authz-contract.ts)、[http.ts](../../../packages/core/http.ts)、[messages.ts](../../../packages/core/i18n/messages.ts)：新增 `orders.instructions_apply`、`orders.instructions_propose`、`qc.instruction_acknowledge`（全部启用 `requiresWarehouseScope`），挂载 4 个新端点（含 `csrf(req)` + `idempotency-key`）及 7 项双语错误码。
- **前端界面与集成测试**：
  - [admin-instructions.tsx](../../../app/admin-instructions.tsx)、[customer-instructions.tsx](../../../app/customer-instructions.tsx)、[staff.tsx](../../../app/staff.tsx)：运营端提供待绑定任务预览/模式选择与 `Instruction.apply` 绑定、已绑定不可变明细及诚实下游接力标识（`TASK-212`/`219`/`221`/`232`）；客户端（`PAGE-C05`）展示 `applied` 任务绑定进度；仓库任务面板展示双语追加指令、附件与“确认已读 (Acknowledge)”动作。
  - [pkg7-wave44-instruction-application.test.mts](../../../tests/pkg7-wave44-instruction-application.test.mts)：`T44-1`–`T44-5` 覆盖正常版本绑定/双语读取/附件合并/已读确认/跨 SKU 隔离/数据库 `55000` 触发器、完整拒绝矩阵（重复/撤回/未付/越权/跨仓/版本冲突/漏绑/无已编译任务）、`32-P` 补报与 Stripe 真实回调结算绑定、`IN_PROGRESS` 保留结果防覆盖与已发布报告防误改、客户端脱敏及红线守恒。

---

## 3. 独立只读审查闭环记录

1. **Round 1**（`447120c7-90e7-476a-94e8-a2c4e1bba569`）：`VERDICT: PASS`（0 P0 / 0 P1 / 4 P2）
   - 为严格落实现场零技术债，主动完成全部 4 项 P2 整改与回归用例：
     - `P2-1`：移除 `taskMatchesInstructionScope` `module` 作用域空 `compiled_modules` 的行级回退，严格要求任务包含目标 `target_module_code`。
     - `P2-2`：`proposeStaffOrderInstruction` 对 `category = 'platform_correction'` 无条件推导 `platform_error` 并阻断任何正费用 `fee_delta_cents > 0`。
     - `P2-3`：`applyOrderInstructionToTasks` 将 `loadScopedOrderTasks` + `assertWarehouseAccess` 仓库作用域隔离前置于状态/修订/付款校验之前，消除跨仓 `409` 状态探测面。
     - `P2-4`：`taskDetail` `pending_approved_instructions` 补全 `expected_item_id` / `service_group_id` / `group_id` / `compiled_modules` / `target_sku_ref` 过滤；显式 `in_place_task_update` 模式若遇需复测任务直接 `409` 拒绝；`admin-instructions.tsx` 在存在 `refund_ticket_id` 时补标 `待售后/财务退补处置 (TASK-232)`。
2. **Round 2（Re-Audit）**（`447120c7-90e7-476a-94e8-a2c4e1bba569`）：复核确认全部 4 项 P2 整改、新增回归锁、红线守恒及末次编辑后全量门禁结果，正式签发 **`VERDICT: PASS`**（**0 P0 / 0 P1 / 0 P2**）。

---

## 4. 最终宿主机全量门禁结果（末次编辑后执行）

- `npm run check` (`tsc --noEmit`): **0 errors**
- `npm run check:i18n`: **256 fixed keys** (`en-US/zh-CN` complete, 0 placeholder mismatches, 16 SEO routes paired)
- `python3 docs/contracts/check.py`: **PASS** (`264 tasks (174 historical + 90 active), E1–E654, 121 pages, 147 implementation cases, 82 AT groups, 67 production gates, 51 transaction operations`)
- `python3 tests/contract-check.test.py`: **16/16 OK**
- `QCW_DEMO=0 npx next build`: **PASS** (`Next.js 16.4.5 (Turbopack)`)
- `npm run test:integration`: **306/306 PASS** (`fail 0`, `cancelled 0`, `skipped 0`, `todo 0`, `duration_ms 145209.952875`)
